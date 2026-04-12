import { promises as fs } from "node:fs";
import { resolveCwd } from "./path-utils.js";
import { renderLineNumbered } from "./truncate.js";
import { captureFreshness, freshnessKey } from "./freshness.js";

export type ReadFileArgs = {
  path: string;
  offset?: number; // 1-indexed line
  limit?: number;
  cwd?: string;
};

/**
 * S03 — optional context forwarded by `registerBuiltinTools`. When present,
 * every successful read writes a freshness entry for `(agent_id, absPath)`
 * into the returned `state_delta.file_freshness`.
 */
export type ReadFileContext = {
  agent_id?: string;
  max_freshness_file_bytes?: number;
};

import type { ToolResultClass } from "../types.js";

export type CoreToolResult = {
  tool_name: string;
  success: boolean;
  output: string;
  error?: string;
  /**
   * S02 — optional classification. When absent, the tool-executor defaults
   * to `"ok"` on `success: true` and `"recoverable"` on `success: false`.
   * Handlers that know they hit a transient condition (lock, rate limit,
   * ECONNRESET, etc.) can set `"transient"` to request a retry.
   */
  class?: ToolResultClass;
  /**
   * S03 — optional partial state update merged into the tool-executor node
   * output. Used by `read_file` / `write_file` / `edit_file` to emit
   * freshness entries into the `file_freshness` channel.
   */
  state_delta?: Record<string, unknown>;
};

const DEFAULT_LIMIT_LINES = 2000;
const MAX_BYTES = 50_000;

/**
 * Magic-byte sniff for common image formats. Returns the MIME if the buffer
 * looks like an image; otherwise undefined.
 */
function detectImageMime(head: Buffer): string | undefined {
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
    return "image/png";
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return "image/jpeg";
  }
  if (head.length >= 6 && head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) {
    return "image/gif";
  }
  if (
    head.length >= 12 &&
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x46 &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50
  ) {
    return "image/webp";
  }
  return undefined;
}

function err(error: string, error_code?: string): CoreToolResult {
  const payload = error_code ? `${error} [${error_code}]` : error;
  return { tool_name: "read_file", success: false, output: "", error: payload };
}

export async function readFile(
  rawArgs: ReadFileArgs,
  ctx: ReadFileContext = {},
): Promise<CoreToolResult> {
  const { path: relPath, offset, limit, cwd = process.cwd() } = rawArgs;
  if (typeof relPath !== "string" || relPath.length === 0) {
    return err('"path" is required', "EBADARG");
  }
  const path = resolveCwd(relPath, cwd);

  let data: Buffer;
  try {
    data = await fs.readFile(path);
  } catch (e) {
    const n = e as NodeJS.ErrnoException;
    if (n.code === "ENOENT") return err(`file not found: ${path}`, "ENOENT");
    if (n.code === "EISDIR") return err(`path is a directory: ${path}`, "EISDIR");
    return err(`${n.code ?? "EREAD"}: ${n.message}`, n.code);
  }

  const imageMime = detectImageMime(data.subarray(0, 12));
  if (imageMime) {
    return err(
      `image files are not supported in v1 (mime=${imageMime}); use an image-aware tool or defer`,
      "EIMAGE_UNSUPPORTED",
    );
  }

  const text = data.toString("utf8");
  const lines = text.split(/\r?\n/);
  // If the file ended with a newline, split produces a trailing "" element — drop it for counting.
  const trailingEmpty = lines.length > 0 && lines[lines.length - 1] === "";
  const totalLines = trailingEmpty ? lines.length - 1 : lines.length;

  const start = Math.max(1, offset ?? 1);
  if (start > totalLines && totalLines > 0) {
    return err(
      `offset ${start} is beyond EOF (file has ${totalLines} lines)`,
      "EOFFSET_BEYOND_EOF",
    );
  }

  const maxLines = Math.max(1, limit ?? DEFAULT_LIMIT_LINES);
  const end = Math.min(totalLines, start + maxLines - 1);
  const slice = lines.slice(start - 1, end);

  const rendered = renderLineNumbered(slice, start);
  const bytes = Buffer.byteLength(rendered, "utf8");
  if (bytes > MAX_BYTES) {
    return err(
      `line-range would emit ${bytes} bytes, exceeding ${MAX_BYTES} byte cap — narrow with offset/limit or try: bash sed -n '${start},${end}p' ${path}`,
      "ELINE_TOO_LARGE",
    );
  }

  const result: CoreToolResult = { tool_name: "read_file", success: true, output: rendered };

  // S03 — capture freshness for (agent_id, absolutePath) regardless of
  // offset/limit. The hash is always over the FULL file bytes we just read
  // — partial reads with only a hash of the slice would pass a guard that
  // the unread portion contradicts. Buffer `data` is still in scope.
  if (ctx.agent_id !== undefined && ctx.agent_id.length > 0) {
    try {
      const maxBytes = ctx.max_freshness_file_bytes ?? 50 * 1024 * 1024;
      // Use captureFreshness so over-cap + mtime handling stays in one place.
      const { entry } = await captureFreshness(path, ctx.agent_id, maxBytes);
      result.state_delta = {
        file_freshness: { [freshnessKey(ctx.agent_id, path)]: entry },
      };
    } catch {
      /* best-effort — freshness is an optimization, not correctness */
    }
  }

  return result;
}

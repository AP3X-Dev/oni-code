import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import { resolveCwd } from "./path-utils.js";
import { withFileMutex } from "./mutation-queue.js";
import type { CoreToolResult } from "./read.js";
import type { RollbackLedger } from "../rollback-ledger.js";

export type WriteFileArgs = {
  path: string;
  content: string;
  cwd?: string;
};

/** S02 — see `edit.ts` EditFileContext. */
export type WriteFileContext = {
  rollbackLedger?: RollbackLedger;
  agent_id?: string;
  turn_index?: number;
};

function err(error: string, error_code?: string): CoreToolResult {
  const payload = error_code ? `${error} [${error_code}]` : error;
  return { tool_name: "write_file", success: false, output: "", error: payload };
}

export async function writeFile(
  rawArgs: WriteFileArgs,
  ctx: WriteFileContext = {},
): Promise<CoreToolResult> {
  const { path: relPath, content, cwd = process.cwd() } = rawArgs;
  if (typeof relPath !== "string" || relPath.length === 0) return err('"path" is required', "EBADARG");
  if (typeof content !== "string") return err('"content" must be a string', "EBADARG");

  const path = resolveCwd(relPath, cwd);

  return withFileMutex(path, async () => {
    // S02 — capture pre-image (or "was absent") BEFORE mutating.
    if (ctx.rollbackLedger && ctx.agent_id !== undefined && ctx.turn_index !== undefined) {
      try {
        let preImage: Buffer | null = null;
        let preMtime: number | null = null;
        let encoding: "utf8" | "absent" = "absent";
        try {
          preImage = await fs.readFile(path);
          const st = await fs.stat(path);
          preMtime = st.mtimeMs;
          encoding = "utf8";
        } catch (e) {
          const n = e as NodeJS.ErrnoException;
          if (n.code !== "ENOENT") {
            // Unexpected — do not append, proceed with write anyway.
            throw new Error("skip ledger append");
          }
          // ENOENT: file does not exist. Record "was absent" so replay unlinks.
        }
        ctx.rollbackLedger.append({
          agent_id: ctx.agent_id,
          turn_index: ctx.turn_index,
          tool: "write_file",
          path,
          encoding,
          pre_image: preImage,
          pre_mtime: preMtime,
        });
      } catch {
        /* best-effort */
      }
    }
    try {
      await fs.mkdir(dirname(path), { recursive: true });
      await fs.writeFile(path, content, "utf8");
      const bytes = Buffer.byteLength(content, "utf8");
      return {
        tool_name: "write_file",
        success: true,
        output: JSON.stringify({ bytes_written: bytes, path }),
      };
    } catch (e) {
      const n = e as NodeJS.ErrnoException;
      return err(`${n.code ?? "EWRITE"}: ${n.message}`, n.code);
    }
  });
}

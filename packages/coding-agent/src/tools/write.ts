import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import { getStreamWriter } from "@oni.bot/core";
import { resolveCwd } from "./path-utils.js";
import { withFileMutex } from "./mutation-queue.js";
import type { CoreToolResult } from "./read.js";
import type { RollbackLedger } from "../rollback-ledger.js";
import { freshnessKey, sha256Hex } from "./freshness.js";
import type { FreshnessEntry } from "../state.js";

function safeWriter(): { emit?: (type: string, payload: unknown) => void } | undefined {
  try {
    return getStreamWriter() ?? undefined;
  } catch {
    return undefined;
  }
}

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
  /** S03 — byte cap for freshness sha256 capture. Over-cap writes emit an mtime-only entry. */
  max_freshness_file_bytes?: number;
  /** S03 — emit `edit_verify_failed` via runtime stream writer when post-write verify fails. */
  verify_fatal?: boolean;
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
      const buf = Buffer.from(content, "utf8");
      await fs.writeFile(path, buf);
      const bytes = buf.length;
      const expectedSha = sha256Hex(buf);

      // S03 — post-write verify: re-read and compare sha256.
      let verifyOk = true;
      let actualSha = expectedSha;
      try {
        const after = await fs.readFile(path);
        actualSha = sha256Hex(after);
        verifyOk = actualSha === expectedSha;
      } catch (e) {
        verifyOk = false;
        actualSha = "";
        safeWriter()?.emit?.("edit_verify_failed", {
          path,
          agent_id: ctx.agent_id ?? "",
          expected_sha: expectedSha,
          actual_sha: "",
          error: (e as Error).message ?? "verify re-read failed",
        });
      }
      if (!verifyOk && actualSha !== "") {
        safeWriter()?.emit?.("edit_verify_failed", {
          path,
          agent_id: ctx.agent_id ?? "",
          expected_sha: expectedSha,
          actual_sha: actualSha,
        });
      }

      const result: CoreToolResult = {
        tool_name: "write_file",
        success: verifyOk || ctx.verify_fatal !== true,
        output: JSON.stringify({
          bytes_written: bytes,
          path,
          verify: verifyOk
            ? { ok: true }
            : { ok: false, expected_sha: expectedSha, actual_sha: actualSha },
        }),
      };
      if (!verifyOk) {
        result.class = ctx.verify_fatal === true ? "unrecoverable" : "recoverable";
        if (ctx.verify_fatal === true) {
          result.success = false;
          result.error = `write_verify_failed: post-write hash mismatch (expected ${expectedSha}, actual ${actualSha || "read-failed"})`;
          result.output = "";
        }
      }

      // S03 — emit freshness entry for the just-written content.
      if (ctx.agent_id !== undefined && ctx.agent_id.length > 0) {
        try {
          const maxBytes = ctx.max_freshness_file_bytes ?? 50 * 1024 * 1024;
          const st = await fs.stat(path);
          const entry: FreshnessEntry = bytes > maxBytes
            ? {
                mtime: st.mtimeMs,
                sha256: "",
                at: Date.now(),
                agent_id: ctx.agent_id,
                over_cap: true,
              }
            : {
                mtime: st.mtimeMs,
                sha256: sha256Hex(buf),
                at: Date.now(),
                agent_id: ctx.agent_id,
              };
          result.state_delta = {
            file_freshness: { [freshnessKey(ctx.agent_id, path)]: entry },
          };
        } catch {
          /* best-effort — freshness is an optimization */
        }
      }

      return result;
    } catch (e) {
      const n = e as NodeJS.ErrnoException;
      return err(`${n.code ?? "EWRITE"}: ${n.message}`, n.code);
    }
  });
}

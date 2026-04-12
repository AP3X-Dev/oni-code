import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import { resolveCwd } from "./path-utils.js";
import { withFileMutex } from "./mutation-queue.js";
import type { CoreToolResult } from "./read.js";

export type WriteFileArgs = {
  path: string;
  content: string;
  cwd?: string;
};

function err(error: string, error_code?: string): CoreToolResult {
  const payload = error_code ? `${error} [${error_code}]` : error;
  return { tool_name: "write_file", success: false, output: "", error: payload };
}

export async function writeFile(rawArgs: WriteFileArgs): Promise<CoreToolResult> {
  const { path: relPath, content, cwd = process.cwd() } = rawArgs;
  if (typeof relPath !== "string" || relPath.length === 0) return err('"path" is required', "EBADARG");
  if (typeof content !== "string") return err('"content" must be a string', "EBADARG");

  const path = resolveCwd(relPath, cwd);

  return withFileMutex(path, async () => {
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

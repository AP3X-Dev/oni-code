import { promises as fs } from "node:fs";
import { resolveCwd } from "./path-utils.js";
import type { CoreToolResult } from "./read.js";

export type ListDirArgs = {
  path?: string;
  limit?: number;
  cwd?: string;
};

const DEFAULT_LIMIT = 500;

function err(error: string, error_code?: string): CoreToolResult {
  const payload = error_code ? `${error} [${error_code}]` : error;
  return { tool_name: "list_dir", success: false, output: "", error: payload };
}

export async function listDir(rawArgs: ListDirArgs = {}): Promise<CoreToolResult> {
  const { path: relPath = ".", limit = DEFAULT_LIMIT, cwd = process.cwd() } = rawArgs;
  const path = resolveCwd(relPath, cwd);

  let entries: Array<{ name: string; isDirectory: () => boolean }>;
  try {
    entries = await fs.readdir(path, { withFileTypes: true });
  } catch (e) {
    const n = e as NodeJS.ErrnoException;
    if (n.code === "ENOENT") return err(`not found: ${path}`, "ENOENT");
    if (n.code === "ENOTDIR") return err(`not a directory: ${path}`, "ENOTDIR");
    return err(`${n.code ?? "ELIST"}: ${n.message}`, n.code);
  }

  const rendered = entries
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, Math.max(1, limit));

  const truncated = entries.length > rendered.length;
  const header = `# ${path}${truncated ? ` (truncated — showing ${rendered.length} of ${entries.length})` : ""}`;
  const output = [header, ...rendered].join("\n");
  return { tool_name: "list_dir", success: true, output };
}

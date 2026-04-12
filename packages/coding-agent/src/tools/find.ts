import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { join, relative } from "node:path";
import { minimatch } from "minimatch";
import { resolveCwd } from "./path-utils.js";
import type { CoreToolResult } from "./read.js";

export type FindArgs = {
  pattern: string;
  path?: string;
  limit?: number;
  cwd?: string;
};

const DEFAULT_LIMIT = 1000;
const MAX_BYTES = 50_000;

function err(error: string, error_code?: string): CoreToolResult {
  const payload = error_code ? `${error} [${error_code}]` : error;
  return { tool_name: "find_files", success: false, output: "", error: payload };
}

async function walkGlob(root: string, pattern: string, limit: number): Promise<string[]> {
  const results: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0 && results.length < limit) {
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(/[\\/]/).join("/");
      if (entry.isDirectory()) {
        if (minimatch(rel, pattern, { dot: true })) results.push(full);
        stack.push(full);
      } else if (entry.isFile()) {
        if (minimatch(rel, pattern, { dot: true })) results.push(full);
      }
      if (results.length >= limit) break;
    }
  }
  return results;
}

async function tryFd(root: string, pattern: string, limit: number): Promise<string[] | null> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("fd", ["--glob", pattern, "--max-results", String(limit), ".", root]);
    } catch {
      resolve(null);
      return;
    }
    let out = "";
    let failed = false;
    child.on("error", () => { failed = true; resolve(null); });
    child.stdout.on("data", (b: Buffer) => { out += b.toString("utf8"); });
    child.on("close", (code) => {
      if (failed) return;
      if (code !== null && code > 1) { resolve(null); return; }
      const lines = out.split(/\r?\n/).filter(Boolean);
      resolve(lines);
    });
  });
}

export async function findFiles(rawArgs: FindArgs): Promise<CoreToolResult> {
  const { pattern, path: relPath = ".", limit = DEFAULT_LIMIT, cwd = process.cwd() } = rawArgs;
  if (typeof pattern !== "string" || pattern.length === 0) {
    return err('"pattern" is required', "EBADARG");
  }

  const root = resolveCwd(relPath, cwd);
  try {
    await fs.access(root);
  } catch {
    return err(`path not found: ${root}`, "ENOENT");
  }

  const capped = Math.max(1, Math.min(limit, DEFAULT_LIMIT));

  const fdResults = await tryFd(root, pattern, capped);
  const results = fdResults ?? (await walkGlob(root, pattern, capped));

  const output = results.slice(0, capped).join("\n");
  if (Buffer.byteLength(output, "utf8") > MAX_BYTES) {
    const lines = results.slice(0, capped);
    let kept = "";
    for (const line of lines) {
      if (Buffer.byteLength(kept + line + "\n", "utf8") > MAX_BYTES) break;
      kept += line + "\n";
    }
    return { tool_name: "find_files", success: true, output: kept.trimEnd() };
  }

  return { tool_name: "find_files", success: true, output };
}

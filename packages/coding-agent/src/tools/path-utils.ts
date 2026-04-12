import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

/** Expand a leading `~/` (or bare `~`) to the current user's home directory. */
export function expandTilde(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return homedir() + p.slice(1);
  return p;
}

/** Resolve `p` against `cwd` after tilde expansion. Absolute paths pass through. */
export function resolveCwd(p: string, cwd: string): string {
  const expanded = expandTilde(p);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

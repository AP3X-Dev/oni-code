/**
 * S10 — plan-file atomic I/O.
 *
 * The plan file is a single markdown document (default `.oni/plan.md`) with
 * gray-matter frontmatter carrying the `PlanMetadata` contract. Writes go
 * via `<path>.tmp` + rename so external readers never see a partial file.
 * Reads return null when the file is missing (callers treat that as "no
 * plan on disk").
 */

import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import matter from "gray-matter";
import type { PlanMetadata } from "../types.js";

export type PlanFileContents = {
  metadata: PlanMetadata;
  body: string;
};

/**
 * S10 — default plan body template. Model is expected to edit this file
 * during plan mode; only the listed sections are mandatory. Kept short so
 * the initial `EnterPlanMode` tool result isn't drowned by boilerplate.
 */
export function defaultPlanBody(): string {
  return [
    "# Plan",
    "",
    "<describe the plan here>",
    "",
    "## Steps",
    "1. ",
    "",
    "## Files to modify",
    "- ",
    "",
    "## Success criteria",
    "- ",
    "",
  ].join("\n");
}

function serialize(metadata: PlanMetadata, body: string): string {
  return matter.stringify(body, metadata as unknown as Record<string, unknown>);
}

/**
 * Atomic write: ensure parent dir exists, write to `<path>.tmp`, then
 * rename over the target. Best-effort cleanup of the tmp file on failure.
 */
export async function writePlanFile(
  path: string,
  metadata: PlanMetadata,
  body?: string,
): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true });
  const tmp = path + ".tmp";
  const content = serialize(metadata, body ?? defaultPlanBody());
  try {
    await fs.writeFile(tmp, content, "utf8");
    await fs.rename(tmp, path);
  } catch (e) {
    try {
      await fs.unlink(tmp);
    } catch {
      /* best-effort */
    }
    throw e;
  }
}

/**
 * Parse the plan file if it exists. Returns null for ENOENT so callers
 * don't need a try/catch. Throws on other fs errors (permission, etc.).
 */
export async function readPlanFile(path: string): Promise<PlanFileContents | null> {
  let raw: string;
  try {
    raw = await fs.readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const parsed = matter(raw);
  const data = parsed.data as Record<string, unknown>;
  const metadata: PlanMetadata = {
    plan_id: String(data.plan_id ?? ""),
    agent_id: String(data.agent_id ?? ""),
    thread_id: String(data.thread_id ?? ""),
    cwd: String(data.cwd ?? ""),
    created_at: String(data.created_at ?? ""),
    status: (data.status as PlanMetadata["status"]) ?? "drafting",
  };
  return { metadata, body: parsed.content };
}

/**
 * Update only the `status` field in frontmatter without touching the body.
 * No-ops (returns false) when the file is missing.
 */
export async function updatePlanFileStatus(
  path: string,
  status: PlanMetadata["status"],
): Promise<boolean> {
  const current = await readPlanFile(path);
  if (!current) return false;
  const next: PlanMetadata = { ...current.metadata, status };
  await writePlanFile(path, next, current.body);
  return true;
}

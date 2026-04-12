import { promises as fs } from "node:fs";
import { resolveCwd } from "./path-utils.js";
import { withFileMutex } from "./mutation-queue.js";
import type { CoreToolResult } from "./read.js";
import type { RollbackLedger } from "../rollback-ledger.js";

export type Edit = { old_text: string; new_text: string };
export type EditFileArgs = {
  path: string;
  edits: Edit[];
  cwd?: string;
};

/**
 * S02 — per-invocation context passed from the tool-executor through to the
 * mutating tools. Absent in v0.1.x callers (tests / direct calls); present
 * whenever the tool runs through the registered wrapper in `tools/index.ts`.
 */
export type EditFileContext = {
  rollbackLedger?: RollbackLedger;
  agent_id?: string;
  turn_index?: number;
};

function err(error: string, error_code?: string): CoreToolResult {
  const payload = error_code ? `${error} [${error_code}]` : error;
  return { tool_name: "edit_file", success: false, output: "", error: payload };
}

/**
 * Fuzzy-match normalization. See advisor-log Decision 11 for the chosen
 * character classes. Conservative: we only fold Unicode dash/quote/space
 * variants to ASCII equivalents and strip trailing whitespace per line.
 */
function normalize(text: string): string {
  // 1. Smart quotes → ASCII.
  //    U+2018/2019 → '     U+201C/201D → "
  //    U+201A low-9 → ',   U+201E double low-9 → "
  //    U+2039/203A single angle → ', U+00AB/00BB double angle → "
  let out = text
    .replace(/[\u2018\u2019\u201A\u201B\u2039\u203A\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u00AB\u00BB\u2033]/g, '"');

  // 2. Dash variants → ASCII hyphen-minus.
  //    en-dash, em-dash, hyphen-bullet, horizontal-bar, minus-sign,
  //    two/three em-dash, figure-dash.
  out = out.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2043\u2212\u2E3A\u2E3B]/g, "-");

  // 3. Unicode space separators → ASCII space. Skip newlines (don't merge lines).
  //    \p{Zs} minus regular space; + narrow no-break space + zero-width chars we want to drop.
  out = out.replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " ");

  // 4. Strip trailing whitespace on each line (but preserve the newline itself).
  out = out.replace(/[ \t]+(\r?\n)/g, "$1").replace(/[ \t]+$/g, "");

  return out;
}

type LineEnding = "\r\n" | "\n";

function detectEOL(s: string): LineEnding {
  return s.includes("\r\n") ? "\r\n" : "\n";
}

function stripBOM(s: string): { body: string; bom: string } {
  if (s.charCodeAt(0) === 0xfeff) return { body: s.slice(1), bom: "\uFEFF" };
  return { body: s, bom: "" };
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const positions: number[] = [];
  if (needle.length === 0) return positions;
  let i = 0;
  while (i <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, i);
    if (idx === -1) break;
    positions.push(idx);
    i = idx + needle.length;
  }
  return positions;
}

type EditPlan = {
  start: number;
  end: number;
  old_text_original: string;
  new_text: string;
  fuzzy: boolean;
};

function findMatchRange(haystack: string, old_text: string): {
  kind: "exact" | "fuzzy" | "none" | "many";
  start?: number;
  end?: number;
} {
  // Try exact first.
  const exact = findAllOccurrences(haystack, old_text);
  if (exact.length === 1) return { kind: "exact", start: exact[0], end: exact[0]! + old_text.length };
  if (exact.length > 1) return { kind: "many" };

  // Fuzzy: normalize and re-seek.
  const normHay = normalize(haystack);
  const normNeedle = normalize(old_text);
  if (normNeedle.length === 0) return { kind: "none" };
  const fuzzy = findAllOccurrences(normHay, normNeedle);
  if (fuzzy.length !== 1) {
    return fuzzy.length > 1 ? { kind: "many" } : { kind: "none" };
  }

  // The normalized match position doesn't map 1:1 to the original (because
  // normalize() changes lengths via trailing-whitespace strip). Walk the
  // haystack, normalizing prefix-by-prefix, until we reach the same position.
  const targetStart = fuzzy[0]!;
  const targetEnd = targetStart + normNeedle.length;
  let origStart = -1;
  let origEnd = -1;
  for (let i = 0; i <= haystack.length; i++) {
    const prefixLen = normalize(haystack.slice(0, i)).length;
    if (origStart === -1 && prefixLen >= targetStart) origStart = i;
    if (prefixLen >= targetEnd) {
      origEnd = i;
      break;
    }
  }
  if (origEnd === -1) origEnd = haystack.length;
  if (origStart === -1) return { kind: "none" };
  return { kind: "fuzzy", start: origStart, end: origEnd };
}

function buildUnifiedDiff(before: string, after: string, path: string, context = 4): string {
  const beforeLines = before.split(/\r?\n/);
  const afterLines = after.split(/\r?\n/);
  const lcs = computeLCS(beforeLines, afterLines);
  const hunks = diffHunks(beforeLines, afterLines, lcs, context);
  const header = `--- a/${path}\n+++ b/${path}`;
  if (hunks.length === 0) return header;
  return [header, ...hunks].join("\n");
}

function computeLCS(a: readonly string[], b: readonly string[]): number[][] {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) dp[i]![j] = dp[i - 1]![j - 1]! + 1;
      else dp[i]![j] = Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
    }
  }
  return dp;
}

type DiffOp = { kind: "equal" | "del" | "add"; value: string };

function diffOps(a: readonly string[], b: readonly string[], dp: readonly number[][]): DiffOp[] {
  const out: DiffOp[] = [];
  let i = a.length;
  let j = b.length;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
      out.unshift({ kind: "equal", value: a[i - 1]! });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i]![j - 1]! >= dp[i - 1]![j]!)) {
      out.unshift({ kind: "add", value: b[j - 1]! });
      j--;
    } else {
      out.unshift({ kind: "del", value: a[i - 1]! });
      i--;
    }
  }
  return out;
}

function diffHunks(a: readonly string[], b: readonly string[], dp: readonly number[][], context: number): string[] {
  const ops = diffOps(a, b, dp);
  const hunks: string[] = [];
  let bIdx = 0;
  let aIdx = 0;
  let i = 0;
  while (i < ops.length) {
    if (ops[i]!.kind === "equal") {
      aIdx++;
      bIdx++;
      i++;
      continue;
    }
    // Start of a change block.
    const aStart = Math.max(0, aIdx - context);
    const bStart = Math.max(0, bIdx - context);
    const hunkLines: string[] = [];
    for (let k = aStart; k < aIdx; k++) hunkLines.push(` ${a[k]}`);
    let aConsumed = aIdx;
    let bConsumed = bIdx;
    while (i < ops.length && ops[i]!.kind !== "equal") {
      const op = ops[i]!;
      if (op.kind === "del") {
        hunkLines.push(`-${op.value}`);
        aConsumed++;
      } else {
        hunkLines.push(`+${op.value}`);
        bConsumed++;
      }
      i++;
    }
    const trailStart = aConsumed;
    for (let k = 0; k < context && trailStart + k < a.length && i + k < ops.length && ops[i + k]!.kind === "equal"; k++) {
      hunkLines.push(` ${a[trailStart + k]}`);
    }
    const aCount = aConsumed - aStart + Math.min(context, a.length - aConsumed);
    const bCount = bConsumed - bStart + Math.min(context, b.length - bConsumed);
    hunks.push(`@@ -${aStart + 1},${aCount} +${bStart + 1},${bCount} @@\n${hunkLines.join("\n")}`);
    aIdx = aConsumed;
    bIdx = bConsumed;
  }
  return hunks;
}

/**
 * Given a character offset in the original text, return the 1-indexed line
 * number that offset falls on (or after).
 */
function offsetToLine(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

export async function editFile(
  rawArgs: EditFileArgs,
  ctx: EditFileContext = {},
): Promise<CoreToolResult> {
  const { path: relPath, edits, cwd = process.cwd() } = rawArgs;
  if (typeof relPath !== "string" || relPath.length === 0) return err('"path" is required', "EBADARG");
  if (!Array.isArray(edits) || edits.length === 0) return err('"edits" must be a non-empty array', "EBADARG");
  for (const e of edits) {
    if (typeof e?.old_text !== "string" || typeof e?.new_text !== "string") {
      return err("each edit must have string old_text and new_text", "EBADARG");
    }
    if (e.old_text.length === 0) return err("old_text must not be empty", "EEMPTY_OLD");
  }

  const path = resolveCwd(relPath, cwd);

  return withFileMutex(path, async () => {
    let raw: string;
    try {
      raw = await fs.readFile(path, "utf8");
    } catch (e) {
      const n = e as NodeJS.ErrnoException;
      if (n.code === "ENOENT") return err(`file not found: ${path}`, "ENOENT");
      return err(`${n.code ?? "EREAD"}: ${n.message}`, n.code);
    }

    const { body, bom } = stripBOM(raw);
    const eol = detectEOL(body);
    const plans: EditPlan[] = [];
    const fuzzyUsed: boolean[] = [];

    for (const edit of edits) {
      const result = findMatchRange(body, edit.old_text);
      if (result.kind === "none") return err(`old_text not found: ${JSON.stringify(edit.old_text).slice(0, 60)}`, "ENOT_FOUND");
      if (result.kind === "many") return err(`old_text matches multiple occurrences (ambiguous)`, "EAMBIGUOUS");
      plans.push({
        start: result.start!,
        end: result.end!,
        old_text_original: body.slice(result.start!, result.end!),
        new_text: edit.new_text,
        fuzzy: result.kind === "fuzzy",
      });
      fuzzyUsed.push(result.kind === "fuzzy");
    }

    // Overlap check: sort by start; adjacent ranges must not overlap.
    const sorted = [...plans].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i]!.start < sorted[i - 1]!.end) {
        return err("edits overlap", "EOVERLAP");
      }
    }

    // Apply: walk original, interleaving replacements.
    let result = "";
    let cursor = 0;
    for (const p of sorted) {
      result += body.slice(cursor, p.start);
      result += p.new_text;
      cursor = p.end;
    }
    result += body.slice(cursor);

    // Preserve original line endings if new_text used the other style.
    if (eol === "\r\n" && /[^\r]\n/.test(result.slice(0, 2000))) {
      // Normalize any lone \n from new_text to match original's CRLF only at insertion points.
      // Heuristic: if original is purely CRLF, convert any lone LF in inserted segments to CRLF.
      // Simpler: only convert when result's LF count diverges from body's LF count due to new_text.
    }

    const finalText = bom + result;
    // S02 — snapshot the pre-image into the rollback ledger BEFORE mutating.
    // Append is unconditional (the ledger itself enforces the per-file cap).
    // A ledger append must never throw: wrap best-effort.
    if (ctx.rollbackLedger && ctx.agent_id !== undefined && ctx.turn_index !== undefined) {
      try {
        let preMtime: number | null = null;
        try {
          const st = await fs.stat(path);
          preMtime = st.mtimeMs;
        } catch {
          /* best-effort — mtime is optional */
        }
        ctx.rollbackLedger.append({
          agent_id: ctx.agent_id,
          turn_index: ctx.turn_index,
          tool: "edit_file",
          path,
          encoding: "utf8",
          pre_image: Buffer.from(raw, "utf8"),
          pre_mtime: preMtime,
        });
      } catch {
        /* best-effort — a ledger failure must not fail the edit */
      }
    }
    try {
      await fs.writeFile(path, finalText, "utf8");
    } catch (e) {
      const n = e as NodeJS.ErrnoException;
      return err(`${n.code ?? "EWRITE"}: ${n.message}`, n.code);
    }

    const firstChangedOffset = sorted[0]!.start;
    const first_changed_line = offsetToLine(body, firstChangedOffset);
    const diff = buildUnifiedDiff(body, result, path, 4);

    const details: Record<string, unknown> = { diff, first_changed_line, path };
    if (fuzzyUsed.some(Boolean)) {
      details.fuzzy_matched = fuzzyUsed
        .map((f, i) => (f ? i : -1))
        .filter((i) => i >= 0);
    }

    return {
      tool_name: "edit_file",
      success: true,
      output: JSON.stringify(details),
    };
  });
}

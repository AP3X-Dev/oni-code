import { promises as fs } from "node:fs";
import { getStreamWriter } from "@oni.bot/core";

/**
 * Safe wrapper — `getStreamWriter()` throws when called outside a graph
 * node. S03 edit tool is also invoked directly from unit tests, so we
 * catch the throw and return `undefined` (events are optional telemetry).
 */
function safeWriter(): { emit?: (type: string, payload: unknown) => void } | undefined {
  try {
    return getStreamWriter();
  } catch {
    return undefined;
  }
}
import { resolveCwd } from "./path-utils.js";
import { withFileMutex } from "./mutation-queue.js";
import type { CoreToolResult } from "./read.js";
import type { RollbackLedger } from "../rollback-ledger.js";
import type { FreshnessEntry } from "../state.js";
import {
  captureFreshness,
  freshnessKey,
  sha256Hex,
  verifyFreshness,
} from "./freshness.js";
import { validateAtomicity, type EditPair } from "./edit-atomicity.js";
import { normalizeContent } from "./fuzzy-normalizer.js";

export type Edit = { old_text: string; new_text: string };
export type EditFileArgs = {
  path: string;
  edits: Edit[];
  cwd?: string;
  /** S03 — per-call fuzzy opt-in. Must be true AND `settings.edit.allow_fuzzy` true for fuzzy to fire. */
  allow_fuzzy?: boolean;
};

/**
 * S02 + S03 — per-invocation context threaded from `registerBuiltinTools`.
 * The S02 fields (ledger + agent_id + turn_index) still drive rollback
 * pre-image capture. S03 fields carry settings the tool needs for the
 * freshness guard, fuzzy opt-in, post-write verify, and freshness emission.
 */
export type EditFileContext = {
  // S02
  rollbackLedger?: RollbackLedger;
  agent_id?: string;
  turn_index?: number;
  // S03
  file_freshness?: Record<string, FreshnessEntry>;
  freshness_mode?: "strict" | "warn" | "off";
  freshness_ttl_ms?: number;
  allow_fuzzy?: boolean;
  verify_fatal?: boolean;
  max_freshness_file_bytes?: number;
};

function err(error: string, error_code?: string): CoreToolResult {
  const payload = error_code ? `${error} [${error_code}]` : error;
  return { tool_name: "edit_file", success: false, output: "", error: payload };
}

function offsetToLine(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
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
 * S03 — apply already-validated, non-overlapping atomicity matches to the
 * original content. Matches are assumed in ascending-start order. Returns
 * the fully-transformed string.
 */
function applyMatches(
  original: string,
  matches: ReadonlyArray<{ index: number; start: number; end: number }>,
  pairs: ReadonlyArray<EditPair>,
): string {
  let out = "";
  let cursor = 0;
  for (const m of matches) {
    out += original.slice(cursor, m.start);
    out += pairs[m.index]!.newText;
    cursor = m.end;
  }
  out += original.slice(cursor);
  return out;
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
  }

  const path = resolveCwd(relPath, cwd);
  const pairs: EditPair[] = edits.map((e) => ({ oldText: e.old_text, newText: e.new_text }));

  const mode = ctx.freshness_mode ?? "strict";
  const ttl = ctx.freshness_ttl_ms ?? 0;
  const maxFresh = ctx.max_freshness_file_bytes ?? 50 * 1024 * 1024;

  // ---------------------------------------------------------- freshness guard --
  // Runs BEFORE anything else so a stale edit never hits the ledger, never
  // acquires the mutation lock, never writes. The model gets a recoverable
  // error and is expected to call read_file first.
  let freshnessEntry: FreshnessEntry | undefined;
  if (mode !== "off") {
    const key =
      ctx.agent_id !== undefined && ctx.agent_id.length > 0
        ? freshnessKey(ctx.agent_id, path)
        : "";
    freshnessEntry = key ? ctx.file_freshness?.[key] : undefined;

    // TTL enforcement — treat expired entries as missing.
    if (freshnessEntry && ttl > 0 && Date.now() - freshnessEntry.at > ttl) {
      freshnessEntry = undefined;
    }

    const verifyRes = await verifyFreshness(freshnessEntry, path, maxFresh);
    if (!verifyRes.ok) {
      const code =
        verifyRes.kind === "no_read"
          ? "ESTALE_NO_READ"
          : verifyRes.kind === "mtime_drift"
            ? "ESTALE_MTIME_DRIFT"
            : verifyRes.kind === "hash_drift"
              ? "ESTALE_HASH_DRIFT"
              : "ESTALE_TTL_EXPIRED";
      if (mode === "strict") {
        return {
          tool_name: "edit_file",
          success: false,
          output: "",
          error: `${code}: no fresh read of ${relPath} by this agent — call read_file first [${code}]`,
          class: "recoverable",
        };
      }
      // mode === "warn" — emit an event and proceed.
      const writer = safeWriter();
      writer?.emit?.("edit_stale_warning", {
        path,
        agent_id: ctx.agent_id ?? "",
        reason:
          verifyRes.kind === "no_read"
            ? "no_read"
            : verifyRes.kind === "mtime_drift"
              ? "mtime_drift"
              : verifyRes.kind === "hash_drift"
                ? "hash_drift"
                : "ttl_expired",
        freshness_age_ms:
          freshnessEntry !== undefined ? Date.now() - freshnessEntry.at : undefined,
      });
    }
  }

  // ------------------------------------------------------------- mutation lock --
  return withFileMutex(path, async () => {
    let rawBuf: Buffer;
    try {
      rawBuf = await fs.readFile(path);
    } catch (e) {
      const n = e as NodeJS.ErrnoException;
      if (n.code === "ENOENT") return err(`file not found: ${path}`, "ENOENT");
      return err(`${n.code ?? "EREAD"}: ${n.message}`, n.code);
    }
    const raw = rawBuf.toString("utf8");

    // ------------------------------------------------- atomicity + match pass --
    const exact = validateAtomicity(raw, pairs);
    let matches: ReadonlyArray<{ index: number; start: number; end: number }>;
    let workingOriginal = raw;
    let normalizationsApplied: string[] | undefined;

    if (exact.ok) {
      matches = exact.matches;
    } else {
      // Determine whether fuzzy is allowed (two-layer opt-in).
      const fuzzyAllowed = ctx.allow_fuzzy === true && rawArgs.allow_fuzzy === true;
      // Decide whether fuzzy CAN help: only if every failure is a no-match /
      // no-op / ambiguity. EOVERLAP / EEMPTY_OLD_TEXT are fatal regardless.
      const hasFatalError = exact.pair_errors.some(
        (e) => /EOVERLAP|EEMPTY_OLD_TEXT|EIDENTICAL/.test(e.error),
      );
      if (!fuzzyAllowed || hasFatalError) {
        // Return a structured error listing every pair error.
        const firstCode = exact.pair_errors[0]!.error.match(/^([A-Z_]+):/)?.[1] ?? "EEDIT";
        const payload = {
          error: "edit_file: atomicity validation failed",
          pair_errors: exact.pair_errors,
        };
        return {
          tool_name: "edit_file",
          success: false,
          output: "",
          error: `${JSON.stringify(payload)} [${firstCode}]`,
          class: "recoverable",
        };
      }

      // Fuzzy retry: normalize original + each pair's oldText, re-validate.
      const normOrig = normalizeContent(raw);
      const normPairs: EditPair[] = pairs.map((p) => ({
        oldText: normalizeContent(p.oldText).normalized,
        newText: normalizeContent(p.newText).normalized,
      }));
      const fuzzy = validateAtomicity(normOrig.normalized, normPairs);
      if (!fuzzy.ok) {
        const firstCode = fuzzy.pair_errors[0]!.error.match(/^([A-Z_]+):/)?.[1] ?? "EEDIT";
        const payload = {
          error: "edit_file: atomicity validation failed (fuzzy retry)",
          pair_errors: fuzzy.pair_errors,
          normalizations_applied: normOrig.applied,
        };
        return {
          tool_name: "edit_file",
          success: false,
          output: "",
          error: `${JSON.stringify(payload)} [${firstCode}]`,
          class: "recoverable",
        };
      }
      matches = fuzzy.matches;
      workingOriginal = normOrig.normalized;
      // Emit fuzzy_applied with count stats.
      const writer = safeWriter();
      writer?.emit?.("edit_fuzzy_applied", {
        path,
        agent_id: ctx.agent_id ?? "",
        normalizations_applied: normOrig.applied,
        match_count_before_normalize: 0,
        match_count_after_normalize: fuzzy.matches.length,
      });
      normalizationsApplied = normOrig.applied;
      // IMPORTANT: the subsequent write uses the NORMALIZED original as the
      // base and substitutes normalized pair newText (pi's "write normalized
      // to disk" behavior — documented risk, surfaced via event).
      // Replace `pairs` with normalized ones so applyMatches substitutes the
      // normalized newText at each match.
      for (let i = 0; i < pairs.length; i++) pairs[i] = normPairs[i]!;
    }

    const finalText = applyMatches(workingOriginal, matches, pairs);
    const finalBuf = Buffer.from(finalText, "utf8");
    const expectedSha = sha256Hex(finalBuf);

    // ---------------------------------------------------- S02 ledger pre-image --
    // Still captured at mutation time (inside the lock, before write). S03's
    // freshness guard already rejected if stale, so we only reach here with
    // a genuine fresh-or-off write.
    if (ctx.rollbackLedger && ctx.agent_id !== undefined && ctx.turn_index !== undefined) {
      try {
        let preMtime: number | null = null;
        try {
          const st = await fs.stat(path);
          preMtime = st.mtimeMs;
        } catch {
          /* best-effort */
        }
        ctx.rollbackLedger.append({
          agent_id: ctx.agent_id,
          turn_index: ctx.turn_index,
          tool: "edit_file",
          path,
          encoding: "utf8",
          pre_image: rawBuf,
          pre_mtime: preMtime,
        });
      } catch {
        /* best-effort — a ledger failure must not fail the edit */
      }
    }

    // ------------------------------------------------------------------- write --
    try {
      await fs.writeFile(path, finalBuf);
    } catch (e) {
      const n = e as NodeJS.ErrnoException;
      return err(`${n.code ?? "EWRITE"}: ${n.message}`, n.code);
    }

    // ------------------------------------------------- post-write verify (S03) --
    let verifyOk = true;
    let actualSha = expectedSha;
    try {
      const after = await fs.readFile(path);
      actualSha = sha256Hex(after);
      verifyOk = actualSha === expectedSha;
    } catch (e) {
      verifyOk = false;
      // Re-read failed entirely — fail-closed.
      actualSha = "";
      const writer = safeWriter();
      writer?.emit?.("edit_verify_failed", {
        path,
        agent_id: ctx.agent_id ?? "",
        expected_sha: expectedSha,
        actual_sha: "",
        error: (e as Error).message ?? "verify re-read failed",
      });
    }
    if (!verifyOk && actualSha !== "") {
      const writer = safeWriter();
      writer?.emit?.("edit_verify_failed", {
        path,
        agent_id: ctx.agent_id ?? "",
        expected_sha: expectedSha,
        actual_sha: actualSha,
      });
    }

    // ------------------------------------------------ successful result payload --
    const firstChangedOffset = matches[0]!.start;
    const first_changed_line = offsetToLine(workingOriginal, firstChangedOffset);
    const diff = buildUnifiedDiff(workingOriginal, finalText, path, 4);

    const details: Record<string, unknown> = {
      diff,
      first_changed_line,
      path,
      verify: verifyOk
        ? { ok: true }
        : { ok: false, expected_sha: expectedSha, actual_sha: actualSha },
    };
    if (normalizationsApplied && normalizationsApplied.length > 0) {
      details.normalizations_applied = normalizationsApplied;
    }

    // Determine classification for verify failures. Default "recoverable";
    // "unrecoverable" when `verify_fatal` is true — routes through S01/S02
    // halt path at the tool-executor.
    const finalClass: CoreToolResult["class"] = verifyOk
      ? undefined
      : ctx.verify_fatal === true
        ? "unrecoverable"
        : "recoverable";

    // Emit freshness entry for the new content so subsequent edits are fresh.
    const stateDelta: Record<string, unknown> = {};
    if (ctx.agent_id !== undefined && ctx.agent_id.length > 0) {
      try {
        const bytes = finalBuf.length;
        const st = await fs.stat(path);
        const entry: FreshnessEntry =
          bytes > maxFresh
            ? {
                mtime: st.mtimeMs,
                sha256: "",
                at: Date.now(),
                agent_id: ctx.agent_id,
                over_cap: true,
              }
            : {
                mtime: st.mtimeMs,
                sha256: expectedSha,
                at: Date.now(),
                agent_id: ctx.agent_id,
              };
        stateDelta.file_freshness = { [freshnessKey(ctx.agent_id, path)]: entry };
      } catch {
        /* best-effort */
      }
    }

    const result: CoreToolResult = {
      tool_name: "edit_file",
      success: !verifyOk && finalClass === "unrecoverable" ? false : true,
      output: JSON.stringify(details),
    };
    if (finalClass !== undefined) result.class = finalClass;
    if (Object.keys(stateDelta).length > 0) result.state_delta = stateDelta;
    // When verify fails with unrecoverable classification, synthesize an error
    // string so the tool-executor's halt payload carries meaningful text.
    if (finalClass === "unrecoverable" && !verifyOk) {
      result.success = false;
      result.error = `edit_verify_failed: post-write hash mismatch (expected ${expectedSha}, actual ${actualSha || "read-failed"})`;
      result.output = "";
    }
    return result;
  });
}

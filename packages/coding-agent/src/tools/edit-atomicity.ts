/**
 * S03 — multi-replacement atomicity validator for `edit_file`.
 *
 * Each `{oldText, newText}` pair is validated against the ORIGINAL file
 * content (not a rolling mutation). On any failure, no match list is
 * returned and every per-pair error is accumulated into `pair_errors`
 * so the caller can surface the full report and reject the whole batch
 * pre-write.
 *
 * Error codes (embedded in `pair_errors[i].error`):
 *   EEMPTY_OLD_TEXT  — oldText is the empty string
 *   EIDENTICAL       — oldText === newText (would be a no-op)
 *   ENO_MATCH        — oldText not found in original
 *   EAMBIGUOUS_MATCH — oldText matches N>1 times (N in match_count)
 *   EOVERLAP         — this pair's match range intersects another pair's
 */

export type EditPair = { oldText: string; newText: string };

export type AtomicityMatch = { index: number; start: number; end: number };

export type PairError = { index: number; error: string; match_count?: number };

export type AtomicityResult =
  | { ok: true; matches: AtomicityMatch[] }
  | { ok: false; pair_errors: PairError[] };

function findAllOccurrences(haystack: string, needle: string): number[] {
  const out: number[] = [];
  if (needle.length === 0) return out;
  let i = 0;
  while (i <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, i);
    if (idx === -1) break;
    out.push(idx);
    i = idx + needle.length;
  }
  return out;
}

export function validateAtomicity(
  original: string,
  pairs: readonly EditPair[],
): AtomicityResult {
  const errors: PairError[] = [];
  const ranges: AtomicityMatch[] = [];

  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i]!;
    if (pair.oldText.length === 0) {
      errors.push({ index: i, error: "EEMPTY_OLD_TEXT: oldText must not be empty" });
      continue;
    }
    if (pair.oldText === pair.newText) {
      errors.push({
        index: i,
        error: "EIDENTICAL: oldText and newText are identical (no change)",
      });
      continue;
    }
    const hits = findAllOccurrences(original, pair.oldText);
    if (hits.length === 0) {
      errors.push({
        index: i,
        error: `ENO_MATCH: oldText not found in file`,
      });
      continue;
    }
    if (hits.length > 1) {
      errors.push({
        index: i,
        error: `EAMBIGUOUS_MATCH: oldText matches ${hits.length} times`,
        match_count: hits.length,
      });
      continue;
    }
    ranges.push({ index: i, start: hits[0]!, end: hits[0]! + pair.oldText.length });
  }

  // Overlap detection only runs when every pair has a unique match — if any
  // pair already failed, the overlap check against a partial set is noise.
  if (errors.length === 0) {
    const sorted = [...ranges].sort((a, b) => a.start - b.start);
    for (let j = 1; j < sorted.length; j++) {
      if (sorted[j]!.start < sorted[j - 1]!.end) {
        errors.push({
          index: sorted[j]!.index,
          error: `EOVERLAP: pair ${sorted[j]!.index} overlaps pair ${sorted[j - 1]!.index}`,
        });
      }
    }
  }

  if (errors.length > 0) return { ok: false, pair_errors: errors };

  // Return matches in original-text order (ascending by start).
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  return { ok: true, matches: sorted };
}

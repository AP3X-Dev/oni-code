# S03 Design Spec — Edit Tool Hardening

_Date: 2026-04-12. PRP: `clean-room/parity/s03-prp.md`. Builds on S01 (agent_id state, loop_halt routing) and S02 (ledger + classification + halt_reason union)._

## Architecture at a glance

```
read_file (any successful read)
  ├─ compute sha256(fullBytes), capture mtime
  ├─ return freshness update via state channel:
  │   {file_freshness: {"${agent_id}:${abs}": {mtime, sha256, at: Date.now(), agent_id}}}
  └─ return existing read result

edit_file
  ├─ resolveAbsolute(path), key = "${state.agent_id}:${abs}"
  ├─ freshness guard (mode = settings.edit.freshness_mode):
  │   ├─ strict + no entry  → reject ESTALE_NO_READ (class: recoverable, no write, no ledger)
  │   ├─ strict + mtime diff → reject ESTALE_MTIME_DRIFT
  │   ├─ strict + hash diff  → reject ESTALE_HASH_DRIFT (mtime can be same, hash differs)
  │   ├─ warn mode + drift   → emit edit_stale_warning, proceed
  │   └─ off mode            → skip
  ├─ atomicity validation (all {old,new} pairs against ORIGINAL content):
  │   ├─ oldText unique in file
  │   ├─ oldText ≠ newText (would be no-op)
  │   ├─ matches of different pairs do not overlap
  │   └─ any failure → reject whole batch with pair_errors[]
  ├─ attempt matching:
  │   ├─ exact (always tried first)
  │   └─ fuzzy (tried only if settings.edit.allow_fuzzy AND per-call allow_fuzzy AND exact failed)
  │        ├─ apply normalizations to file + oldText: NFKC, quotes, dashes, space-class, trailing-ws
  │        ├─ re-attempt unique-match
  │        ├─ emit edit_fuzzy_applied with normalizations_applied list
  │        └─ write NORMALIZED content to disk (pi's footgun — but user opted in at two layers and event announces it)
  ├─ S02 ledger hook (unchanged) — captures pre-image at mutation time
  ├─ withFileMutex lock (existing, per absolute path)
  ├─ fs.writeFile(path, transformedContent)
  ├─ post-write verify:
  │   ├─ re-read file → compute sha256(actualBytes)
  │   ├─ compare to sha256(transformedContent)
  │   ├─ match  → verify:{ok:true}, class:"ok"
  │   └─ miss   → emit edit_verify_failed, verify:{ok:false, expected_sha, actual_sha}
  │              → class: "unrecoverable" if settings.edit.verify_fatal else "recoverable"
  └─ return {success, output, class, verify, normalizations_applied?, ...}

write_file (similar freshness lifecycle)
  ├─ optional freshness guard (same modes) — only when file exists
  ├─ S02 ledger hook unchanged
  ├─ fs.writeFile(path, newContent)
  ├─ emit freshness update for the written file (same format as read_file)
  └─ post-write verify (identical)
```

## State-channel changes (`src/state.ts`)

```ts
export type FreshnessEntry = {
  mtime: number;      // ms since epoch; from fs.stat
  sha256: string;     // hex; "" when over_cap
  at: number;         // ms since epoch; Date.now() when captured
  agent_id: string;   // denormalized for readability in debug dumps
  over_cap?: boolean; // true when file exceeded max_freshness_file_bytes; sha256 empty
};

// In CodingAgentState:
file_freshness: Record<string, FreshnessEntry>;
```

Channel reducer: **merge-in-place** at the top level. When a node returns `{file_freshness: {k1: v1}}`, the channel merges `{...prev, k1: v1}`. Implementation: wrap the default `lastValue` with a `mergeObject` reducer.

`@oni.bot/core` exposes `lastValue` only. We need a new reducer for this — either inline in `state.ts` or add a helper. Spec picks: inline helper `mergeRecord<T>()` in `state.ts`.

```ts
function mergeRecord<T>(init: () => Record<string, T>) {
  return {
    default: init,
    reduce: (prev: Record<string, T>, next: Record<string, T> | undefined) => {
      if (!next || Object.keys(next).length === 0) return prev;
      return { ...prev, ...next };
    },
  };
}

// In codingAgentChannels:
file_freshness: mergeRecord<FreshnessEntry>(() => ({})),
```

Key format: `${agent_id}:${absolutePath}`. Absolute path is normalized (no trailing slash, platform-native separators as provided by `path.resolve`).

## Freshness helper (`src/tools/freshness.ts` — new file)

```ts
export type FreshnessEntry = /* re-export from state.ts or put here and state imports */;

export async function captureFreshness(
  absPath: string,
  agentId: string,
  maxBytes: number
): Promise<{ entry: FreshnessEntry; bytes: Buffer | null }>;
// reads file, computes sha256, returns entry + bytes (null if over_cap)

export async function verifyFreshness(
  entry: FreshnessEntry | undefined,
  absPath: string,
  maxBytes: number
): Promise<
  | { ok: true; kind: "fresh" }
  | { ok: false; kind: "no_read" | "mtime_drift" | "hash_drift" | "ttl_expired"; ageMs?: number }
>;

export function freshnessKey(agentId: string, absPath: string): string;
```

All pure-ish; file I/O is mockable via `fs.promises`. Used by `read_file`, `write_file`, and `edit_file`.

## Fuzzy normalizer (`src/tools/fuzzy-normalizer.ts` — new file OR inline under `src/tools/edit.ts`)

Spec: new file for testability.

```ts
export type NormalizationName =
  | "nfkc" | "smart_quotes" | "dashes" | "space_classes" | "trailing_ws";

export function normalizeContent(input: string): {
  normalized: string;
  applied: NormalizationName[];
};
```

Sequential application; each normalization records in `applied` only if it actually changed the input. Preserve input-stable behavior: same input → same output.

Normalizations:
- **nfkc**: `s.normalize("NFKC")`
- **smart_quotes**: `"'"` → `"'"`, `"'"` → `"'"`, `"""` → `'"'`, `"""` → `'"'`
- **dashes**: em-dash `"—"` + en-dash `"–"` → `"-"`
- **space_classes**: NBSP, figure-space, hair-space, etc. → `" "` (U+0020)
- **trailing_ws**: `/[ \t]+$/gm` → `""`

## Edit atomicity validator (inline helper in `src/tools/edit.ts`)

```ts
type EditPair = { oldText: string; newText: string };

function validateAtomicity(
  original: string,
  pairs: EditPair[]
): { ok: true; matches: Array<{ index: number; start: number; end: number }> }
 | { ok: false; pair_errors: Array<{ index: number; error: string }> };
```

Algorithm:
1. For each pair, find all occurrences of `oldText` in `original`.
2. Reject `ENO_MATCH` (0 occurrences), `EAMBIGUOUS_MATCH` (>1), `EEMPTY_OLD_TEXT` (empty), `EIDENTICAL` (old === new).
3. Collect the single match range per pair.
4. Check no two match ranges overlap (sort by start, check adjacency).
5. Return matches in original order (for later reverse-application during write).

## Edit write sequence (`src/tools/edit.ts`)

```
edit_file handler:
  1. absPath = resolve(cwd, path)
  2. freshness guard: check file_freshness[agent_id:absPath]
     - on reject (strict): return {success:false, error_code:"ESTALE_*", class:"recoverable"}
     - on warn: emit edit_stale_warning, proceed
  3. read original content with fs.readFile
  4. atomicity validation:
     - run validateAtomicity(original, pairs)
     - on fail: return {success:false, pair_errors, class:"recoverable"}
  5. attempt edit:
     a. try exact: apply all pairs (safely, via collected match ranges in reverse order to avoid index shift)
     b. if exact failed AND (settings.allow_fuzzy && args.allow_fuzzy):
          normalize original + each pair's oldText
          retry validateAtomicity against normalized original
          on success: record normalizations_applied, use normalized content base
  6. compute newContent string
  7. compute expected_sha = sha256(newContent-as-bytes)
  8. within withFileMutex(absPath):
     a. S02 ledger hook: append pre-image (unchanged)
     b. fs.writeFile(absPath, newContent)
     c. post-verify: fs.readFile → sha256 → compare
  9. emit edit_fuzzy_applied (if fuzzy) / edit_verify_failed (if verify mismatch) via stream writer
  10. update freshness entry for this agent + path (new mtime, new sha, now)
  11. return {success: true, output, class: final-class, verify: {...}, normalizations_applied?}
```

## Read tool freshness write (`src/tools/read.ts`)

After successful read:
- If full-file read (no offset/limit, or reads the entire content), use bytes already in hand to compute sha256 directly (no extra fs call).
- If partial read (offset/limit), OR file was read in chunks, perform an extra `fs.stat` + `fs.readFile` to capture full-file sha256 IF within `max_freshness_file_bytes`. Over cap → set `over_cap: true, sha256: ""`.
- Return freshness update as `{file_freshness: {[key]: entry}}` in the tool result's state-update (via the existing mechanism where tools return partial state).

If the existing read tool doesn't have a state-update channel back, we add one. Actual mechanism: tool handlers already receive `state` and return a `ToolResult` that may carry state deltas through the tool-executor node. Spec picks: add `state_delta?: Partial<CodingAgentState>` to `ToolResult` if not present; tool-executor merges into its node output.

## Write tool freshness write (`src/tools/write.ts`)

Same pattern — after a successful write, emit freshness update for the new content.

## Runtime changes (`src/runtime.ts`)

- `setThreadId()` additionally sets a flag or directly queues a reset of `file_freshness` — implementation via an additional state-delta pushed at next `prompt()` start. Spec picks: on `setThreadId`, set `this._resetFreshnessNextTurn = true`; at `prompt()` entry, if true, include `file_freshness: {}` in the graph input (not merged — replacing empty keeps existing guard).
- Alternative: put the reset inside `setThreadId`'s existing `emit()` path by dispatching an explicit `set_file_freshness_empty` message. That's ugly. Spec picks first option.

## Settings additions (`src/types.ts`, `src/defaults.ts`)

```ts
Settings.edit = {
  ...existing S02 keys (auto_rollback_on_test_fail, test_command, test_timeout_ms, test_cwd, max_ledger_bytes_per_file, preserve_ledger_turns)...,
  freshness_mode: "strict",                // "strict" | "warn" | "off"
  freshness_ttl_ms: 0,                      // 0 = never expire
  allow_fuzzy: false,
  verify_fatal: false,
  max_freshness_file_bytes: 50 * 1024 * 1024, // 50 MiB
};
```

## RPC events (`src/modes/rpc.ts`)

Additive events (all structured passthrough, no translateEvent changes):

- `edit_stale_warning { path: string; agent_id: string; reason: "no_read"|"mtime_drift"|"hash_drift"|"ttl_expired"; freshness_age_ms?: number }`
- `edit_fuzzy_applied { path: string; agent_id: string; normalizations_applied: string[]; match_count_before_normalize: number; match_count_after_normalize: number }`
- `edit_verify_failed { path: string; agent_id: string; expected_sha: string; actual_sha: string; error?: string }`

## SessionStore

No schema changes. Freshness / warnings / verify events are event-only — tool-result entry already carries outcome.

## Tests

Unit tests:

1. `test/tools/freshness.test.ts` — `captureFreshness`, `verifyFreshness`, `freshnessKey`; kinds: no_read, mtime_drift, hash_drift, ttl_expired, over_cap mtime-only
2. `test/tools/fuzzy-normalizer.test.ts` — each normalization class exercised with before/after; no-op input returns empty `applied`; sequential application
3. `test/tools/edit-atomicity.test.ts` — overlap detection, multi-match, zero-match, empty-old, identical pair, three-pair-happy-path

Integration test:

4. `test/integration/slice-03-edit-hardening.test.ts` — all 17 PRP Success Criteria cases

Regression: full suite green (577+1 → ~603+1).

## Advisor decisions recorded at design time

- **Freshness reducer = merge-in-place** (OQ-5) — per-key last-wins preserves unrelated keys; essential for cross-turn accumulation.
- **Two-layer fuzzy opt-in** (OQ-2) — both settings and per-call required. Prevents accidental global normalization.
- **verify_failed does NOT auto-retry** (OQ-3) — report the hash; let the model/user decide. Avoids silent corruption loops.
- **Full-file sha256 with hard cap** (OQ-4) — 50 MiB default; beyond cap, mtime-only guard applies.
- **write_file updates freshness** (OQ-6) — writes are authoritative knowledge of current content.
- **Fuzzy writes normalized content** (OQ-7) — matches pi; surfaced via event. A higher-fidelity "preserve surrounding text" variant is out of S03 scope.
- **Freshness reset on `setThreadId`** (OQ-1) — runtime flag + next-prompt input reset. Surface the reset via state channel so it's visible in checkpointer.

## Out-of-scope reminders

- Line-number edits — rejected (CC bar is exact-match).
- Tree-sitter AST edits — S22 optional.
- Retry on verify fail — not auto.
- Rollback on verify fail — S02 auto-rollback still applies if Edit+test harness is active; S03 doesn't change that flow.
- Cross-agent freshness sharing — explicitly keyed by `agent_id` so it can't share.

## Risks and mitigations

- **Risk:** Large repo with many reads — freshness map grows unboundedly. **Mitigation:** TTL + eventual eviction at session end (checkpoint-level GC); bounded by real file count; map keys are short strings.
- **Risk:** Windows path normalization — two reads at `C:\foo` and `c:/foo` hash to different keys. **Mitigation:** `path.resolve` produces stable normalized paths; document Windows quirks.
- **Risk:** Partial-read sha256 cost — reads of large log files with offset/limit now trigger a separate full-file hash. **Mitigation:** `max_freshness_file_bytes` cap; log over-cap as debug event; consumer can raise cap.
- **Risk:** Post-write verify race — another process modifies the file between write and re-read. **Mitigation:** verify failure is classified `"recoverable"` by default; user/model decides; event captures the race.
- **Risk:** Freshness reducer — if `@oni.bot/core` reducers don't support the shape we need, we inline a channel adapter. **Mitigation:** spec picks inline `mergeRecord<T>()` helper.

# S03 Implementation Plan

_PRP: `clean-room/parity/s03-prp.md`. Spec: `docs/superpowers/specs/2026-04-12-s03-edit-hardening.md`. Slice branch: `feat/parity-v0.2-s03-edit-hardening`. Execution: subagent-driven._

## Task Ordering

### T1 — State channel + reducer

**Files:** `src/state.ts`, `src/types.ts`
**Work:**
- Define `FreshnessEntry` type per spec.
- Inline `mergeRecord<T>()` reducer helper.
- Add `file_freshness: Record<string, FreshnessEntry>` to `CodingAgentState` + `codingAgentChannels` (reducer = `mergeRecord`).

**Acceptance:** typecheck green; existing tests pass.

### T2 — Settings additions

**Files:** `src/types.ts`, `src/defaults.ts`
**Work:** Extend `Settings.edit` with 5 new keys per spec (`freshness_mode`, `freshness_ttl_ms`, `allow_fuzzy`, `verify_fatal`, `max_freshness_file_bytes`).

**Acceptance:** typecheck green; existing settings tests pass.

### T3 — Freshness helper unit tests (TDD)

**Files:** `test/tools/freshness.test.ts` (new)
**Work:** Write 5+ unit tests for `captureFreshness`, `verifyFreshness`, `freshnessKey` before code exists. Cases: happy, no_read, mtime_drift, hash_drift, ttl_expired, over_cap.

### T4 — Freshness helper implementation

**Files:** `src/tools/freshness.ts` (new)
**Work:** Implement per spec. `fs.promises` + `crypto.createHash('sha256')`. Returns discriminated union for verify result.

**Acceptance:** T3 tests pass.

### T5 — Fuzzy normalizer unit tests (TDD)

**Files:** `test/tools/fuzzy-normalizer.test.ts` (new)
**Work:** Tests for each normalization class + composition + idempotence. ~6 tests.

### T6 — Fuzzy normalizer implementation

**Files:** `src/tools/fuzzy-normalizer.ts` (new)
**Work:** Implement `normalizeContent` per spec.

**Acceptance:** T5 tests pass.

### T7 — Atomicity validator unit tests (TDD)

**Files:** `test/tools/edit-atomicity.test.ts` (new)
**Work:** Tests for overlap, multi-match, zero-match, empty-old, identical, three-pair happy path. ~6 tests.

### T8 — Atomicity validator implementation

**Files:** inline in `src/tools/edit.ts` or a new `src/tools/edit-atomicity.ts`
**Work:** Implement `validateAtomicity(original, pairs)` per spec.

**Acceptance:** T7 tests pass.

### T9 — Read tool freshness write

**Files:** `src/tools/read.ts`
**Work:**
- After successful read, capture freshness (full-file sha; respects `max_freshness_file_bytes` cap).
- Return freshness update in the tool's result — via existing `ToolResult.state_delta?` field. If that field doesn't exist yet on `ToolResult`, add it and wire tool-executor to merge `state_delta` into the node's output state.
- Guard: over-cap files get `over_cap: true, sha256: ""`.

**Acceptance:** typecheck green; existing read tool tests pass; adding `state_delta` field is backward-compat (optional).

### T10 — Write tool freshness write

**Files:** `src/tools/write.ts`
**Work:** After successful write, emit freshness update for the written content (no extra read — hash the just-written bytes).

**Acceptance:** typecheck green.

### T11 — Edit tool freshness guard (TDD)

**Files:** `test/integration/slice-03-edit-hardening.test.ts` (new, 4 cases), then `src/tools/edit.ts`
**Work:** Write integration tests first for the freshness-guard paths (happy, ESTALE_NO_READ, ESTALE_MTIME_DRIFT, ESTALE_HASH_DRIFT).

Implement:
- In edit_file handler, FIRST thing: resolve absolute path, look up freshness key, call `verifyFreshness`.
- On strict reject: return `{success:false, error, error_code, class:"recoverable"}` — do NOT proceed, do NOT hit S02 ledger, do NOT open mutation lock.
- On warn: emit `edit_stale_warning` event (via `getStreamWriter()?.emit`) and proceed.
- On off: skip guard.

**Acceptance:** 4 integration cases pass.

### T12 — Edit tool atomicity wiring (TDD)

**Files:** extend `test/integration/slice-03-edit-hardening.test.ts` (2 cases), then `src/tools/edit.ts`
**Work:** Integration tests for ambiguous-match + overlap-reject.

Implement: after freshness guard, call `validateAtomicity`. On fail, return structured error with `pair_errors`. No write, no ledger.

**Acceptance:** 2 cases pass.

### T13 — Edit tool fuzzy wiring (TDD)

**Files:** extend `test/integration/slice-03-edit-hardening.test.ts` (2 cases), then `src/tools/edit.ts`
**Work:** Tests for fuzzy-off (mismatch fails) + fuzzy-on (normalizations applied, event fired).

Implement:
- Always try exact first.
- If exact failed AND `settings.edit.allow_fuzzy === true` AND `args.allow_fuzzy === true`:
  - Call `normalizeContent(original)` + normalize each pair's oldText.
  - Re-run `validateAtomicity` on normalized original.
  - On success: emit `edit_fuzzy_applied` with normalizations list, use normalized content as write base.
  - Record `normalizations_applied` in tool result.

**Acceptance:** 2 cases pass.

### T14 — Edit tool post-write verify (TDD)

**Files:** extend `test/integration/slice-03-edit-hardening.test.ts` (2 cases), then `src/tools/edit.ts`
**Work:** Tests for verify-pass + verify-fail (simulated via intercepting fs between write and re-read).

Implement:
- After `fs.writeFile`, re-read file bytes, sha256, compare to expected-content hash.
- On mismatch: emit `edit_verify_failed`, set `verify: {ok:false, expected_sha, actual_sha}`, classify result (unrecoverable if `verify_fatal`, else recoverable).
- On match: set `verify: {ok:true}`, class stays `"ok"`.

**Acceptance:** 2 cases pass.

### T15 — setThreadId clears freshness (TDD)

**Files:** extend integration test (1 case), then `src/runtime.ts`
**Work:** Test: read on thread A → switch to thread B → edit on B rejects `ESTALE_NO_READ`.

Implement: on `setThreadId`, set runtime flag; on next `prompt()` input state, include `file_freshness: {}` as a reset (not merge — clears all keys).

**Note:** Spec picks "replace the whole map on thread switch". This is semantically different from the merge reducer's normal operation. Implement: at prompt-entry, if reset flag set, explicitly write `{file_freshness: {}}` into input state (which merge-reducer will merge into existing — so we need a special clear signal. Advisor: simplest fix is to also set a side-channel reset in runtime directly on setThreadId by using a temporary channel `_reset_freshness: true` that the reducer checks. OR: have setThreadId eagerly clear — but state is graph-owned, not runtime-owned.).

**Advisor resolution during implementation:** try this; if the reducer semantics make it awkward, another path is to carry `agent_id + thread_id` in the freshness key (so switching thread naturally invalidates the whole map). Pick whichever lands cleanly; document choice in summary.

**Acceptance:** 1 case passes.

### T16 — N=2 isolation + TTL + mode tests

**Files:** extend integration test (4 cases)
**Work:** Tests for:
- N=2 isolation: parent reads, subagent edits → subagent rejects (separate `agent_id`)
- Warn mode drift → proceeds with event
- Off mode → no guard
- TTL expiry → treated as no-read

All work with existing implementation; these are contract tests.

**Acceptance:** 4 cases pass.

### T17 — Verify by sha of transformed content on write_file

**Files:** `src/tools/write.ts`
**Work:** Add post-write verify to write_file (mirror edit's; same settings apply to write semantics as well — both are mutations).

**Acceptance:** existing write tool tests pass; at least one integration test validating.

### T18 — Full verification + smoke

**Work:**
- `npm run typecheck` clean
- `npm run lint` clean
- `npm test` — ~603+1 total (577+1 prior + ~26 new = 6 freshness unit + 6 normalizer + 6 atomicity + 15 integration across T11-T16)
- `npm run build`
- Smoke: `node dist/cli.js -p "respond PONG" --model openai/gpt-4o-mini` → PONG

**Acceptance:** all green.

## Execution notes

- Task order strict. Typecheck between tasks.
- TDD on T3, T5, T7, T11, T12, T13, T14, T15, T16 — test first.
- No scope creep. Log surprises to `clean-room/parity/NOTES.md` with `[S03-adjacent]`.
- All work on slice branch. NO push, NO PR, NO master.
- PRP's 7 open questions resolved with defaults (see spec §Advisor decisions). If the codebase dictates otherwise, document.

## Post-implementation

1. All tests green.
2. Write `clean-room/parity/s03-summary.md`.
3. `git checkout feat/coding-agent-parity-v0.2 && git merge --no-ff feat/parity-v0.2-s03-edit-hardening`.
4. Delete slice branch locally.

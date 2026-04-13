# S08 Implementation Plan

_PRP: `clean-room/parity/s08-prp.md`. Spec: `docs/superpowers/specs/2026-04-12-s08-compaction.md`. Slice branch: `feat/parity-v0.2-s08-compaction`._

## Pre-survey

Before T1, read:
- `src/compaction.ts` — current shape of `compact()` and `CompactionInput`.
- `src/nodes/compaction.ts` — node flow, existing PreCompact/PostCompact integration.
- `src/state.ts` — where `compact_escalation_level`, `subagent_brief`, `coordinator_brief` will live; how `halt_reason` union is expressed.
- `src/types.ts` — `settings.compaction` block; `SessionEntry` union.
- `src/runtime.ts` — how compaction node is constructed; where `state.agent_role` is threaded; turn-end reset opportunities.
- `src/modes/rpc.ts` — existing `compact` handler (if any); where to add `get_compaction_status`.
- `src/drivers/dispatch.ts` (DispatchDriver) — `getDriver(modelName)` signature; lazy instantiation.
- `src/tools/freshness.ts` — FreshnessEntry shape for restoration ranking.
- `src/hooks/engine.ts` — HookPayload shape; confirm payload object is open for extension.
- `src/session-store.ts` — CompactionEntry payload type; confirm payload is a JSON blob (no migration).

## Task Ordering

### T1 — Settings + state channels + halt_reason extension

**Files:** `src/types.ts`, `src/defaults.ts`, `src/state.ts`
**Work:**
- Extend `settings.compaction` with: `max_summary_tokens`, `summary_model?`, `restore_files_top_k`, `restore_file_max_bytes`, `restore_bytes_budget`, `escalation_steps`, `subagent_brief_max_tokens`.
- Apply defaults in `defaults.ts`.
- Add state channels: `compact_escalation_level` (lastValue 0), `subagent_brief` (lastValue null), `coordinator_brief` (lastValue null).
- Extend `halt_reason` union with `"overflow_after_compact"`.
**Acceptance:** typecheck green.

### T2 — Escalation helper (TDD)

**Files:** `test/compaction/escalation.test.ts` (new, ~4 cases), `src/compaction-escalation.ts` (new)
**Work:**
- Tests first: `applyEscalation(base, level, steps)` returns `base * steps[level-1]` for levels 1-3; returns `base` for level 0; `shouldAbort(level)` true iff level > 3.
- Implement pure functions.
**Acceptance:** T2 passes.

### T3 — Compaction templates module

**Files:** `src/compaction-templates.ts` (new)
**Work:**
- Export `ROOT_SUMMARY_TEMPLATE` (current prompt), `ROOT_FOLD_TEMPLATE`, `SUBAGENT_BRIEF_TEMPLATE`, `COORDINATOR_SUMMARY_TEMPLATE`.
- Export helper `selectTemplate(role, hasPriorSummary) → string`.
**Acceptance:** typecheck green.

### T4 — Iterative fold core (TDD)

**Files:** `test/compaction/iterative-fold.test.ts` (new, ~5 cases), `src/compaction.ts` (refactor)
**Work:**
- Tests first:
  1. Prior summary detection — when `messages[0].content` contains `<conversation_summary>`, `extractPriorSummary()` returns inner text; else null.
  2. `compact()` with prior summary uses fold template (scripted driver verifies system prompt contains `<prior>`).
  3. `compact()` without prior summary uses root template (no `<prior>` tag).
  4. `summaryDriver` used instead of `driver` when provided.
  5. Summary exceeding `max_summary_tokens` triggers second prompt with stricter instructions; if still over, truncates at token boundary.
- Extend `CompactionInput` with `agentRole`, `escalationLevel`, `keepRecentApplied`, `priorSummary`, `summaryDriver`, `summaryModelName`.
- Extend `CompactionResult` with `agentRole`, `escalationLevel`, `restoredFiles: []` (empty at this layer; filled by node), `brief` (null at this layer).
- Implement `extractPriorSummary`, `hasPriorSummary`, template selection, driver routing.
- Use `findCutPoint(messages, keepRecentApplied)` (input, not settings).
**Acceptance:** T4 passes.

### T5 — File restoration (TDD)

**Files:** `test/compaction/restore.test.ts` (new, ~6 cases), `src/compaction-restore.ts` (new)
**Work:**
- Tests first:
  1. Top-K selection orders by max(last_read_turn, last_edit_turn) desc.
  2. Edit vs read tie-break: edit wins at equal turns.
  3. Budget cap drops lowest-ranked whole entries.
  4. Per-file max_bytes truncates snippet.
  5. Missing file (read returns null) emits skip entry in result + no message.
  6. Empty freshness → empty result, no messages.
- Implement `selectRestoreFiles(freshness, cutIndex, opts)` and `buildRestoredMessages(files, opts, readFile)`.
- Synthetic message shape per spec: `role: "tool"`, `tool_call_id: "restore-<i>"`, content wrapped in `<restored_file>` tags.
**Acceptance:** T5 passes.

### T6 — Subagent brief path (TDD)

**Files:** `test/compaction/subagent-brief.test.ts` (new, ~3 cases)
**Work:**
- Tests first:
  1. `agent_role: "subagent"` + scripted driver echoing a structured brief → summary field = brief text, falls within `subagent_brief_max_tokens` after second-prompt retry.
  2. Subagent path skips file restoration (result.restoredFiles empty even when freshness is rich).
  3. `agent_role: "root"` leaves `brief` null.
- These are behavioral tests at the `compact()` layer (the node wires the channel write).
**Acceptance:** T6 passes.

### T7 — Compaction node integration (TDD)

**Files:** extend `test/integration/slice-08-compaction.test.ts` (new — start with 3 cases), `src/nodes/compaction.ts`
**Work:**
- Tests first:
  1. Escalation level 1→2: scripted driver reports overflow twice, second call verifies `keep_recent_applied` dropped 25%, `compaction_escalated {level: 2}` fired.
  2. Escalation level 3→abort: third overflow fires `compaction_aborted`, state patch has `halt_reason: "overflow_after_compact"`.
  3. PreCompact payload contains new fields (`agent_role`, `escalation_level`, `summary_model_resolved`, `prior_summary_present`).
- Extend `CompactionNodeDeps` with `dispatchDriver`, `readFile`.
- Wire escalation decision at top of node; abort fast on level 4.
- Compute `keepRecentApplied` before calling `compact()`.
- Resolve summary driver via `dispatchDriver?.getDriver(summary_model)`.
- Extract prior summary before calling `compact()`; drop from messages passed in.
- After `compact()`, build restored messages for root role via `buildRestoredMessages`; skip for subagent.
- Populate `subagent_brief` in state patch for subagent role.
- Emit all new events (`compaction_escalated`, `compaction_aborted`, `compaction_file_restored`, `compaction_file_restore_skipped`, `compaction_brief_produced`) via `emitDirect` when present, else via writer.
- Extend PreCompact + PostCompact payloads per spec.
- Extend SessionStore CompactionEntry payload with new fields.
- Reset `skill_depth: 0` in state patch on successful compaction.
- Include `compact_escalation_level` bookkeeping in state patch.
**Acceptance:** T7's 3 cases green.

### T8 — Full integration coverage (TDD)

**Files:** extend `test/integration/slice-08-compaction.test.ts` (+7 cases)
**Work:**
Cover Success Criteria 1-10 end-to-end:
- #1 iterative fold: two sequential threshold compactions in one thread; verify second summary references content from first chunk.
- #3 summary_model routes through DispatchDriver: spied dispatch returns a marker driver; PreCompact payload carries resolved name.
- #4 file restoration end-to-end: freshness populated with 5 entries → top 3 restored → events fired in order → kept-tail reads restored content.
- #5 subagent N=2: two runtimes (parent root + subagent); subagent compacts → brief in state + SessionEntry + event.
- #6 hook payload assertions: scripted hook captures PreCompact + PostCompact payloads, assertions on extended fields.
- #7 skill_depth reset: integration with S07 — invoke skill to depth 2 → trigger compaction → skill_depth = 0 in next turn.
- #8 SessionStore CompactionEntry persistence: reload store, read entry, assert extended fields present.
- #9 `get_compaction_status` RPC returns expected shape with and without `thread_id`.
- #10 regression guard: existing compaction tests remain green (explicit re-run).
**Acceptance:** All success-criteria cases green.

### T9 — Runtime wiring

**Files:** `src/runtime.ts`, `src/main.ts`
**Work:**
- Pass `dispatchDriver` into `makeCompactionNode({...})`.
- Pass `readFile: fs.promises.readFile` (or test-injectable override) into node deps.
- In `prompt()` turn-end path: reset `compact_escalation_level` to 0 as part of turn bookkeeping (same patch that increments turn_count).
- Verify `state.agent_role` threads through — compaction node reads it from state, so no runtime param change needed beyond what S01 already provides.
**Acceptance:** Existing runtime tests green; no regression.

### T10 — RPC commands

**Files:** `src/modes/rpc.ts`
**Work:**
- Extend existing `compact` handler (if present) return shape with `restored_files` and `escalation_level`. If not present, add manual-trigger command.
- Add `get_compaction_status({thread_id?})` handler.
- Add SessionStore helper `getLastCompactionEntry(threadId)` if not already present; query `entries where kind = "compaction" order by id desc limit 1`.
- Integration test cases for both in T8 #9.
**Acceptance:** T8 #9 green.

### T11 — Full verification + smoke

**Work:**
```
cd packages/coding-agent && npm run typecheck && npm run lint && npm test && npm run build
node dist/cli.js -p "respond PONG" --model openai/gpt-4o-mini
```
Plus one manual-compaction verification with a low threshold to confirm iterative fold works on a real provider (quick — 3 turns with reduced `reserve_tokens`).
**Acceptance:** all green. ~833+1 tests (805+1 before + ~28).

## Execution notes

- Strict order; typecheck between tasks.
- TDD on T2, T4, T5, T6, T7, T8.
- No scope creep; log any `[S08-adjacent]` discoveries to `clean-room/parity/NOTES.md`.
- NO push / PR / master / force-add summary. Slice branch → umbrella with `--no-ff` only.
- PRP's 8 OQs pre-resolved per spec.
- S04 retention flake is accepted pre-existing — don't try to fix it in this slice.

## Post-implementation

1. All tests green (805+1 baseline → ~833+1).
2. Write `clean-room/parity/s08-summary.md` on disk (NOT tracked).
3. `git checkout feat/coding-agent-parity-v0.2 && git merge --no-ff feat/parity-v0.2-s08-compaction`.
4. Delete slice branch.

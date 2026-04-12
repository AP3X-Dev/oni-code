# S02 Design Spec — Tool Error Taxonomy + Auto-Rollback

_Date: 2026-04-12. PRP: `clean-room/parity/s02-prp.md`. Built on S01 foundation (agent_role/agent_id channels, halt_reason/halt_detail state, loop_halt node)._

## Architecture at a glance

```
tool_executor (receives pending_tools[0])
  │
  ├─ loop_detector.observe()            (S01 — unchanged)
  │     └─ repeated → halt_reason="loop_detected"
  │
  ├─ handler_invoke_with_retry()        (NEW)
  │     ├─ handler returns class:"transient"  → retry N times w/ backoff → final class
  │     ├─ handler throws                      → catch → class by pattern match
  │     └─ handler returns class:"ok"|"recoverable" → no retry
  │
  ├─ if handler was edit_file + success:
  │     └─ if settings.edit.auto_rollback_on_test_fail + test_command:
  │           run test_command via BashController
  │           └─ exit ≠ 0  → rollback_ledger.replay(agent_id, turn_index)
  │                           → emit tool_rolled_back per file
  │                           → persist `rollback` SessionStore entry
  │                           → override current result: class:"unrecoverable"
  │
  └─ final_class:
        ├─ "ok" | "recoverable" | "transient"(exhausted) → continue to llm_call
        ├─ "unrecoverable"                                → halt_reason="unrecoverable_error"
        │                                                   + aborted=true + clear pending_tools
        │                                                   → routeAfterToolExecutor → loop_halt → END
        └─ "policy_blocked" | "subagent_failed" | ...     → reserved, not emitted in S02
```

Graph-level wiring inherited from S01; new halt_reason value routes through the existing loop_halt path.

## ToolResultClass (src/types.ts)

```ts
export type ToolResultClass =
  | "ok"                     // default on success
  | "transient"              // retry at tool-executor level (network, lock, rate limit)
  | "recoverable"            // default on caught error; model decides next step
  | "unrecoverable"          // halt turn — structural failure of tool or rollback
  | "policy_blocked"         // reserved for S05 (permissions)
  | "subagent_failed"        // reserved for S12 (subagent terminal error)
  | "coordinator_aborted"    // reserved for S13/S14
  | "worktree_conflict";     // reserved for S12 (concurrent edit)
```

Tool result shape gains `class?: ToolResultClass` — optional for backward compat.

## RollbackLedger (src/rollback-ledger.ts — new file)

```ts
export interface LedgerEntry {
  agent_id: string;
  turn_index: number;
  tool: "edit_file" | "write_file";
  path: string;            // absolute
  encoding: BufferEncoding | "binary" | "absent";
  pre_image: Buffer | null;   // null when "was absent" (file created by write)
  pre_mtime: number | null;   // null when "was absent"
  at: Date;
  over_cap?: true;            // flag when pre-image exceeded max_ledger_bytes_per_file — entry exists but replay skips with warning
}

export interface RollbackLedger {
  append(entry: Omit<LedgerEntry, "at">): void;
  replay(agent_id: string, turn_index: number): Promise<string[]>; // returns rolled-back paths
  clear(agent_id?: string, turn_index?: number): void; // full clear if both args absent
  size(): number;
  entriesFor(agent_id: string, turn_index: number): ReadonlyArray<LedgerEntry>;
}

export function createRollbackLedger(opts?: { maxBytesPerFile?: number }): RollbackLedger;
```

- Closure pattern; ledger is an in-memory array indexed by `(agent_id, turn_index)`.
- `append` respects `maxBytesPerFile` (default 10 MiB from `settings.edit.max_ledger_bytes_per_file`). Over-cap entries: stored with `over_cap: true` and `pre_image: null`; `replay` skips them, emits a `tool_rolled_back{over_cap:true}` warning event.
- `replay` processes entries newest → oldest within the key. Writes Buffer via `fs.writeFile` (or `fs.unlink` for "was absent"). Restores mtime best-effort via `fs.utimes`.
- `clear(agent_id, turn_index)`: surgical — remove matching entries only. No args → clear all (used on runtime teardown).

## Runtime wiring (src/runtime.ts)

Runtime owns the ledger (or is constructed with one injected — for tests).

```ts
constructor(deps: {
  ...existing...
  rollbackLedger?: RollbackLedger;
}) {
  this.rollbackLedger = deps.rollbackLedger ?? createRollbackLedger({...});
}

get rollbackLedger(): RollbackLedger;

// Per-turn lifecycle:
// - prompt() start: if settings.edit.preserve_ledger_turns === 0, clear(agent_id, turn_index-1) for prior turn
// - prompt() normal end (successful stream): ledger retained through finally block; cleared at top of next prompt
// - prompt() mid-turn rollback fired: entries for this turn are consumed (replay), emptied (clear)
//
// rollback_turn() RPC method:
// - reject if this.inFlight (current turn)
// - default agent_id = this.agentId; default turn_index = this.turnIndex (last completed)
// - call ledger.replay(agent_id, turn_index) → return file list
```

Thread rebind (`setThreadId`) does NOT clear the ledger — different thread, but same runtime/agent. Ledger is per-`agent_id`, not per-thread. Tests exercise this invariant.

## tool-executor changes (src/nodes/tool-executor.ts)

Replace the single-shot invocation with a classified retry loop. Pseudocode:

```
async function invokeWithClass(handler, args, state, deps, signal) {
  const maxAttempts = 1 + settings.tools.transient_retries;   // inclusive of first attempt
  let last: ToolResult | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) return { success: false, output: "aborted", class: "recoverable" };
    try {
      const out = await handler(args, state);
      const cls = normalizeClass(out);  // defaults: ok on success, recoverable on !success
      last = { ...out, class: cls };
      if (cls !== "transient" || attempt === maxAttempts) return last;
      emit("tool_retry", { tool: head.name, attempt, reason: truncate(out.error) });
      await sleep(100 * Math.pow(2, attempt - 1));
    } catch (e) {
      const cls = classifyException(e, settings.tools.unrecoverable_error_patterns);
      last = { success: false, output: "", error: (e as Error).message, class: cls };
      if (cls !== "transient" || attempt === maxAttempts) return last;
      await sleep(100 * Math.pow(2, attempt - 1));
    }
  }
  return last!;
}
```

After invocation returns:

1. Emit `tool_end` (existing) carrying `class` in payload (additive field).
2. Persist tool-result SessionStore entry (existing, annotated with `class`).
3. If tool is `edit_file` + `class === "ok"` + auto-rollback enabled + test_command set:
   - Run `test_command` via BashController (reuses existing util; timeout per `settings.edit.test_timeout_ms`).
   - On exit ≠ 0 (or spawn failure / timeout): run `rollback_ledger.replay(state.agent_id, state.turn_count)`, emit `tool_rolled_back` per file, persist `rollback` entry to SessionStore, override the current tool-result with `class:"unrecoverable"` and error text summarizing the rollback.
4. If final `class === "unrecoverable"`:
   - Return state update: `{halt_reason:"unrecoverable_error", halt_detail:{tool, error, class:"unrecoverable"}, aborted:true, pending_tools:[]}`.
   - S01's `routeAfterToolExecutor` (already there) sees halt_reason and routes to loop_halt.
5. Otherwise: return existing `{messages:[toolMessage(...)], pending_tools:rest}` — normal flow.

## Edit / Write tool changes

Inject `rollbackLedger` into the tools' creation deps (via `tools/index.ts` registration). In each tool:

- **edit_file**: before writing new content, read current bytes + mtime. Call `rollbackLedger.append({agent_id, turn_index, tool:"edit_file", path, encoding, pre_image, pre_mtime})`. THEN write. If write fails, the entry remains — that's fine; replay is idempotent (writing back the pre-image to a file that's still at pre-image is a no-op).
- **write_file**: check if file existed. If yes: same as edit. If no: append with `encoding:"absent", pre_image:null, pre_mtime:null`. Replay of an "absent" entry = `fs.unlink`.

Both tools need `agent_id` and `turn_index` in their handler args or state. `agent_id` is on `state.agent_id`; `turn_index` is on `state.turn_count`. Handlers receive `state` as second arg — already wired from S01.

## Settings additions (src/types.ts, src/defaults.ts)

```ts
settings.tools = {
  transient_retries: 3,                            // default
  unrecoverable_error_patterns: [                  // regex strings
    "^EACCES:.*directory",
    "^EMFILE:",                                    // too many open files
    "^ENFILE:",
    "^spawn ENOENT",                               // missing binary for tool-shelled command
  ],
};

settings.edit = {
  auto_rollback_on_test_fail: false,               // opt-in
  test_command: null as string | null,
  test_timeout_ms: 60000,
  test_cwd: null as string | null,                 // defaults to runtime.cwd
  max_ledger_bytes_per_file: 10 * 1024 * 1024,     // 10 MiB
  preserve_ledger_turns: 0,                        // 0 = clear on next turn
};
```

## RPC surface (src/modes/rpc.ts)

New command:

```
rollback_turn({ agent_id?: string; turn_index?: number }) -> { rolled_back_files: string[] }
```

Handler: throws if `runtime.inFlight`; otherwise calls `runtime.rollbackTurn({...})` (new method that delegates to ledger.replay + emits events + persists entry + clears ledger entries).

New events (all additive):

- `tool_retry { tool, attempt, reason, agent_id }`
- `tool_rolled_back { tool, path, agent_id, reason, over_cap? }`

Existing `turn_end.stop_reason` extended: adds `"unrecoverable_error"` (S01 added `"halted"`). Runtime maps `halt_reason==="unrecoverable_error"` → `stop_reason="unrecoverable_error"`; otherwise S01's existing `"halted"` mapping.

## SessionStore (src/session-store.ts)

Entry kind union gains `"rollback"`. Payload:

```ts
{ agent_id, turn_index, reason, files: string[], ledger_size: number }
```

No migration needed (append-only).

## Tests

Test files:

1. `test/rollback-ledger.test.ts` (unit) — 5 cases
   - append + entriesFor by key
   - replay restores bytes + mtime
   - replay order (newest first)
   - over-cap entry skipped in replay with warning
   - keyed isolation: append under (A, 1), replay (B, 1) no-ops

2. `test/classification.test.ts` (unit) — 3 cases
   - default `"ok"` on success
   - default `"recoverable"` on caught error
   - explicit `class` on handler result preserved

3. `test/integration/slice-02-error-taxonomy.test.ts` — 8 cases per PRP Success Criteria + N=2 isolation

Regression: full suite must stay green. Expected total: ~565 + 1 skipped.

## Advisor decisions recorded at design time

- **Retry in tool-executor, not inside handlers** (PRP §Patterns to Avoid) — single authority, no double retry.
- **Ledger is runtime-local not state-channel** — pre-images are MB-sized; checkpoint would balloon.
- **Fail-closed on test-command errors** — a broken verification must not silently bless broken edits.
- **Rollback is this-agent-only by default** (OQ-4) — parent doesn't recurse into subagent ledgers; cross-agent coordination is S13.
- **Transient retry does NOT re-enter loop-detector** (OQ-7) — retries are the executor's internal business; the detector observes one model-requested call.
- **`preserve_ledger_turns` default 0** (OQ-6) — rollback scope is "current turn"; persisting multi-turn pre-images is a separate "undo history" feature for a future slice.

## Out-of-scope reminders (for implementer)

- Do NOT retry inside any handler.
- Do NOT add rollback triggers other than the Edit+test path.
- Do NOT persist pre-image bytes to SessionStore.
- Do NOT change driver-level retry (`src/retry.ts`) semantics.
- Do NOT delete existing functionality.
- Do NOT add new runtime deps.

## Risks and mitigations

- **Risk:** Ledger mem-growth in long edit-heavy turns. **Mitigation:** per-file cap (NFR-1); cleared at turn end.
- **Risk:** `test_command` contention with concurrent runtimes. **Mitigation:** BashController's existing concurrency model; test commands are ad-hoc and rarely concurrent. Document for S17 (Monitor) if it becomes an issue.
- **Risk:** classification regex set poorly chosen; legitimate errors become "unrecoverable". **Mitigation:** conservative defaults (only genuinely-fatal patterns); settings override available; escape hatch is "if we classified wrong, the model sees error and can decide."
- **Risk:** Pre-image restore fails mid-replay (disk full). **Mitigation:** best-effort; log the failure as part of `tool_rolled_back` event with `restore_error` field.

# S01 Implementation Plan

_PRP: `clean-room/parity/s01-prp.md`. Spec: `docs/superpowers/specs/2026-04-12-s01-turn-loop-discipline.md`. Target branch: `feat/parity-v0.2-s01-turn-loop-discipline` (new, cut from `feat/coding-agent-parity-v0.2`). Execution approach: subagent-driven-development._

## Task Ordering

Ordered by dependency: each task must complete green before the next starts. TDD enforced — where the task has behavior, tests come first.

### T1 — State-channel additions

**Files:** `src/state.ts`
**Work:**
- Add `agent_role`, `agent_id`, `parent_agent_id`, `turn_count`, `halt_reason`, `halt_detail` to `CodingAgentState` type.
- Add matching entries to `codingAgentChannels` using `lastValue` with defaults per spec.
**Acceptance:** typecheck green; no behavior change to existing tests.
**Test:** none at this step (purely structural).

### T2 — LoopDetector module (TDD)

**Files:** `src/loop-detector.ts` (new), `test/loop-detector.test.ts` (new)
**Work:**
- Write unit tests first per spec §Tests #7-11 (stable hash key-order, window rotation, threshold, read-only exemption, reset).
- Implement `createLoopDetector(opts)` returning `{observe, reset}` with inlined `stableStringify`.
- Hash: `crypto.createHash("sha256").update(stableStringify({tool,args})).digest("hex")`.
- Window: rotating array length `windowSize`, head pointer modulo length.
- Repeat semantics: count occurrences in current window before pushing; if `count + 1 >= repeatThreshold` → `repeated=true`.
**Acceptance:** new unit tests all green; no interaction with other modules.

### T3 — Settings schema + defaults

**Files:** `src/types.ts` (type), `src/defaults.ts` (defaults)
**Work:**
- Extend `Settings` type with `loop: {max_turns_by_role: {root, subagent, coordinator}, dedup_window, read_only_tools}`.
- Extend `defaultSettings()` with the defaults per spec.
- Verify existing `deepMergeSettings`/`SettingsManager` handles partial override correctly (if not, flag — but spec assumes it does).
**Acceptance:** typecheck green; existing settings tests pass; write a quick unit test for deep-merge of `loop.max_turns_by_role.root` override leaving siblings intact.
**Test:** `test/settings-loop.test.ts` (new, 1 test case).

### T4 — RPC event type extension

**Files:** `src/modes/rpc.ts`
**Work:**
- Add `turn_halted` variant to `RpcEvent` union.
- Add `"halted"` to allowed `turn_end.stop_reason` values.
- If `translateEvent` in `src/modes/print.ts` requires per-event mapping, add case (otherwise structured passthrough handles it).
**Acceptance:** typecheck green.

### T5 — SessionStore halt-kind

**Files:** `src/session-store.ts`
**Work:** Type-level addition of `"halt"` to entry-kind union if an explicit union exists; otherwise no code change needed (kinds are strings on append).
**Acceptance:** typecheck green; existing SessionStore tests pass.

### T6 — loop-halt node

**Files:** `src/nodes/loop-halt.ts` (new)
**Work:**
- Implement `makeLoopHaltNode(deps)` per spec.
- Reads `agent_id`, `agent_role`, `halt_reason`, `halt_detail`, `turn_count` from state.
- Emits `turn_halted` stream event with `{agent_id, agent_role, reason, detail}`.
- If `sessionStore` + resolved thread-id, persists entry (`kind: "halt"`, payload includes `turn_index: turn_count`). Best-effort (try/catch around the insert).
- Returns `{aborted: true}`.
**Acceptance:** typecheck green; no test at this step (covered by integration tests).

### T7 — tool_executor divergence check (TDD)

**Files:** `src/nodes/tool-executor.ts`
**Work:**
- Write integration test case first (part of slice-01 test, added here or alongside T11): scripted driver → identical bash 10x → halt.
- Add optional `loopDetector?: LoopDetector` to `ToolExecutorDeps`.
- In the returned NodeFn: after destructuring `[head]`, if `loopDetector` and `head` both present, `observe(head.name, head.args)`; if `repeated`, return `{halt_reason: "loop_detected", halt_detail: {tool: head.name, hash: obs.hash}, aborted: true, pending_tools: []}` and skip execution.
**Acceptance:** new integration test passes; existing tool-executor tests unchanged.

### T8 — llm_call turn-cap check + detector reset (TDD)

**Files:** `src/nodes/llm-call.ts`
**Work:**
- Write integration test case first: 150-turn scripted driver → halt at cap.
- Add optional `loopDetector?: LoopDetector`, `getMaxTurns?: (role) => number` to deps (simpler: read max from `state.settings.loop.max_turns_by_role`).
- At node-entry: compute `nextCount = state.turn_count + 1`; compute `max` from `state.settings.loop.max_turns_by_role[state.agent_role] ?? root`.
- If `nextCount > max`: return `{turn_count: nextCount, halt_reason: "turn_cap", halt_detail: {max, role: state.agent_role}, aborted: true}` immediately — no driver call.
- Otherwise: call `loopDetector?.reset()`; proceed with existing logic; on successful stream, ensure the returned state includes `turn_count: nextCount` AND `halt_reason: null` (clear lingering halt if any).
**Acceptance:** new integration test passes; existing llm-call tests unchanged (they don't cross the cap; `turn_count` starts at 0 → `nextCount=1 ≤ default 100`).

### T9 — graph wiring

**Files:** `src/graph.ts`
**Work:**
- Import `makeLoopHaltNode`.
- Extend `GraphDeps` with `loopDetector?`, forward to llm_call + tool_executor and to loop_halt.
- Add node `loop_halt`.
- Extend `routeAfterLLM`: first check `if (state.halt_reason) return "halted";` before existing checks.
- Add `halted: "loop_halt"` to conditional edges after llm_call.
- Add new `routeAfterToolExecutor = (s) => s.halt_reason ? "halted" : "continue"`.
- Replace unconditional `graph.addEdge("tool_executor", "llm_call")` with `graph.addConditionalEdges("tool_executor", routeAfterToolExecutor, {halted: "loop_halt", continue: "llm_call"})`.
- Add `graph.addEdge("loop_halt", END)`.
**Acceptance:** typecheck green; existing graph tests pass.

### T10 — runtime wiring

**Files:** `src/runtime.ts`
**Work:**
- Add optional deps: `agentRole?: "root"|"subagent"|"coordinator"`, `parentAgentId?: string|null`, `agentIdProvider?: () => string`, `loopDetector?: LoopDetector`.
- In constructor: `this.agentId = deps.agentIdProvider?.() ?? crypto.randomUUID()`.
- Public readonly getters: `agentId`, `agentRole` (default "root"), `parentAgentId` (default null).
- In `prompt()` — when assembling graph input — add `agent_role: this.agentRole`, `agent_id: this.agentId`, `parent_agent_id: this.parentAgentId`.
- In `setThreadId()`: after existing logic, call `this.deps.loopDetector?.reset()`.
- Map `halt_reason` to `turn_end.stop_reason` in the finally-block that emits `turn_end`: if state's `halt_reason` is set, emit `{stop_reason: "halted"}` rather than `"end_turn"`. Actual detection: listen for the `halt_reason` stream event from `mapped` or, simpler, track via a local `halted = false` flag set by the `turn_halted` event arrival.

  **Implementation note for T10:** the cleanest hook is to watch `mapped.type === "turn_halted"` in the stream loop and set a local flag. Then in the finally block, pick `stop_reason = halted ? "halted" : stopReason`.
**Acceptance:** typecheck green; existing runtime tests pass.

### T11 — main.ts wiring

**Files:** `src/main.ts`
**Work:**
- After settings load: construct `loopDetector` using `settings.loop.{dedup_window, read_only_tools}` + constant threshold 3.
- Pass `loopDetector` into `compileCodingAgentGraph()` deps AND into `new AgentRuntime({...})` deps.
- Applies to both print mode and RPC mode paths.
**Acceptance:** typecheck green; smoke test — existing integration tests run (they should be unaffected — detector is per-runtime, default cap is 100).

### T12 — integration tests (the contract)

**Files:** `test/integration/slice-01-turn-loop-discipline.test.ts` (new — may be started earlier during T7/T8)
**Work:** All six integration cases per spec §Tests #1-6. Parallel compose with test utilities already in the repo (`SessionStore`, `ToolHost`, `compileCodingAgentGraph`, scripted `LLMStreamDriver`).
**Acceptance:** all six cases green.

### T13 — full verification + smoke

**Work:**
- `npm run typecheck` — must be clean.
- `npm run lint` — must be clean.
- `npm test` — all 545+1-skipped pass + new ≥10 tests (6 integration + ≥5 unit) pass.
- Manual smoke: `node dist/cli.js -p "respond with exactly PONG" --model openai/gpt-4o-mini` → `PONG`.
**Acceptance:** every check passes before moving to Phase 4 (merge).

## Execution notes for implementer subagents

- Each task in order. Mark task complete only after its acceptance criteria are satisfied.
- Between tasks, run `npm run typecheck` as a cheap sanity check.
- When writing tests (T2, T3, T7, T8, T12), test FIRST, then implementation. If a test is green without the implementation, the test is wrong.
- Do NOT add scope. If a need arises outside this plan (e.g., "while I'm here let me also fix X"), log it to `clean-room/parity/NOTES.md` for later slices — do not implement.
- Every code change stays on the slice branch `feat/parity-v0.2-s01-turn-loop-discipline`.

## Post-implementation (Phase 4 tasks, for the orchestrator)

1. Verify all tests green.
2. Write `clean-room/parity/s01-summary.md` documenting what landed, any deviation from PRP, open follow-ups.
3. `git checkout feat/coding-agent-parity-v0.2 && git merge --no-ff feat/parity-v0.2-s01-turn-loop-discipline`.
4. Delete slice branch locally.
5. Do NOT push; do NOT open PR; do NOT merge to master.

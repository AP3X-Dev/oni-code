# S01 Design Spec — Turn Loop Discipline + Agent Role Foundation

_Date: 2026-04-12. PRP: `clean-room/parity/s01-prp.md`. Advisor approved: autonomous (no ambiguities from PRP requiring escalation)._

This spec confirms the architectural shape S01 will take; it does not re-derive what the PRP already specifies. It is the output of Phase 1 (brainstorming/design) of the autonomous-advisor pipeline.

## Architecture at a glance

```
START
  └─> system_prompt_builder
        └─> llm_call                           (increments turn_count; checks cap; sets halt_reason on cap)
              ├─ routeAfterLLM -> "halted"     -> loop_halt -> END
              ├─ routeAfterLLM -> "aborted"    -> END
              ├─ routeAfterLLM -> "compact"    -> compaction -> llm_call
              ├─ routeAfterLLM -> "tool"       -> tool_executor
              │      ├─ loopDetector.observe(head.name, head.args)
              │      │     ├─ repeated & non-read-only -> halt_reason="loop_detected", aborted=true
              │      │     │     (conditional edge -> loop_halt -> END)
              │      │     └─ else -> execute tool -> llm_call
              ├─ routeAfterLLM -> "hitl"       -> hitl -> llm_call
              └─ routeAfterLLM -> "done"       -> END
```

**Nodes touched:** `llm_call` (turn-cap pre-check), `tool_executor` (divergence observe), one new node `loop_halt`. Everything else unchanged.

## State-channel changes (`src/state.ts`)

New channels added to `CodingAgentState` and `codingAgentChannels`:

| Channel | Type | Reducer | Notes |
|---|---|---|---|
| `agent_role` | `"root" \| "subagent" \| "coordinator"` | `lastValue(() => "root")` | Default root; subagent runtimes inject "subagent" at construct time |
| `agent_id` | `string` | `lastValue(() => "")` | Empty default; runtime sets on first use via `crypto.randomUUID()` (deterministic override via `agentIdProvider`) |
| `parent_agent_id` | `string \| null` | `lastValue(() => null)` | Null for root; set by subagent runtime in S12 |
| `turn_count` | `number` | `lastValue(() => 0)` | Monotonic; llm_call increments on entry |
| `halt_reason` | `"turn_cap" \| "loop_detected" \| null` | `lastValue(() => null)` | Extensible; S02 will add error-class reasons |
| `halt_detail` | `Record<string, unknown> \| null` | `lastValue(() => null)` | Structured detail — e.g. `{tool, hash}` for loop_detected |

**Why lastValue everywhere:** all of these are scalar/structural constants within a turn (agent_role/agent_id are stable; turn_count is incremented via `{turn_count: state.turn_count + 1}` in node output; halt channels are last-write-wins).

**Why not put the detector on state:** the detector's sliding window is high-frequency, high-noise, runtime-local. Checkpointing it wastes bytes and creates merge complexity; losing it on resume is harmless (divergence is a per-turn detection anyway).

## LoopDetector (`src/loop-detector.ts`) — new file

```ts
export interface LoopDetectorOpts {
  windowSize: number;              // default from settings.loop.dedup_window (6)
  repeatThreshold: number;         // default 3 (fires on 3rd identical hash within window)
  readOnlyTools: ReadonlySet<string>;
}

export interface LoopDetector {
  observe(tool: string, args: unknown): { repeated: boolean; hash: string };
  reset(): void;
}

export function createLoopDetector(opts: LoopDetectorOpts): LoopDetector;
```

- **Hash:** SHA-256 hex of `stableStringify({tool, args})`. `stableStringify` is an inlined 15-line sorted-key serializer in the same file (no new dep). Uses `node:crypto`.
- **Window:** simple rotating array of hashes, length `windowSize`. O(1) push with modulo head pointer.
- **Repeat:** `observe` counts occurrences of the new hash in the current window (before the push). `repeated=true` if count + 1 ≥ `repeatThreshold`.
- **Read-only exemption:** if `tool ∈ readOnlyTools`, `observe` does NOT push to the window and always returns `repeated=false`. This is the correct behavior for "safe repetition during exploration."
- **Reset:** zero the window and head pointer. Called at turn-start (llm_call entry) and on new_session/switch_session in the runtime.
- **Unit tests:** stable hash across key order, window rotation, threshold semantics, read-only exemption, reset clears state.

## Node changes

### `src/nodes/llm-call.ts` — additions

1. **On entry:** emit state update `{turn_count: state.turn_count + 1}` BEFORE anything else. This happens in the returned state object from a pre-stream check. (Implementation: first return-early branch; no need to mutate state mid-function.)
2. **Cap check:** compute `max = settings.loop.max_turns_by_role[state.agent_role] ?? settings.loop.max_turns_by_role.root`. If `state.turn_count + 1 > max`, return `{turn_count: state.turn_count + 1, halt_reason: "turn_cap", halt_detail: {max, role: state.agent_role}, aborted: true}` — no driver call.
3. **Reset detector:** if `deps.loopDetector` is present, call `deps.loopDetector.reset()` at turn entry (fresh detection window per turn).
4. **No change** to the driver-calling path, overflow handling, threshold compaction. Unchanged error semantics.

### `src/nodes/tool-executor.ts` — additions

1. **Pre-execute divergence check:** after reading `[head, ...rest] = state.pending_tools`, if `head` is present and `deps.loopDetector` is present, call `obs = deps.loopDetector.observe(head.name, head.args)`. If `obs.repeated`, return `{halt_reason: "loop_detected", halt_detail: {tool: head.name, hash: obs.hash}, aborted: true, pending_tools: []}` without executing.
2. **Read-only tools** are already handled inside `observe` (they never return `repeated=true`). No additional check needed here.
3. Otherwise, proceed with existing execution path unchanged.

### `src/nodes/loop-halt.ts` — new file

```ts
export type LoopHaltDeps = {
  sessionStore?: SessionStore;
  getThreadId?: () => string | undefined;
  threadId?: string;
};

export function makeLoopHaltNode(deps: LoopHaltDeps): NodeFn<CodingAgentState>;
```

- Reads `agent_id`, `agent_role`, `halt_reason`, `halt_detail`, `turn_count` from state.
- Emits stream event `turn_halted` via `getStreamWriter()?.emit("turn_halted", {...})`.
- If `sessionStore` + resolved thread-id exist: persists an entry with `kind: "halt"`, payload `{agent_id, agent_role, reason, detail, turn_index: turn_count}`. Best-effort (try/catch).
- Returns `{aborted: true}` (idempotent — already set by the caller).
- Routes to END (by graph wiring).

## Graph changes (`src/graph.ts`)

1. Add new node `loop_halt` via `makeLoopHaltNode`.
2. Extend `routeAfterLLM` to check `halt_reason` first: `if (state.halt_reason) return "halted";`.
3. Add `halted: "loop_halt"` to the llm_call conditional-edges map.
4. Replace the unconditional `graph.addEdge("tool_executor", "llm_call")` with `graph.addConditionalEdges("tool_executor", routeAfterToolExecutor, {halted: "loop_halt", continue: "llm_call"})` where `routeAfterToolExecutor = (s) => s.halt_reason ? "halted" : "continue"`.
5. Add `graph.addEdge("loop_halt", END)`.
6. Extend `GraphDeps` with `loopDetector?: LoopDetector`; forward to `makeLLMCallNode` and `makeToolExecutorNode` as their new `loopDetector?` dep. Forward `loop_halt` deps (`sessionStore`, `getThreadId`, `threadId`).

## Runtime changes (`src/runtime.ts`)

1. Constructor: generate `agent_id` via `deps.agentIdProvider?.() ?? crypto.randomUUID()`. Store as `this.agentId`. Add public readonly getters `agentId`, `agentRole`, `parentAgentId`.
2. New optional deps: `agentRole?: "root" | "subagent" | "coordinator"` (default "root"), `parentAgentId?: string | null` (default null), `agentIdProvider?: () => string`, `loopDetector?: LoopDetector`.
3. In `prompt()`: when building the graph input, inject `agent_role`, `agent_id`, `parent_agent_id` into state. Reset `loopDetector?.reset()` is handled by llm_call node (per above); runtime does NOT need to reset explicitly.
4. `setThreadId()` should ALSO reset the detector (turn-counting and divergence don't cross threads). Add `this.deps.loopDetector?.reset()`.

## Main.ts changes (`src/main.ts`)

1. Construct a `LoopDetector` at startup:
   ```ts
   const loopDetector = createLoopDetector({
     windowSize: settings.loop.dedup_window,
     repeatThreshold: 3,
     readOnlyTools: new Set(settings.loop.read_only_tools),
   });
   ```
2. Pass `loopDetector` into `compileCodingAgentGraph()` (via GraphDeps) AND into the AgentRuntime (so `setThreadId` can reset it).

## Settings schema (`src/types.ts`, `src/defaults.ts`)

Add to `Settings`:

```ts
loop: {
  max_turns_by_role: { root: number; subagent: number; coordinator: number };
  dedup_window: number;
  read_only_tools: string[];
};
```

Defaults:

```ts
loop: {
  max_turns_by_role: { root: 100, subagent: 40, coordinator: 20 },
  dedup_window: 6,
  read_only_tools: ["read_file", "grep", "glob", "find", "ls"],
};
```

Deep-merge semantics: `settings.loop.max_turns_by_role.root = 5` override leaves other defaults intact (consumes existing `deepMergeSettings` behavior from SettingsManager — no changes needed there).

## RPC event (`src/modes/rpc.ts`)

Add `RpcEvent` variant:

```ts
| { type: "turn_halted"; agent_id: string; agent_role: string; reason: "turn_cap" | "loop_detected"; detail: Record<string, unknown> }
```

Stream writer in `loop_halt` node emits this via `getStreamWriter()?.emit("turn_halted", payload)`. The existing `translateEvent` in `src/modes/print.ts` will forward it (if structured passthrough is the default — spec review will confirm; if not, add case).

Also: update `turn_end` event's allowed `stop_reason` union to include `"halted"`. `runtime.prompt()` should map `halt_reason` to `turn_end.stop_reason = "halted"`.

## SessionStore (`src/session-store.ts`)

Add `kind: "halt"` to the entry-kind union (type-level only — store schema is already string-kinded). Payload: `{agent_id, agent_role, reason, detail, turn_index}`.

No migration needed; append-only design tolerates new kinds.

## Tests

Test file: `test/integration/slice-01-turn-loop-discipline.test.ts`.

Test cases (listed in PRP Success Criteria):

1. **Loop detected, halts:** scripted driver emits identical `bash {cmd:"ls"}` tool call 10x → after window-size+threshold, `tool_executor` sets halt_reason, edge routes to loop_halt, RPC event `turn_halted{reason:"loop_detected"}` fires, session entry of kind `halt` persisted.
2. **Turn cap reached, halts:** scripted driver emits a new tool call every turn for 150 turns → llm_call sets `halt_reason="turn_cap"` when `turn_count` exceeds `max_turns_by_role.root` (100 default), RPC event fires, session entry persisted.
3. **Read-only tools exempt:** scripted driver emits `read_file` 10x → no halt; turn completes normally.
4. **N=2 concurrent runtimes:** build two AgentRuntimes with distinct `agentIdProvider` injections, run scripted turns concurrently, assert each runtime's halt events and session entries carry its own `agent_id` (no cross-contamination).
5. **halt_reason="turn_cap" produces turn_end.stop_reason="halted":** single-turn test; runtime emits `turn_halted` then `turn_end{stop_reason:"halted"}`.
6. **Settings override:** `.oni/settings.json` with `{loop: {max_turns_by_role: {root: 5}}}` → cap fires at 5 turns; `dedup_window` and `read_only_tools` retain defaults.

Unit tests for `src/loop-detector.ts`:

7. Stable hash across key order (observe `{a:1, b:2}` vs `{b:2, a:1}` → same hash).
8. Window rotation — after windowSize observations, oldest is evicted.
9. Threshold semantics — 2 identical in window: `repeated=false`; 3rd: `repeated=true`.
10. Read-only exemption — repeated call with read-only tool never sets `repeated=true`; also does not occupy window slots.
11. Reset clears all state.

Regression: existing 545+1-skipped suite stays green.

## Advisor decisions recorded

- **Approach selection (DESIGN_APPROVAL):** `tool_gate` node vs. inline check inside `tool_executor` → **chose inline** (less graph ceremony, same semantic outcome; tool_executor already reads head of pending_tools).
- **Turn-cap check location (DESIGN_APPROVAL):** pre-stream in llm_call vs. new `turn_gate` node → **chose pre-stream in llm_call** (single point of entry for the llm; saves a graph node; matches PRP intent).
- **Divergence observation — before or after tool execution (CLARIFICATION):** observe **before** — a repeated destructive tool call that already ran can't be un-rolled by a halt. Per PRP Beat-the-Bar table B-5 (auto-rollback) is S02 work, not S01, so S01's job is to not-execute.
- **`halt_detail` channel split from `halt_reason` (DESIGN_APPROVAL):** keep them as two channels rather than one tagged union. Simpler reducer semantics; halt_detail is optional and doesn't need a discriminator.
- **Turn_count reducer (DESIGN_APPROVAL):** `lastValue` — the llm_call node writes `turn_count: state.turn_count + 1` explicitly. Using a custom "increment" reducer would obscure where the write happens.

## Out-of-scope reminders (safeguards for the implementer)

- No permission consultation anywhere in this slice.
- No new RPC *commands* (only the one event). Do NOT add `get_turn_count` / `reset_loop_detector` diagnostics.
- No change to compaction thresholds or the overflow-retry logic.
- No new tools, no MCP changes.
- Do NOT spawn subagents — `parent_agent_id` is always null in this slice.
- `agent_id` generation uses `crypto.randomUUID()` by default; do NOT persist the ID separately (SessionStore thread id handles durable identity).

## Risks and mitigations

- **Risk:** reducer merge between two node outputs in the same superstep could clobber `turn_count` incrementally written by llm_call. **Mitigation:** in Pregel, same-node writes are visible on the next superstep; tool_executor reads the already-incremented count. The only subtle case is the *first* turn after `turn_count` is initialized to 0 — verified by test case 2.
- **Risk:** `halt_reason` persists across turns without being cleared, causing the next turn to route to loop_halt immediately. **Mitigation:** llm_call must return `halt_reason: null` on the successful-stream path at the same spot it already returns `{overflow_attempted: false}`. This is the only place to clear it; turns begin with a fresh state channel.
- **Risk:** concurrent runtimes share a `loopDetector` instance. **Mitigation:** `loopDetector` is per-runtime — main.ts creates one, passes it to one runtime; subsequent runtimes (tests) must create their own. PRP's N=2 test case exercises this.

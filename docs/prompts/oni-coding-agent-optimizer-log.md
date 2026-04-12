# `@oni.bot/coding-agent` Optimizer — Progress Log

## Status

- **Branch:** `opt/oni-coding-agent-hardening`
- **Base commit:** `4d82962 chore: implementation complete`
- **Total backlog items:** 14
- **Completed:** 4 (#1 skills · #1a settings-path · #2 entry-tree · #2a multi-turn Pregel restart)
- **Discovered during optimization:** 2 (#1a · #2a — both done)
- **Next item:** **#3 — RPC `set_model`/`set_thinking_level`/`set_auto_retry` actually affect execution. Currently these mutate RPC context but the graph is compiled once with hard-coded "mock"/"off" so nodes never see the change.**
- **Baseline:** 496/496 tests passing (+1 this session) · `tsc --noEmit` clean · 13 ESLint warnings · 0 errors

## Backlog Items (quick reference; full spec in optimizer prompt)

| # | Block | Title | Priority | Status |
|---|-------|-------|----------|--------|
| 1 | 0 Correctness | Per-session runtime context → graph state every turn (**skills**) | **Critical** | DONE (session 1) |
| 1a | 0 Correctness | `buildSystemPrompt` consumes `Settings` fields (settings-path wiring) | High | DONE (session 2) |
| 2 | 0 Correctness | Session entry tree populated with correct parent chain | **Critical** | DONE (session 3, single-turn + tool) |
| 2a | 0 Correctness | Multi-turn `session.prompt()` doesn't restart the graph (Pregel END reached, stays there) | **Critical** | DONE (session 4) |
| 3 | 0 Correctness | RPC `set_model`/`set_thinking_level`/`set_auto_retry` affect execution | **Critical** | Pending |
| 4 | 0 Correctness | AbortSignal threaded; `withRetry()` wired; `abort_bash` wired | **Critical** | Partially blocked by #3 |
| 5 | 0 Correctness | CLI provider/auth flow works without test-deps injection | **Critical** | Pending |
| 6 | 1 Wiring | Wire `watchThemes()` into TUI App | Medium | Pending |
| 7 | 1 Wiring | Wire `maybeCheckVersion()` into `cli.ts` | Medium | Pending |
| 8 | 1 Wiring | Wire `makeTimer()` / `ONI_TIMING` | Medium | Pending |
| 9 | 2 Perf | Cache system-prompt inputs with watcher invalidation | Medium | Best after #1 |
| 10 | 3 API triage | Remove/hide unfinished public surfaces | Medium | After #1–#5 |
| 11 | 4 Cleanup | Resolve 5 ESLint unused-var warnings | Low | Pending |
| 12 | 4 Docs | ADRs for 5 `[!]` intentional divergences | Low | Pending |

## Completed Items

| # | Item | Date | Session | Commit | Notes |
|---|------|------|---------|--------|-------|
| 1 | Wire skills into live turn via SDK + AgentRuntime + main.ts | 2026-04-12 | 1 | 1b6a18a | Scoped to skills-path only; settings-path split out as #1a |
| 1a | `buildSystemPrompt` consumes `settings.system_prompt.override`/`.append` with proper flag > settings > file precedence | 2026-04-12 | 2 | 1c92487 | Settings type + defaults extended; 3 unit precedence tests + 3 live-path integration tests added |
| 2 | Session entry tree: llm-call/tool-executor append message entries; compaction fixed parent_id=null→getLeaf | 2026-04-12 | 3 | 4de82e4 | Single-turn + tool-call chain covered. Multi-turn via prompt() deferred to #2a (Pregel restart research needed) |
| 2a | Multi-turn Pregel restart: reset checkpoint.nextNodes between turns so `compiled.stream()` re-enters from START | 2026-04-12 | 4 | _pending_ | New `src/thread-ops.ts` with `restartThreadForNextTurn()` helper. Wired into `AgentRuntime.prompt()` and SDK `promptStream()`. 2-turn integration test now asserts `user → assistant → user → assistant` chain. |

## Discovered Items (appended during Mode B)

| # | Item | Discovered While | Priority | Added As |
|---|------|------------------|----------|----------|
| 1a | `buildSystemPrompt` accepts `settings: Settings` but never reads any field. Settings-to-prompt wiring requires making the builder consume settings (e.g., settings.systemPrompt.append) before we can assert the live path. | Session 1, while writing the settings-propagation integration test — the test was tautological because the consumer is empty. | High | Backlog Block 0 as #1a (blocks completing original Item #1 acceptance criterion). |
| 2a | `session.prompt()` called twice yields empty events on the second call (only agent_start/turn_start/turn_end/agent_end — no message_start or text_delta). Pregel checkpointer treats graph as having reached END and doesn't re-enter from START when a new input arrives. | Session 3, while writing the originally-planned 2-turn integration test. Debug dump showed events2 had no message_start; the single-turn fallback passes. | **Critical** | Backlog Block 0 as #2a. Likely needs a research subagent to confirm the @oni.bot/core Pregel multi-invocation pattern (reset state? recompile? explicit restart API?). |

## Session History

### Session 4 — 2026-04-12
- **Commit:** _pending (this session)_ opt(4): restart Pregel execution pointer between turns
- **Backlog item:** #2a — Multi-turn Pregel restart — **COMPLETED**
- **Mode B discoveries:** 0 new backlog items.
- **Discovery fixes:** 0 inline.
- **New backlog items:** 0.
- **Test results:** 496/496 pass (+1 multi-turn integration) · typecheck clean · build clean · lint 13 warnings (baseline unchanged).
- **Observations:**
  - Root cause: after a turn ends, the Pregel checkpointer saves `nextNodes: ["__end__"]`. On the next `compiled.stream()` call with the same thread, `streamSupersteps()` loads the checkpoint verbatim — state is applied with the new input via the messagesChannel reducer, but `pendingNodes = cp.nextNodes = ["__end__"]` means the superstep loop exits immediately without running any node.
  - Fix: a new helper `restartThreadForNextTurn(checkpointer, threadId)` in `src/thread-ops.ts`. If the current checkpoint's `nextNodes` is empty or consists solely of `__end__`/`END`, it writes a new checkpoint with `nextNodes: ["system_prompt_builder"]` (the graph's entry-successor). State is preserved verbatim — message history keeps accumulating turn-over-turn.
  - Called before each `compiled.stream()` in both `AgentRuntime.prompt()` (CLI path) and SDK `promptStream()` (programmatic path). First call is a no-op (no prior checkpoint); subsequent calls reset the pointer.
  - Also handles mid-execution pauses correctly — if the graph is parked on an HITL interrupt (nextNodes contains a non-terminal node), the helper is a no-op so resume semantics still work.
  - Entry node is a hardcoded constant (`GRAPH_ENTRY_NODE = "system_prompt_builder"`) in `thread-ops.ts`. This matches `buildCodingAgentGraph()`'s `START → system_prompt_builder` edge. Kept as a single const so there's one source of truth.
  - Discovery via reading `node_modules/@oni.bot/core/dist/pregel/streaming.js:39-59` (GUIDE doesn't document multi-turn for StateGraph — only for HITL resume with empty input). Advisor-log Decision 32 captures the rationale.
- **Next session starts at:** Item #3 — RPC `set_model` / `set_thinking_level` / `set_auto_retry` commands mutate RPC context but don't affect execution because graph nodes read compile-time deps. Two fix options: move to execution state (add channels + nodes read from state) or recompile on change. PRP doc favors state-based (option a).

### Session 3 — 2026-04-12
- **Commit:** 4de82e4 opt(3): session entry tree persists user/assistant/tool entries with correct parent chain
- **Backlog item:** #2 — Session entry tree populated with correct parent chain — **COMPLETED (single-turn + tool-path scope)**
- **Mode B discoveries:** 1 — `session.prompt()` multi-turn silently broken. Second call yields empty events (Pregel END reached and doesn't restart). Appended as #2a, Block 0, **Critical**. Blocks completing the originally-planned Item #2 multi-turn assertion.
- **Discovery fixes:** 0 inline (multi-turn bug is too big for an inline fix; becomes the next session's Mode A item).
- **New backlog items:** 1 (#2a).
- **Test results:** 495/495 pass (+2 new integration tests) · typecheck clean · build clean · lint 13 warnings (baseline unchanged).
- **Observations:**
  - Extended `LLMCallDeps` and `ToolExecutorDeps` with optional `sessionStore` + `threadId`. Each node appends a `message` entry (role=assistant or role=tool) with `parent_id = sessionStore.getLeaf(threadId)`.
  - Fixed `compaction.ts:92` `parent_id: null` bug → `parent_id: sessionStore.getLeaf(threadId)`. A compaction is now a child of the current leaf, not a root.
  - `AgentRuntime` accepts `sessionStore` dep and appends a `message` (role=user) entry before `compiled.stream()`. Same for `sdk.ts promptStream()` via a new `store`/`userText` field on `sessionContext`.
  - `graph.ts` now forwards `sessionStore` + `threadId` into llm_call + tool_executor node factories.
  - `sdk.ts createAgentSession` reordered: session meta is created before graph compile, so `threadId: sessionId` can be passed into `compileCodingAgentGraph({ ..., sessionStore: store, threadId: sessionId })`.
  - `main.ts runPrintTurn` and `runRpcTurn` both pass `sessionStore: store` into `AgentRuntime` deps alongside settings/skills.
  - Integration test: 1 basic single-turn assertion (user → assistant with parent chain), 1 tool-call chain assertion (user → assistant(tool_call) → tool → assistant). Both exercise the live SDK path with a ScriptedDriver.
  - Wrote the 2-turn test first (TDD). It failed — second prompt yielded empty events. Debug dump confirmed `compiled.stream()` returns no message events on second call. Narrowed the test to single-turn + tool; appended the bug as #2a.
- **Next session starts at:** Item #2a — research Pregel multi-invocation pattern. Likely need to dispatch a research subagent per `clean-room/RESEARCH_PROTOCOL.md` to confirm the correct way to re-enter the graph on each `prompt()`. Once confirmed, restore the 2-turn test and assert full user→assistant→user→assistant chain.

### Session 2 — 2026-04-12
- **Commit:** 1c92487 opt(2): consume settings.system_prompt in buildSystemPrompt
- **Backlog item:** #1a — Make `buildSystemPrompt` consume `Settings` fields — **COMPLETED**
- **Mode B discoveries:** 0 new backlog items.
- **Discovery fixes:** 1 inline — added 3 unit tests in `test/system-prompt.test.ts` covering precedence (flag beats settings.override; settings.override beats defaults; settings.append lands after file-based APPEND_SYSTEM). These belonged with the new field and would have been a nearby gap otherwise.
- **New backlog items:** 0.
- **Test results:** 493/493 pass (+3 integration + 3 unit precedence) · typecheck clean · build clean · lint 13 warnings (baseline unchanged).
- **Observations:**
  - Added `system_prompt?: { override?: string; append?: string }` to the `Settings` type. This is a *new* Settings field — pi-mono's precedent per IMPROVEMENTS.md A13 exposed these via CLI flags only; moving the equivalent to Settings is an intentional PRP extension since Settings is the right home for per-project overrides (settings.json).
  - Placed `settings.system_prompt.override` in step 1–4 precedence: `flags.systemPrompt > settings.override > configRoot/SYSTEM.md > .oni/SYSTEM.md > DEFAULT`.
  - Placed `settings.system_prompt.append` as step 6.5: after file-based APPEND_SYSTEM (closer-scope wins), before `--append-system-prompt` CLI flag (flag always trumps settings). Documented in the `buildSystemPrompt()` comment.
  - Added integration asserts: disk-loaded skills path (session 1) + direct-supply skills + settings.override + settings.append + combined override+append. All via the live SDK path with a CapturingDriver.
  - Default value for `system_prompt` is `undefined` — deep-merge keeps user partials working with any sub-field.
- **Next session starts at:** Item #2 — Session entry tree populated by real turns with correct parent chain. The pre-fix compaction writes `parent_id: null` at `src/nodes/compaction.ts:92`, breaking tree continuity. `llm-call.ts` and `tool-executor.ts` don't persist user/assistant/tool entries at all. Approach: thread `SessionStore` + current session ID through `GraphDeps` into those nodes; append entries inside the node with `parent_id` = prior leaf; fix compaction to inherit the current leaf. Add integration test asserting `SessionStore.entries(sessionId)` returns a connected tree after ≥3 live turns.

### Session 1 — 2026-04-12
- **Commit:** 1b6a18a opt(1): wire skills into live-turn graph state
- **Backlog item:** #1 — Per-session runtime context → graph state every turn — **COMPLETED (skills-only scope)**
- **Mode B discoveries:** 1 — `buildSystemPrompt` receives `settings` but never reads any field; settings-to-prompt wiring is blocked until the builder consumes settings. Added as #1a to Backlog (Block 0).
- **Discovery fixes:** 0 inline (the discovered gap is too big for an inline fix; it becomes the next session's Mode A item).
- **New backlog items:** 1 added (#1a).
- **Test results:** 487/487 pass (+2 new integration tests) · typecheck clean · build clean · lint 13 warnings (baseline unchanged)
- **Observations:**
  - Added `packages/coding-agent/test/integration/` directory with `session-context.test.ts` containing 2 asserts: skills loaded from `.oni/skills/` on disk reach the driver's system prompt; skills supplied directly via `createAgentSession({ skills: [...] })` reach the driver's system prompt.
  - Modified `src/runtime.ts` `AgentRuntime` to accept optional `settings` + `skills` deps and inject them into the per-turn graph input alongside `messages`.
  - Modified `src/sdk.ts` `createAgentSession` to stop discarding `settings`, to auto-load skills via `loadSkills(defaultSkillDirs(cwd))` when caller omits the option (pass `[]` to opt out), and to thread both into `promptStream()`.
  - Modified `src/main.ts` `runPrintTurn` and `runRpcTurn` to load settings + skills via a shared `loadSessionContext(cwd, io)` helper and pass them to `AgentRuntime` deps.
  - Skill warnings surface via `io.stderr.write` in CLI; silently swallowed in SDK (callers own their logging).
  - Initially wrote a second integration test asserting settings propagation via `settings.systemPrompt.append`. That field doesn't exist on the `Settings` type, and `buildSystemPrompt` doesn't consume any Settings field regardless — replaced with a skills-object direct-supply test and deferred the real settings-path assertion to #1a.
- **Next session starts at:** Item #1a — make `buildSystemPrompt` consume `Settings` fields (pick real field(s) like `systemPrompt.append` or `appendSystemPromptPath`; add them to the Settings type in `defaults.ts`; consume in `buildSystemPrompt`; add a live-path integration test that asserts a caller-provided setting appears in the captured driver request).

---

### Session Entry Template (copy/paste at start of each session)

```
### Session N — YYYY-MM-DD
- **Commit:** `<short sha>` opt(N): <message>
- **Backlog item:** #X — <title> — COMPLETED | IN PROGRESS | SKIPPED (<reason>)
- **Mode B discoveries:** <count> (<brief descriptions>)
- **Discovery fixes:** <count> fixed inline
- **New backlog items:** <count> added (#Y, #Z)
- **Test results:** N/N pass · typecheck clean · lint M warnings
- **Observations:** <anything notable for future sessions>
- **Next session starts at:** Item #X+1 | Continue #X | Mode B only
```

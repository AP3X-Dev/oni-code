# `@oni.bot/coding-agent` — Continuous Optimizer

A hardening/correctness optimizer for `packages/coding-agent/` after the v0.1.0 implementation loop reached terminal state (485/485 tests, 301 `[x]` COVERAGE rows, all plan groups `[x]`). A deeper architectural audit surfaced **correctness bugs** beneath the test-green surface — live turns don't consume user settings/skills, session trees aren't populated, RPC model/thinking controls don't affect execution, aborts/retries/bash cancellation are scaffolding. These outrank polish and must land first.

**Branch:** `opt/oni-coding-agent-hardening`
**Base commit:** `4d82962 chore: implementation complete`
**Repo:** `C:\Users\Guerr\Desktop\oni-code`

---

## Intent Summary

The repo implements `@oni.bot/coding-agent` per `clean-room/PRP.md` — a TypeScript clean-room reimplementation of pi-mono's coding agent, built on `@oni.bot/core` StateGraph. Binary: `oni`. Node ≥20, ESM, strict TS. `IMPROVEMENTS.md` is the Phase-2 triage; `COVERAGE.md` is the ~312-row acceptance checklist; `IMPLEMENTATION_PLAN.md` is the 26-group plan (all `[x]`).

**v0.1.0 is feature-complete on paper, but architecturally under-wired.** The graph, nodes, drivers, stores, and extension APIs all exist and pass their unit tests — but several end-to-end paths go through mock or scaffolded seams. This optimizer runs a v0.1.1 pass that:

- **Fixes correctness gaps** — state that should carry user settings/skills carries defaults; RPC control commands mutate context that nodes don't read; session entry tree is only written by compaction (with broken parent chain).
- **Wires library-only modules** to runtime (retry, theme live-reload, extension lifecycle, version-check, timing).
- **Removes or hides unfinished API surfaces** rather than leaving parallel "real"/"test-only" paths.
- **Cleans up small warnings** and adds ADRs for intentional divergences.
- **Does NOT** add new features, new tools, or new provider SDKs. Anything new goes in a separate v1.1 plan, not this loop.

## Hard Rules (violating these is a bug)

1. **No reads under `C:\Users\Guerr\Downloads\pi-mono-main\`** — ever. If a pi behavior question comes up, dispatch a subagent per `clean-room/RESEARCH_PROTOCOL.md`.
2. **D-constraint suite** still binds: no `Annotation.Root` (D2), no `appendReducer` import (D3), no JSONL session files (D4), no `migrations.ts` (D5), no `photon-node`/`koffi` (D6/D7), ANSI sanitization on LLM output (D8), all `process.env` reads through `src/config.ts` (D9), no pi author-invented identifiers (D10). `test/hardening.test.ts` must stay green.
3. **Acceptance test must pass before `[x]`** on any new COVERAGE row. No checkboxes without evidence.
4. **`@oni.bot/core` imports**: only the 16 subpaths listed in `HOST_RUNTIME.md` §2.
5. **Green before commit.** `cd packages/coding-agent && npm run typecheck && npm run build && npm test` — all three pass. Also `npm run lint` (≤ baseline 13 warnings, 0 errors; decreasing is good).
6. **One commit per session.** Bundle Mode A + Mode B fixes. Never commit a red state. Never `--no-verify`, `--force`, or `reset --hard`.
7. **Correctness before polish.** Block 0 items land before Block 1. Don't wire a library if the state it depends on is wrong.

---

## Already Done — Do Not Re-Audit

- **All 26 plan groups** `G0–G25` plus follow-ups `G10a/G12a/G13a/G15a/G22a/G25a` are `[x]`.
- **301 of 312 COVERAGE rows** `[x]` with test evidence. 5 `[!]` intentional divergences; 6 `[-]` PRP-declared out-of-scope.
- **Hardening guards**: `test/hardening.test.ts` asserts every D-constraint. `test/env-centralization.test.ts` confirms only `src/config.ts` reads `process.env.*`.
- **Output guard wiring**: verified live in both `src/main.ts:112` (print JSON) and `src/modes/rpc.ts:282` (RPC).
- **getConfig() coverage**: only `src/config.ts` reads `process.env.*` directly.
- **Type safety**: zero `any`, zero `@ts-ignore`/`@ts-expect-error`, zero non-null assertions on critical paths.
- **Error handling**: try/catch patterns consistent, no empty catches, no swallowed rejections in critical paths.
- **Persistent-shell bash** (G10a), **fixture-replay LLM drivers** (G12a), **compaction overflow-retry** (G13a), **RPC graph-turn integration** (G15a — but see Item #3 below), **TUI markdown + tool-collapse** (G22a), **e2e main.ts turn wiring** (G25a — but see Item #5 below).

---

## Backlog — Ordered by Impact

### Block 0: Correctness bugs (MUST land before any polish)

These are not gaps — they are **live bugs** masked by tests that run against mocks or isolated seams.

#### Item 1: Per-session runtime context owns settings/skills/extensions/auth/model/thinking; inject into graph state on every turn
**Problem:** `src/nodes/system-prompt-builder.ts:36` reads `state.settings` and `state.skills`, but turn entry points at `src/runtime.ts:82` and `src/sdk.ts:153` inject only `messages`. State falls back to defaults in `src/state.ts:37`. `createAgentSession()` merges settings in `src/sdk.ts:130` then **discards them** — they never reach the graph. Consequence: a large portion of `src/settings.ts` and `src/skills.ts` is dead surface at runtime. Accuracy suffers — user AGENTS.md, skills, compaction settings, retry config, etc. never influence the actual turn.
**Files:** `src/runtime.ts`, `src/sdk.ts`, `src/main.ts`, `src/state.ts`, `src/graph.ts`, `test/sdk.test.ts`, `test/runtime.test.ts` (new integration assertions).
**Fix:**
- Define `SessionContext` (not to be confused with RPC `ctx`) — one object owning `settings`, `skills`, `extensions` (host handle), `auth`, `model`, `thinkingLevel`, `cwd`, `configRoot`. Built once per session from CLI/SDK inputs.
- `AgentRuntime.prompt()` and `createAgentSession.prompt()` inject ALL of `SessionContext` into the per-turn graph input, not just `messages`.
- `state.ts` state channels must be populated from this context every turn (not fall back to defaults).
- Delete the discard in `sdk.ts:130` — the merge result must flow into session context.
**Test:** New integration test: provide non-default `settings.autoCompaction.reserveTokens` + a skill, run a turn via `createAgentSession()`, assert `state.settings.autoCompaction.reserveTokens` is read by the compaction node (not the default) and the skill appears in the assembled system prompt.
**Acceptance:** system prompt builder reads user-provided settings in ≥1 live-path test; skills loaded from disk appear in the prompt in ≥1 live-path test; `createAgentSession()` does not discard merged settings.

#### Item 2a: Multi-turn via `session.prompt()` doesn't re-enter the graph (discovered session 3)
**Problem:** A second `session.prompt()` on the same SDK session yields only `turn_start`/`turn_end` — no `message_start` or `text_delta`. The Pregel checkpointer treats the graph as having reached `END` after the first turn and does not restart from `START` when a new input arrives. Every single-turn integration test passes; multi-turn never worked.
**Files:** `src/sdk.ts` (`createAgentSession.prompt`), `src/runtime.ts` (`AgentRuntime.prompt`), `src/graph.ts`, possibly @oni.bot/core invocation semantics.
**Fix (candidate):** Either recompile per turn, or explicitly reset the graph's "done" state, or use a specific restart API in @oni.bot/core. Needs a research subagent to confirm the correct Pregel multi-invocation pattern before committing.
**Test:** Restore the originally-planned 2-turn test in `test/integration/session-tree.test.ts` once fixed — asserts `user → assistant → user → assistant` chain with proper parents.
**Priority:** Critical. Silent correctness bug — multi-turn conversations never worked.

#### Item 2: Session entry tree populated by real turns with correct parent chain
**Problem:** Only `session-store.ts:194` provides the append primitive. Live turns mutate in-memory graph state in `src/nodes/llm-call.ts:75` and `src/nodes/tool-executor.ts:46` without persisting user/assistant/tool entries. The **one** live append is compaction in `src/nodes/compaction.ts:92`, which writes `parent_id: null` — breaking tree continuity. Any consumer of `SessionStore.entries()` — `src/sdk.ts:177`, RPC tree command, `oni sessions` subcommand — will return misleading data after normal usage.
**Files:** `src/nodes/llm-call.ts`, `src/nodes/tool-executor.ts`, `src/nodes/compaction.ts`, `src/session-store.ts`, `src/graph.ts`, `src/runtime.ts`, `test/session-persistence.test.ts` (new).
**Fix:**
- Thread `SessionStore` + current session ID through `GraphDeps` into the nodes that write state transitions.
- `llm-call.ts`: after assistant message is finalized, call `sessionStore.appendEntry({ type: "user" | "assistant", parentId: previousLeafId, ... })` and update the session `leaf_entry_id`.
- `tool-executor.ts`: after each tool result, append a `tool` entry with `parentId` = the assistant that requested it.
- `compaction.ts:92`: use the **current leaf** as `parentId`, not `null`. A compaction entry is a child of the last pre-compaction entry.
- Make the append awaited inside the node so checkpointer + entry store stay in lockstep. Wrap in try/catch — a storage failure should not crash the turn; log via `logging.ts` instead.
**Test:** Integration test: run a multi-turn conversation with tool calls + one compaction; read back via `SessionStore.entries(sessionId)`; assert chain `user → assistant → tool → assistant → compaction → user → ...` with correct `parent_id` on every row (no `NULL` except root). Add `oni sessions tree` CLI test that renders the same chain.
**Acceptance:** every live turn persists at least one entry; compaction writes a non-null `parent_id`; `SessionStore.entries()` returns a connected tree after ≥3 turns.

#### Item 3: RPC `set_model` / `set_thinking_level` / `set_auto_retry` actually affect execution
**Problem:** `src/main.ts:156` compiles the graph **once** with `modelName: "mock"` and `thinkingLevel: "off"`. `src/modes/rpc.ts:127` handlers for `set_model` / `set_thinking_level` mutate `ctx` — but nodes read compile-time deps from `src/graph.ts:39` and `src/nodes/llm-call.ts:30`. **The mutation is a no-op on execution.** This is a correctness bug, not a missing enhancement: the CLI advertises these controls and they silently do nothing.
**Files:** `src/main.ts`, `src/graph.ts`, `src/modes/rpc.ts`, `src/runtime.ts`, `src/nodes/llm-call.ts`, `src/state.ts`, `test/modes/rpc.test.ts`.
**Fix:** Two viable approaches — pick one, document the choice in the advisor log:
- **(a) Move to execution state.** Add `model`, `thinkingLevel`, `autoRetry` channels to `state.ts`. Nodes read from state, not deps. `set_*` handlers update state via the runtime; next turn picks up the new values. Preferred — cleaner.
- **(b) Recompile on change.** Runtime owns the compiled graph; `set_*` tears down + rebuilds with new deps. Simpler if state wiring proves painful, but has restart semantics that may surprise users mid-turn.
**Test:** `test/modes/rpc.test.ts` — `set_model` followed by `prompt` — assert the active driver / compiled model name reflects the new value. Same for `set_thinking_level` (verify the request passed to the driver carries the new thinking level).
**Acceptance:** switching model/thinking mid-session actually routes subsequent turns to the new model/thinking level.

#### Item 4: Thread `AbortSignal` through LLM + tool execution; wire `withRetry()`; wire `abort_bash`
**Problem:** Drivers support `signal` in `src/llm-driver.ts:4` and concrete drivers pass it through — but `src/nodes/llm-call.ts:30` never **supplies** one. `AgentRuntime.abort()` in `src/runtime.ts:111` only stops local event handling; the upstream model request and any in-flight tool work keep running. `withRetry()` in `src/retry.ts:47` is defined but never wraps a live driver. `abort_bash` is exposed in `src/modes/rpc.ts:203` but has no matching runtime hook in `src/runtime.ts:126` — the command returns OK but no bash is actually cancelled.
**Files:** `src/runtime.ts`, `src/nodes/llm-call.ts`, `src/nodes/tool-executor.ts`, `src/modes/rpc.ts`, `src/retry.ts`, `src/tools/bash.ts`, `test/runtime.test.ts`, `test/modes/rpc.test.ts`.
**Fix:**
- `AgentRuntime` owns a per-turn `AbortController`; signal threaded into `GraphDeps` or directly into node deps.
- `llm-call.ts`: pass `signal` into `driver.stream({ signal, ... })`. On abort, surface a typed abort error that `runtime` treats as end-of-turn (emit `turn_end { abort: true }` event).
- `tool-executor.ts`: pass the same signal into tool implementations that accept one (bash already does via `AbortController`; other tools should at least be interruptable between calls).
- `runtime.abort()` → calls `controller.abort()`.
- `runtime.abortBash()` → new method; looks up the live `BashController` for the session and calls its abort.
- RPC `abort_bash` handler → `runtime.abortBash()`.
- After Item 3 ships, wire `withRetry(driver, { enabled: settings.autoRetry.enabled, onEvent })` at the point the driver is selected; plumb `onEvent` into the RPC event bus so `auto_retry_start`/`auto_retry_end` fire.
**Test:** `test/runtime.test.ts` — start a long-running MockDriver turn, call `runtime.abort()`, assert the driver's `signal.aborted === true` and the runtime emits a clean `turn_end`. `test/modes/rpc.test.ts` — start bash `sleep 10`, fire `abort_bash`, assert process dies within 1s and `tool_result` reports `cancelled: true`. Retry-wired test: driver throws 429 once → second call succeeds → `auto_retry_start`/`auto_retry_end` appear on RPC stream.
**Acceptance:** abort actually stops the turn; `abort_bash` kills a running shell process; retries fire with observable events.

#### Item 5: CLI provider/auth flow implemented end-to-end (no test-only driver injection path)
**Problem:** `--provider`, `--model`, `--api-key` are parsed in `src/cli-args.ts:143`. `src/drivers/index.ts:20` has a real driver factory. `src/auth-storage.ts:52` has real auth storage. But `src/main.ts:83` never resolves a driver — it fails unless one is injected through `RunDeps`. Test-only path is live; user-facing path is dead. Parallel code paths increase maintenance cost and mean a real `oni -p "hello"` without `--api-key` or env vars has undefined behavior.
**Files:** `src/main.ts`, `src/drivers/index.ts`, `src/auth-storage.ts`, `src/providers.ts`, `test/main-run.test.ts`.
**Fix:**
- In `main.ts`, if `deps.driver` is undefined, resolve one: read settings + CLI flags + auth-storage → call `pickDriver({ provider, model, apiKey })` from `drivers/index.ts`.
- On resolution failure (no key available), print a clear one-line error to stderr ("No API key configured for <provider>. Run `oni login` or set ANTHROPIC_API_KEY.") and exit with code 2.
- Keep the test-deps injection path but document it as `// test-only override` near the `deps.driver ??` line.
- Ensure `oni login <provider>` subcommand works end-to-end with auth-storage — already exists, just verify.
**Test:** `test/main-run.test.ts` — set `ANTHROPIC_API_KEY=fake` → driver resolution returns an Anthropic driver (replay fixture) and completes a turn. Unset env → stderr matches the "No API key configured" string and exit code = 2. Do NOT require real API keys in CI — use fixture replay or mock the fetch layer.
**Acceptance:** `oni -p "hello"` with a valid key completes; without any key prints a clear error and exits 2; no test-deps needed.

### Block 1: Wire library-only modules (medium impact — most depend on Block 0)

These modules are implemented + tested but currently have zero call sites in the runtime code path. Several now fold into Block 0 items; the remainder stand alone.

#### Item 6: Wire `watchThemes()` into TUI App
**Problem:** `src/themes/load.ts:132` exports `watchThemes()`. Zero call sites. Users editing `~/.oni/agent/themes/my.json` don't see live updates.
**Files:** `src/modes/interactive/App.tsx`, `src/themes/load.ts`, `test/themes.test.ts`.
**Fix:** In `App.tsx`, mount `useEffect` on startup calling `watchThemes({ onChange: (theme) => setTheme(theme) })` returning its `stop()` as cleanup. Gate behind `settings.themes.watch !== false` (default on).
**Test:** Extend existing theme watcher test to drive a fake fs event and assert state update. If Ink render-side assertion proves flaky (see Decision 28), assert the setter path directly.

#### Item 7: Wire `maybeCheckVersion()` into `cli.ts`
**Problem:** `src/version-check.ts:34` has full `ONI_OFFLINE` / `ONI_SKIP_VERSION_CHECK` gating. Zero call sites. Users never see "a newer version is available" notice.
**Files:** `src/cli.ts`, `test/version-check.test.ts` (exists).
**Fix:** In `cli.ts` after argv parse + before `run()`, `await maybeCheckVersion({ config: getConfig() })`. Swallow offline/timeout silently. Must be non-blocking — ≤ 500ms added to startup.
**Test:** Smoke test that `ONI_OFFLINE=1` short-circuits; existing unit test covers the function.

#### Item 8: Wire `makeTimer()` / `ONI_TIMING` instrumentation
**Problem:** `src/timing.ts:25` honors `getConfig().timing` (ONI_TIMING env). Zero call sites. `ONI_TIMING=1` is documented but does nothing.
**Files:** `src/runtime.ts`, `src/graph.ts`, `src/nodes/llm-call.ts`, `src/nodes/tool-executor.ts`.
**Fix:** One timer per turn at `AgentRuntime.prompt()` start. Thread through deps. Nodes call `timer.mark("llm_call_start"|"llm_call_end"|"tool:<name>_start"|"tool:<name>_end")`. On turn end, if enabled, emit stderr summary. Do NOT add new RPC events this pass — stderr only.
**Test:** `test/timing.test.ts` — with `ONI_TIMING=1`, stderr receives a timing block after a mock turn.

### Block 2: Performance — cache hot-path filesystem reads

#### Item 9: Cache system-prompt inputs with watcher-based invalidation
**Problem:** Every turn rebuilds tool schemas and walks from `cwd` to filesystem root reading AGENTS.md / CLAUDE.md / APPEND_SYSTEM.md (`src/nodes/system-prompt-builder.ts:21`, `src/system-prompt.ts:36`, `src/system-prompt.ts:116`). Negligible on toy repos; noticeable latency on deep trees and long sessions.
**Files:** `src/system-prompt.ts`, `src/nodes/system-prompt-builder.ts`, `test/system-prompt-cache.test.ts` (new).
**Fix:**
- Cache the discovered file list + contents per `cwd`. Key: resolved absolute path of each input file.
- Use `chokidar` (already a dep) to watch the discovered files + their parent dirs for adds/removes; invalidate the cache on event. Debounce 200ms — same as extension loader.
- Cache tool-schema JSON generation similarly — it's input-stable unless tools register/unregister.
- Skip cache entirely if session is ephemeral (CLI `-p` one-shot mode) — not worth the overhead for a single turn.
**Test:** Run two back-to-back turns; second turn's prompt-builder reads ≤ 1 file from disk (the rest come from cache). Add a file, then a third turn reads it.

### Block 3: Remove/hide unfinished API surfaces

#### Item 10: Audit and triage scaffolded public APIs
**Problem:** Several declared public APIs are not actually wired (see findings above). Leaving them advertised creates user confusion and maintenance load.
**Fix:** For each scaffolded surface, choose one of: (a) wire it under Block 0/1, (b) mark deprecated/TODO with a runtime stderr warning on use, (c) remove from public exports and the PRP/README.
- CLI `--api-key` after Item 5: either fully works or rejected with clear error.
- SDK `images` and `streaming_behavior` fields in `createAgentSession()` options: verify consumers. If unused, drop from the public type.
- Slash commands: grep the registry vs actual handler coverage; any name declared but not implemented gets a "not implemented in v0.1.1" runtime message.
- Extension hook points: after Item 5's follow-up work, document which hooks actually fire in v0.1.1 (should be: session_start, turn_start, turn_end, tool_execution_start, tool_execution_end, session_compact, session_shutdown) and which are declared-but-deferred (UI bridge, keybindings, flag registration).
**Test:** Grep test that asserts every name in `slash-commands/registry` has a handler. Type test that SDK options type matches documented README.

### Block 4: Cleanup & documentation

#### Item 11: Resolve 5 ESLint unused-var warnings
**Problem:** 5 unused internal symbols. Noise, not errors.
**Files/locations:**
- `src/cli-args.ts:66` — `MODES` array, delete if dead or rename `_MODES`.
- `src/model-resolver.ts:65` — `looksLikeAlias()` helper.
- `src/sdk.ts:7` — `MockDriver` import.
- `src/skills.ts:113` — unused `source` parameter.
- `src/slash-commands/index.ts:153` — unused `ctx` parameter.
**Fix:** Prefer deletion over underscore-renaming unless the symbol is a public export. Confirm no callers.
**Test:** `npm run lint` drops from 13 to ≤8 warnings.

#### Item 12: ADRs for 5 `[!]` intentional divergences
**Problem:** `COVERAGE.md` has 5 `[!]` rows pointing at decisions explained only in the advisor log. Future maintainers won't know why theme has 50 keys (not 46) without spelunking.
**Files:** `docs/adr/0001-theme-key-count.md`, `docs/adr/0002-keybinding-ids.md`, `docs/adr/0003-interactive-keyboard-sim-deferred.md`, `docs/adr/0004-image-support-refusal.md`, `docs/adr/README.md` (index).
**Fix:** Short ADRs (≤300 words each) with decision, alternatives, affected COVERAGE rows, reference to advisor-log decision numbers.
**Test:** No test. Link from COVERAGE.md `[!]` rows.

---

## Discovery Guidance — What to Look For (Mode B)

- **Graph-node hook points**: every node in `src/nodes/*.ts` is a candidate for extension lifecycle, timing marks, session-entry appends, abort-signal propagation. As Block 0 lands, sweep adjacent code.
- **Error handling near tool dispatch**: `src/tools/*.ts` return `CoreToolResult`. Verify `tool-executor.ts` propagates `error.code` into RPC `tool_result` events.
- **Session-entry type coverage**: `src/session-store.ts` supports compaction, model_change, label, branch_summary. After Item 2 lands, trace which are written live. Orphans → dead code. Missing writes → gaps.
- **ANSI sanitization surface**: `sanitizeShellOutput` is applied in bash tool. Any LLM-streamed text path that bypasses (e.g., compaction summaries, system-prompt assembly errors) is a D8 risk.
- **Settings field consumers**: grep every `settings.foo.bar` in source. Any field parsed but never read after Item 1 is a wiring gap.
- **SDK surface**: `src/sdk.ts` `createAgentSession()`. After Item 1, verify every option flows end-to-end.
- **Slash command coverage**: 17 names in v1 registry vs handlers in `src/slash-commands/index.ts`.
- **Performance**: suite runs ~13s. A new test over 2s gets flagged. Persistent-shell tests legitimately take ~10s.

**Quality checks every session:**
- `cd packages/coding-agent && npm run typecheck` — must exit 0
- `cd packages/coding-agent && npm run build` — must emit `dist/` cleanly
- `cd packages/coding-agent && npm test` — all green
- `cd packages/coding-agent && npm run lint` — 0 errors, ≤13 warnings (decreasing is good)

---

## Session Workflow

1. **Git setup.** `git checkout opt/oni-coding-agent-hardening`.
2. **Read log.** `docs/prompts/oni-coding-agent-optimizer-log.md`. Find "Next item" in status block. Skim last 2 entries.
3. **Set working state.** If a `## AMP Memory` section exists in CLAUDE.md, `amp_memory_insert(block: "working_state", scope: "project:<tag>", session_id: "<id>", text: "Session N: Item #X <title>")`. Otherwise skip.
4. **Mode A.** Execute the next backlog item. Read the files listed. Write the integration test **first** (TDD — especially important for Block 0 correctness items; the whole reason these bugs slipped is that unit tests mocked the exact seams that are broken). Implement. Verify full suite.
5. **Mode B.** ~30 min exploration. Run `npm test`, investigate any new warnings. Read adjacent code. Small fix (< 15 min, adjacent) → fix now, log as "Discovery fix". Larger find → append to Backlog with description / files / priority / "Discovered in session N".
6. **Verify.** Full suite green:
   ```bash
   cd packages/coding-agent && npm run typecheck && npm run build && npm test && npm run lint
   ```
   If red, fix or revert. **Never commit red.**
7. **Commit.** One per session. Conventional-commits. Scope: module area (`runtime`, `nodes`, `rpc`, `retry`, `themes`, `extensions`, etc.).
   ```
   opt(N): <item title> + M discovery fixes

   Backlog #X. <one-line rationale>.
   Discovery: <Mode B fixes inline, if any>.
   ```
8. **Update log.** Append session entry with commit SHA, item status, Mode B discoveries, new backlog items, test results, observations, next item.
9. **AMP store** (if configured): root-cause / convention / architectural insights — NOT a copy of the log entry.

---

## Stop Conditions

- Block 0 complete **and** Block 1/2/3 backlog empty **and** Mode B hasn't surfaced anything new for 2 consecutive sessions. At that point: run full suite, diff branch vs master, store final AMP summary if configured, invoke `/superpowers:finishing-a-development-branch` for merge options.
- User halts.
- A session ends red and can't be recovered — halt and ask the user.

**Never** start the next session automatically past stop conditions. This loop is self-paced; the user decides when it's done.

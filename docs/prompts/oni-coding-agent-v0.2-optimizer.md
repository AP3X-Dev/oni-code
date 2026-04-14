# `@oni.bot/coding-agent` v0.2 — Continuous Optimizer

A hardening/correctness optimizer for `packages/coding-agent/` after the parity-v0.2 campaign shipped (~20 slices: S01–S20 plus A/B/C/D/E umbrella slices, plus the runtime-internals refactor). The v0.1.1 optimizer in `oni-coding-agent-optimizer.md` reached terminal state on 2026-04-12 (17 sessions, 16 items, branch merged). This v0.2 pass targets the *new* surface area: subagents, MCP, HTTP server, swarm, coordinator, and the refactored runtime.

**Branch:** `opt/coding-agent-v0.2-hardening` (create with `git checkout -b opt/coding-agent-v0.2-hardening` off umbrella `feat/coding-agent-parity-v0.2`)
**Base commit:** `e1d33e6 refactor(subagent): T4d — extract resumeSubagent to subagent-ops.ts`
**Repo:** `C:\Users\Guerr\Desktop\oni-code`

---

## Intent Summary

The repo implements `@oni.bot/coding-agent` as a clean-room coding-agent CLI on `@oni.bot/core` StateGraph. Binary: `oni`. Node ≥20, ESM, strict TS. v0.1.x closed out the single-agent correctness surface; v0.2 delivered the swarm-native, policy-aware, MCP-first surface per `clean-room/parity/PARITY_GAPS.md`. The optimizer v0.1.1 pass hardened single-agent correctness. This v0.2 pass hardens the *expanded* surface.

**v0.2 is feature-complete per the parity roadmap (S01–S20, A–E).** The rough shape: 1346 tests pass, 0 typecheck errors, ~33k source LOC. But three axes of drift have accumulated:

1. **Introduced regressions** in recent refactors (e.g., the T1+T2 runtime-internals pass left a lint ERROR at runtime.ts:2503 — `const self = this` trips `@typescript-eslint/no-this-alias`). Lint CI is currently red.
2. **Long-task reliability** has not been exercised end-to-end since the swarm + multi-agent surface landed. The win-condition metric ("10-subagent, 20-minute swarm completes reliably") is unverified.
3. **Surface-level polish** lags: `modes/rpc.ts` at 1539 LOC is the next god-object candidate; settings docs drift; package-level CLAUDE.md absent; MCP stdio-client has one known init-timing flake.

**This v0.2 pass:**
- Fixes the lint-CI regression first (Block 0).
- Investigates and ratifies (or refutes) the Apr-2026 performance audit's unverified claims — BLOCKER items must be either proved real and fixed, or explicitly proved false and archived.
- Extracts `modes/rpc.ts` handlers by group (task handlers, resume, permission-eval) into siblings under `modes/rpc-handlers/`.
- Closes the settings-docs gap (82+ fields, zero reference).
- Fixes the known MCP stdio-client init-timing flake.
- **Does NOT** ship new features or new parity slices. Anything new is a separate v0.3 plan.

## Hard Rules (violating these is a bug)

1. **No reads under `C:\Users\Guerr\Downloads\pi-mono-main\`** — ever. Behavior questions dispatch a research subagent per `clean-room/RESEARCH_PROTOCOL.md`. `Downloads\oni-code` and `Desktop\claude-code-main` are fair game.
2. **Hardening guards stay green.** `test/hardening.test.ts` + `test/env-centralization.test.ts` + the D-constraint suite. No `any` regressions, no `@ts-expect-error`, no `as unknown as { deps: ... }` casts reintroduced (the whole T3a–c pass eliminated them).
3. **Green before commit.** `cd packages/coding-agent && npm run typecheck && npm run build && npm test && npm run lint` — all four pass. Lint is currently red; Item #1 fixes that and it must stay green thereafter.
4. **One commit per session.** Bundle Mode A + Mode B fixes. Never commit a red state. Never `--no-verify`, `--force`, or `reset --hard`. Never amend published commits.
5. **Live-path integration tests**, not mocked seams (AMP prior `sem-S_3Msgla7G`). Past bugs in v0.1.2–v0.1.5 hid behind mocked seams; live-path assertions caught them.
6. **Swarm-native invariants.** `agent_role` / `agent_id` / `parent_agent_id` carry through every state channel, every hook payload, every tool-call event, every SessionStore entry. Any refactor that elides these is a bug (AMP prior `sem-oVgeQ4k-GP`).
7. **Verify audit-agent claims before treating as backlog.** Audit agents misread complex code. The Apr-2026 performance audit flagged 10 findings; at least two were spurious (the promise-orphan at subagent-ops.ts:187 catches both paths; the "no ADRs" claim was wrong — they exist at repo-root `docs/adr/`). Every finding below with a `[verify]` tag requires a Mode A investigation before acceptance.
8. **Do not push without explicit authorization.** The umbrella branch has ~13 unpushed commits from the pre-optimizer refactor; they are not this pass's concern and must not be force-pushed or squashed.

---

## Already Done — Do Not Re-Audit

- **v0.1.1 hardening pass** complete (see `oni-coding-agent-optimizer-log.md`): 16 items across 17 sessions, branch `opt/oni-coding-agent-hardening` merged; settings→prompt wiring, session-entry tree, multi-turn Pregel restart, RPC model/thinking, abort_bash, withRetry, AbortSignal threading, CLI provider/auth resolver, theme watcher, version check, ONI_TIMING, system-prompt cache, SDK PromptOptions triage — all shipped.
- **Parity-v0.2 slices S01–S20 + A/B/C/D/E** merged into `feat/coding-agent-parity-v0.2`. Every slice landed with live-path integration tests on real graph + real SessionStore + scripted drivers.
- **Runtime-internals refactor** (13 commits ending `e1d33e6`): runtime.ts 3862 → 2569 LOC; `RuntimeInternals` / `RuntimeInternalsMut` typed view; all 25 `as unknown as { deps: ... }` casts eliminated; ops extracted to `subagent-ops.ts` (958 LOC), `rpc-wire.ts` (507 LOC), `setup/agent-stack.ts` (199 LOC); main.ts 1098 → 910 LOC.
- **5 ADRs** at `docs/adr/` (root of repo, not under packages/coding-agent). The docs audit erroneously reported them missing; do not re-create.
- **0 typecheck errors, 0 `any`, 0 `as unknown as`, 0 `@ts-expect-error`, 0 `// TODO`/`// FIXME`/`// XXX`/`// HACK` in src/.** Post-refactor invariant — verify still holds at session start, fix if regressed.
- **Test suite:** 1346 pass · 4 conditional skips (git-binary-gated, bash-PATH-gated, Windows-platform-gated) · 1 class of accepted S04 Windows-concurrency flakes (rule 8). Do not re-triage these.

---

## Backlog — Ordered by Impact

### Block 0: Verified regressions (land first — CI is red)

#### Item 1: Clear the `const self = this` lint error at runtime.ts:2503
**Problem:** The T1+T2 runtime-internals refactor introduced a `const self = this;` alias inside `_internals()` so the returned object's method fields (`buildHookPayload`, `computeCurrentLineageDepth`) could reference the runtime without losing `this`. ESLint's `@typescript-eslint/no-this-alias` rule blocks this pattern. Lint exits non-zero; CI gate is currently failing.
**Files:** `src/runtime.ts:2498–2517` (the `_internals()` method).
**Fix:** Replace `const self = this;` + `() => self._method()` with either:
- **(a)** bound methods: `buildHookPayload: this._buildHookPayload.bind(this)` — preserves identity across `_internals()` calls if cached, otherwise fine.
- **(b)** inline arrow: drop the `self` alias, write `buildHookPayload: (event) => this._buildHookPayload(event)` — arrows inherit `this` from the enclosing method, so the alias is unnecessary. Preferred; zero runtime shape change.
**Test:** `npm run lint` exits 0. Existing `_internals()` consumers (coordinator.ts, swarm.ts, rpc-wire.ts, subagent-ops.ts) continue to pass their integration tests unchanged. Add a tiny unit test in `test/runtime-internals.test.ts` (new) that asserts `internals.buildHookPayload("session_start").cwd` returns the runtime's cwd — guards the binding.
**Acceptance:** `npm run lint` returns exit 0 with ≤5 warnings (the existing ones in test files).

#### Item 2: Clean the 5 surviving lint warnings
**Problem:** 1 src warning + 4 test-file stale eslint-disable directives. Not errors, but accumulated drift after the v0.1.1 lint-cleanup pass.
**Files:**
- `src/mcp/stdio-client.ts:23` — unused import `McpServerInfo` (remove or prefix `_`).
- `test/integration/slice-12-extended.test.ts:82` — stale disable directive.
- `test/integration/slice-12b.test.ts:123` — stale disable directive.
- `test/subagent/worktree.test.ts:32` — stale disable directive.
- `test/tools/monitor-tool.test.ts:40` — stale disable directive.
**Fix:** Remove the dead import; delete the four stale `// eslint-disable-next-line ...` lines (or the whole-file disable blocks if that's what they are — read first, don't guess).
**Test:** `npm run lint` → 0 errors, 0 warnings. Full suite stays 1346 pass.

---

### Block 1: Verify then triage the Apr-2026 performance audit findings

Each item below is a **hypothesis from an audit agent** that `[verify]`-tagged findings need investigation before acceptance. Convert to a fixed item (and a real fix) or archive with a note. **Do not ship a fix for an unverified concern.**

#### Item 3: [verify] `getToolCallByUseId()` full-scan on wide threads
**Hypothesis:** `src/session-store.ts:513` iterates all entries for a thread to find a tool_use block; on 500+-message threads this is noticeable. Used by compaction restore path.
**Investigation:**
- Read `session-store.ts:235-249` (the `entries()` query) and `:513` (the scan).
- Grep all callers of `getToolCallByUseId`. Count per-turn invocations.
- Benchmark: create a 500-entry thread in a vitest harness, call `getToolCallByUseId` 10× in a row, measure ms.
**Fix (only if hypothesis holds):** Push the predicate into SQL (`WHERE thread_id=? AND kind='message' AND content LIKE ?`) or add an index on `(thread_id, kind)` + denormalize the tool_use_id into a column.
**Accept-as-done conditions:** either (a) measured <5ms per call at 500 entries → archive as non-issue with the measurement in log, (b) measured >50ms → fix and re-measure.

#### Item 4: [verify] Unbounded `_subagents` / `_resumableSubagents` growth
**Hypothesis:** These Maps on `AgentRuntime` have `dropSubagent` / `dropResumable` pruning only via terminal transition. If a subagent is backgrounded and then abandoned (never reaches terminal, never explicitly pruned), its handle stays forever.
**Investigation:**
- Read `subagent-ops.ts` spawn + resume + auto-background paths. Trace every state transition that could end without calling `dropSubagent`.
- Specifically check `spawnSubagent`'s auto_bg branch (subagent-ops.ts:~553–587): does `terminalPromise` always resolve? Does `markTerminalFn` always drop the handle?
- Read `runtime.ts:1950–1982` for the declarations; confirm there's no `clear()` call on runtime close.
**Fix (only if real leak):** (a) add a `dispose()` method on AgentRuntime that clears all internal Maps; (b) call it from the beforeExit handler at `runtime.ts:333`; (c) add a periodic sweep for orphaned resumable slots older than N minutes (optional).
**Accept-as-done conditions:** either a documented proof that every code path eventually prunes (archive), or a regression test that spawns a subagent, force-closes the runtime, and asserts the Map is empty.

#### Item 5: [verify] MCP bridge `view().close()` cleanup cascade
**Hypothesis:** `src/mcp/bridge.ts:689–692` clears the view's deferred-tool registrations but does not cascade to parent bridge cleanup. If a subagent crashes hard, the view may leak handler closures.
**Investigation:** Read `bridge.ts:314–316` (view factory) and `:538–698` (view close). Compare to `McpBridge.disconnect()`. Determine what the *correct* cleanup cascade is — given the parent bridge is shared across subagents, view.close() should NOT disconnect the parent; it should only release the child's scoped registrations.
**Fix (only if genuine leak):** Add a cleanup hook on subagent handle teardown that invokes `view.close()` before `dropSubagent`.
**Accept-as-done conditions:** Either archive with proof the current cleanup is correct, or ship a regression test that spawns two subagents sharing a parent bridge, crashes one, and asserts the parent's tool list is unchanged and the dead child's handlers are gone.

#### Item 6: [verify] Abort-listener Set leak on AgentRuntime
**Hypothesis:** `src/runtime.ts:1082–1088` grows `_abortListeners: Set<() => void>`; callers receive unsubscribe, but if the session ends before unsubscribe runs, the Set retains the callbacks.
**Investigation:** Grep all `registerAbortListener` callers. For each, verify the unsubscribe is called on a finally/cleanup path. If any caller forgets, that's the real bug, not the Set itself.
**Fix (only if callers forget):** Fix the callers. Do NOT add a global GC — the Set is intentionally unbounded.

---

### Block 2: Structural cleanup

#### Item 7: Extract `modes/rpc.ts` (1539 LOC) into grouped handler files
**Problem:** Post-refactor, `modes/rpc.ts` is the single largest non-type file in src/ at 1539 LOC. It contains: RpcContext construction, ~40 command handlers (prompt/steer/task-*/subagent-*/permission-*/mcp-*/compact/resume), event emission helpers, and the stdio loop. Analogous to the pre-refactor runtime.ts state.
**Files:** `src/modes/rpc.ts` → new siblings under `src/modes/rpc-handlers/`.
**Fix:**
- Group handlers by domain: `rpc-handlers/task.ts` (task-create/list/update/get/stop), `rpc-handlers/subagent.ts` (spawn/resume/send-message/wait/prune/list), `rpc-handlers/permission.ts` (eval/decide/mode), `rpc-handlers/mcp.ts` (list-servers/list-tools/list-resources/read-resource/list-prompts/get-prompt), `rpc-handlers/session.ts` (compact/resume/branch/label/scoped-models).
- Each handler file exports pure functions taking `(ctx: RpcContext, args) => Promise<result>`; `rpc.ts` imports + wires into the command dispatch.
- **Do not** pass `AgentRuntime` through public signatures unless the handler legitimately needs it — most go through `ctx`.
**Test:** Every RPC integration test continues to pass unchanged. No new tests — structural refactor only.
**Acceptance:** `modes/rpc.ts` drops to ≤500 LOC. No handler file exceeds 400 LOC.

#### Item 8: Stabilize the MCP stdio-client `fail-init` flake
**Problem:** Under full-suite load, `test/mcp/stdio-client.test.ts` "fail-init" case expects `EMCP_RPC_ERROR` but sometimes gets `EMCP_TIMEOUT`. Passes in isolation. Pre-existing — not caused by the runtime-internals refactor.
**Files:** `src/mcp/stdio-client.ts` (init handshake), `test/mcp/stdio-client.test.ts`.
**Fix (investigate first):** Read the init handshake. The flake shape is "response-not-seen-in-time" vs "response-is-a-structured-error". Likely: the test's mock server under load doesn't emit the rpc-error fast enough and the client's hardcoded timeout fires first. Two approaches:
- Increase the client's init timeout in the test fixture (preferred; per-test override, not a global knob).
- Make the test deterministic by using a real in-process pipe pair that synchronously yields the error frame.
**Acceptance:** Test passes under `--poolOptions.forks.singleFork=false` stress (run full suite 5× in a row; no failures in the target test).

---

### Block 3: Documentation & surface consistency

#### Item 9: Create `docs/SETTINGS.md` — comprehensive field reference
**Problem:** `src/types.ts` defines `Settings` with 82+ fields (top-level + nested: compaction, edit, permissions, hooks, loop, retry, themes, terminal, subagents, tasks, mcp, tools, branch_summary, checkpoint, images). README covers only capability areas. New contributors must spelunk the type to configure behavior.
**Files:** `packages/coding-agent/docs/SETTINGS.md` (new), `packages/coding-agent/README.md` (cross-link).
**Fix:** Enumerate every Settings field with: type, default (from `src/defaults.ts`), consumed-by (which module or node), status (active / deferred-to-v0.3).
**Acceptance:** Grep test asserts every top-level key in `DEFAULT_SETTINGS` appears in `SETTINGS.md`. New Settings fields require SETTINGS.md updates (add to the hardening test).

#### Item 10: Add `packages/coding-agent/CLAUDE.md`
**Problem:** Root `CLAUDE.md` has `## AMP Memory` + parity guidance; the coding-agent package has no package-scoped CLAUDE.md. New contributors have no per-package entry point beyond README.
**Files:** `packages/coding-agent/CLAUDE.md` (new).
**Fix:** Short (≤150 lines): link to clean-room PRPs (gitignored), list key entities (AgentRuntime, GraphCompiler, SessionStore, …), describe the vertical-slice discipline, note the D-constraint suite, list the runtime-internals pattern (`_internals()` / `_internalsMut()` boundary). Do NOT duplicate README capability tables — link.
**Acceptance:** File exists, ≤150 lines, linked from README.

#### Item 11: Unblock ADR drift check against v0.2
**Problem:** 5 ADRs at `docs/adr/` were written during v0.1.1. At least one ("0003 interactive keyboard-sim deferred") may be obsolete if interactive mode changed under the hood. Read each; update status block if the decision no longer applies; add ADR 0006 if a v0.2 pattern (e.g., the runtime-internals boundary) deserves one.
**Files:** `docs/adr/*.md`.
**Acceptance:** Each ADR has an up-to-date "Status: active / superseded" header; v0.2-era decisions captured.

---

### Block 5: External-review findings (merged from 2026-04-13 reviewer report)

The reviewer ran `npm run build`, `npm run typecheck`, `npm run lint`, and `npm test` and filed 7 findings. Items 1, 2, and 6 are subsumed by Block 0; the rest are added here.

#### Item 13: Bootstrap dedup beyond `buildAgentStack`
**Problem:** Even with `setup/agent-stack.ts` extracted, `runPrintTurn` and `runRpcTurn` in `src/main.ts:299` and `src/main.ts:487` still duplicate: settings load, driver resolution, session-store open, graph compile, runtime wiring, abort plumbing. Behavior divergence risk; bug fixes land twice.
**Fix:** Extract `bootstrapSession({ cwd, configRoot, mode, argv }) => { runtime, dispose }` (or similar) covering every setup step that's invariant across print/rpc/future modes. Keep per-mode I/O wiring (stdin/stdout loop, HTTP route, SSE emitter) in the callers.
**Files:** `src/main.ts`, `src/setup/*.ts` (likely new `setup/bootstrap-session.ts`).
**Acceptance:** main.ts drops another 80+ LOC; print vs. rpc divergence limited to the I/O loop; integration tests pass unchanged.

#### Item 14: Extract AgentRuntime services — retire `_internals()` escape hatch
**Problem:** `AgentRuntime` owns queueing, hooks, permissions, persistence, tasks, plan mode, subagents, bash lifecycle, and resume logic (`runtime.ts` 2569 LOC after the latest refactor). The `_internals()` / `_internalsMut()` pattern exists specifically because ops modules need to reach inside the class — a signal the boundaries are wrong. Long-term maintainability cost.
**Fix:** Multi-session. Split into composed services on the runtime:
- `SubagentService` — owns `_subagents`, `_resumableSubagents`, spawn/resume/prune/wait/send-message/list. Pulls the bulk of `subagent-ops.ts`.
- `QueueService` — owns `steering` + `followUp`, `getActiveQueue` scans.
- `PersistenceBridge` — owns SessionStore reads/writes currently done inline in runtime.
- `AbortCoordinator` — owns `_abortListeners`, per-turn AbortController.
- `HookBridge` — owns hooksEngine invocation + `_buildHookPayload`.
Each service is constructed from a narrow deps view (no god-object pass-through). `AgentRuntime` composes them; `_internals()` disappears.
**Files:** Multi-file. New `src/runtime-services/*.ts`.
**Acceptance:** runtime.ts drops below 1200 LOC; `_internals()` and `_internalsMut()` no longer exported; every ops module imports the service it actually needs.

#### Item 15: SQLite hot-path async journal + materialized active-state
**Problem:** `src/session-store.ts:97` uses better-sqlite3 synchronously. The runtime calls it directly for enqueue/drain (`runtime.ts:712`), checkpoints (`:955`), plan/task events (`:1241`), interrupted-turn detection (`:1991`), and task reconstruction (`tasks/reconstruct.ts:29`). Latency scales with history length + concurrent HTTP sessions.
**Fix (multi-session):** (a) batch writes behind an async journal — a single worker drains a bounded queue, coalesces adjacent writes of the same kind, uses SQLite transactions; (b) materialize active queue/task/resume state into dedicated tables or an in-memory snapshot rather than reconstructing from the full append log; (c) keep append-only history intact for auditing.
**Files:** `src/session-store.ts`, `src/runtime.ts`, `src/tasks/reconstruct.ts`, new `src/session-journal.ts`.
**Acceptance:** p99 write latency stays sub-millisecond even on 10k-entry threads; a benchmark harness lands in `test/bench/session-write.bench.ts`.

#### Item 16: HTTP transport — prepare for multi-worker deployment
**Problem:** `src/http/server.ts:220/229/241` owns session ownership, rate limits, SSE, WS, and replay buffers in-process. `src/http/session-pool.ts:106` does `Array.splice()` on every overflow — avoidable churn under high event volume.
**Fix:** (a) replace the overflow splice with a fixed ring buffer (constant-time eviction, identical consumer API); (b) document multi-worker readiness gap in ARCHITECTURE.md (shared storage for ownership/rate-limit/fan-out) without building the shared-store layer this pass — scope it for v0.3.
**Files:** `src/http/session-pool.ts`, `src/http/server.ts` (comment), new `docs/ARCHITECTURE.md` (or equivalent).
**Acceptance:** ring buffer benchmark shows zero splice calls under 10k-event burst; ARCHITECTURE.md documents the multi-worker boundary.

#### Item 17: Background-task waiter API — retire 50ms polling
**Problem:** `src/tools/background-tasks.ts:164` and `src/modes/rpc-wire.ts:442` poll the registry every 50 ms even though the registry already emits `chunk`/`finished` events (`src/tools/background-bash-registry.ts:229`). Wasted latency + duplicated logic.
**Fix:** Add `waitFor(task_id, { sinceSeq, signal, timeout_ms })` on the registry. Implement via a per-task EventEmitter-subscription + Promise.race with a deadline. Callers await the waiter, drop the poll loop.
**Files:** `src/tools/background-bash-registry.ts`, `src/tools/background-tasks.ts`, `src/modes/rpc-wire.ts`.
**Acceptance:** Monitor-tool integration test latency drops below 100 ms (from ~50 ms poll + work time); no `setInterval(…, 50)` survives in either file.

#### Item 18: Explicit + cached credential shell resolution
**Problem:** `src/providers.ts:69` supports `!shell-cmd` in API-key storage; the default resolver (`src/drivers/dispatch.ts:195`) invokes it inline on every driver pick — synchronous shell exec during model resolution. Startup-latency wildcard + hardening footgun (arbitrary shell in config).
**Fix:** (a) add a named `resolveShellCredential(spec)` helper with a per-process cache keyed on spec + absolute path + mtime; (b) make shell-backed credentials opt-in via a settings flag; (c) expose a clear error if a `!shell-cmd` value is resolved without the flag set.
**Files:** `src/providers.ts`, `src/drivers/dispatch.ts`, `src/types.ts`.
**Acceptance:** Cold-start driver resolution with a static API key doesn't invoke any child process; shell-backed resolution is cached for the process lifetime; disabling the flag rejects `!shell-cmd` values with `EPROVIDERS_SHELL_DISABLED`.

---

### Block 4: Performance measurement (deferred until Block 1 investigations land)

These items depend on verified baselines from Block 1. Do NOT start until Items 3–6 are decided.

#### Item 12: End-to-end 10-subagent swarm reliability test
**Problem:** The stated win-condition ("10-subagent, 20-minute swarm completes reliably") has no regression test. Swarm topology, coordinator mode, MCP bridge view sharing, and long-task reliability are all exercised in isolation but never at the win-condition scale.
**Files:** `test/integration/swarm-reliability.test.ts` (new).
**Fix:** Integration test with scripted drivers simulating 20-minute-scale work (time-compressed via test clock), 10 subagents across 2–3 topology levels, 1 MCP bridge shared, artificial failure injection on 1–2 subagents. Asserts: no handle leaks (Block 1 Item 4 gate), no orphaned resumable slots, parent's final result brief is coherent, total wall clock ≤ 30s in test time.
**Acceptance:** New integration test in the regular suite, completing in ≤30s, passing across 5 consecutive runs.

---

## Discovery Guidance — What to Look For (Mode B)

- **Subagent state machines** — every transition in `subagent-ops.ts` that could leave a handle orphan is a candidate for Item 4's fix or a new backlog entry.
- **MCP bridge invariants** — `bridge.view()` sharing, `subagentEmit` routing, `DeferredToolRegistry` eviction on subagent close.
- **Permission scoping across lineage depth** — S05 ships role-scoped rules; any tool execution that bypasses `EvaluationContext.parentAgentId` is a wiring gap.
- **Compaction path after subagent return** — S08's parent-digests-subagent code path is the hottest multi-agent spot; any summary assembly that re-renders templates is Item 5-shaped work.
- **Settings field consumers** — grep every `settings.foo.bar` usage. Orphan = deferred-v0.3 or a wiring gap. Decide per-field and log.
- **Hooks lifecycle coverage** — SubagentStart/Stop/Message + SwarmTopologyStart/End. Any hook declared but never fired is dead surface.

**Quality checks every session:**
- `cd packages/coding-agent && npm run typecheck` — must exit 0
- `cd packages/coding-agent && npm run build` — must emit `dist/` cleanly
- `cd packages/coding-agent && npm test` — all pass (1346 baseline, growing is fine)
- `cd packages/coding-agent && npm run lint` — 0 errors, 0 warnings (post-Item 2)

---

## Session Workflow

1. **Git.** `git checkout opt/coding-agent-v0.2-hardening`. First session creates the branch off `feat/coding-agent-parity-v0.2` at `e1d33e6`.
2. **AMP load** (if `## AMP Memory` in CLAUDE.md):
   ```
   amp_load(task: "v0.2 optimizer session N: <item title>", tags: ["project:oni-code"], entities: ["<relevant>"])
   ```
   Check for: conventions from the runtime-internals refactor, past decisions on subagent lifecycle, known gotchas.
3. **Set working state:**
   ```
   amp_memory_insert(block: "working_state", scope: "project:oni-code", session_id: "session-<id>",
     text: "v0.2 opt session N: Item #X — <title>")
   ```
4. **Read log.** Find "Next item" in the status block. Skim last 2 entries.
5. **Mode A.** Execute the next backlog item. Read the files. For `[verify]` items: investigate first, decide accept-or-archive, then fix only if confirmed. For fix items: TDD — test first if possible, especially for Item 1/7/8 where the regression surface is narrow.
6. **Mode B.** ~30 min exploration. Run `npm test`, check any warnings. Read adjacent code. Small fix (< 15 min) → fix now, log as "Discovery fix". Larger find → append to Backlog with description / files / priority / "Discovered in session N".
7. **Verify full suite:**
   ```bash
   cd packages/coding-agent && npm run typecheck && npm run build && npm test && npm run lint
   ```
   **Never commit red.**
8. **Commit.** One per session. Conventional-commits:
   ```
   opt(N): <item title> + M discovery fixes

   Backlog #X. <one-line rationale>.
   Discovery: <Mode B fixes inline, if any>.
   ```
   Repo rule: **no `Co-Authored-By` trailers**. No `--no-verify`. No force push.
9. **Update log.** Append session entry (commit SHA, item status, Mode B, new items, test results, next).
10. **AMP store** (if configured): root-cause / convention / architectural insight — NOT a copy of the log. Signals against existing AMP if confirming / contradicting.

---

## Stop Conditions

- All Block 0–2 items complete AND Block 3/4 backlog empty AND Mode B hasn't surfaced anything new for 2 consecutive sessions. At that point: full suite, `git diff feat/coding-agent-parity-v0.2...opt/coding-agent-v0.2-hardening --stat`, final AMP summary, invoke `/superpowers:finishing-a-development-branch` for merge options.
- User halts.
- A session ends red and can't be recovered — halt and ask the user.

**Never** auto-start the next session. This loop is self-paced.

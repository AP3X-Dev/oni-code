# Oni Local Agent System - Continuous Optimizer

This optimizer hardens the local agent product that now sits above the green v0.2 Oni runtime: `oni serve`, the Codex subscription-backed worker, and the AG3NT browser UI. Its job is to turn the current local prototype into an R3 local production candidate: testable, observable, recoverable, and able to choose between open/inspect/update/plan/build/answer instead of forcing every prompt through a spec pipeline.

**Branch:** `opt/oni-local-agent-productionization`
**Repo:** `C:\Users\Guerr\Desktop\oni-code`
**Progress log:** `docs/prompts/oni-local-agent-optimizer-log.md`
**Intent summary:** `docs/prompts/oni-local-agent-intent-summary.md`

## Intent Summary

The core `@oni.bot/coding-agent` runtime is already strong: CLI/RPC/HTTP/WS, sessions, tasks, permissions, hooks, MCP, subagents, swarm, coordinator, compaction, and persistence have broad tests and the full suite is green. The new system surface is the local workbench:

- `packages/coding-agent/src/http/local-server.ts` starts an embeddable local HTTP/SSE server.
- `packages/coding-agent/src/drivers/codex-exec.ts` runs the installed Codex CLI with the user's local ChatGPT/Codex subscription login.
- `AG3NT UI/` is a browser client that should dispatch prompts, stream Oni events, show files/code as they are written, preview generated apps, open existing projects, and let the agent choose whether planning is needed.

Planning is no longer the default first step. The agent should be able to do local tasks such as "open the calculator", inspect an existing project, update UI, answer questions, build a small app directly, or plan a complex app when planning is justified. Oni should own orchestration and state. Codex is a model worker under Oni, not the whole product.

## Already Done - Do Not Re-Audit Without Evidence

- Core runtime v0.2 optimizer is complete. See `docs/prompts/oni-coding-agent-v0.2-optimizer-log.md`.
- Current baseline gates passed on 2026-05-05:
  - `npm run typecheck`
  - `npm run build`
  - `npm run lint`
  - `npm test` - 185 files, 1411 tests, 2 skipped
  - esbuild JSX parse checks for AG3NT entry/component files
- HTTP auth, session ownership, rate limiting, storage health, SSE replay, WebSocket, subagents, swarms, and coordinator mode are already tested in the core runtime.
- AG3NT now has real fetch/SSE wiring to Oni. Do not describe it as purely mock-only; that statement is stale.

## Hard Rules

1. **Do not revert user work.** The branch started from a dirty worktree containing local-agent and AG3NT changes.
2. **Core gates stay green.** `npm run typecheck`, `npm run build`, `npm test`, and `npm run lint` must pass before each commit.
3. **Frontend checks are required for UI changes.** At minimum run esbuild JSX parse checks for changed AG3NT files. When Playwright exists, run the AG3NT browser suite too.
4. **No fake completion states.** UI progress may be optimistic, but it must be tied to backend events, file changes, heartbeat timestamps, or explicit "waiting" states. Do not show fake "40%" forever.
5. **Oni owns orchestration.** Do not solve multi-phase/fan-out by hiding everything inside one Codex prompt. Use Oni sessions/subagents/swarm/coordinator where the product behavior needs separate planners, implementers, reviewers, or testers.
6. **No OpenAI API-key dependency for subscription path.** The browser must not receive subscription tokens. The Codex CLI login remains local to the server process.
7. **Keep generated projects isolated.** AG3NT-generated apps stay under `AG3NT UI/projects/<project-id>/` unless a user explicitly asks for another path.
8. **Use live-path tests over mocked seams when the risk is integration.** Unit tests are fine for parsers and event mappers, but `oni serve` and AG3NT flows need real HTTP/SSE/browser coverage.
9. **Do not push without explicit authorization.** Commit locally only after green gates.

## Backlog - Ordered By Impact

### Block 1: Make AG3NT testable and truthful

#### Item 1: Build an AG3NT browser integration harness

**Problem:** AG3NT is currently a static React/Babel UI with no automated browser tests. Bugs like forced spec planning, stuck progress, broken connection state, and file-preview drift are discovered manually.

**Files:** `AG3NT UI/*`, new test harness location to decide (`AG3NT UI/tests/`, `packages/coding-agent/test/ag3nt/`, or `crucible/runner/`).

**Fix:** Add a minimal browser integration harness that serves `AG3NT UI/`, provides a fake Oni HTTP/SSE server, and drives the UI through real browser interactions. Prefer Playwright if already available or add it deliberately. If adding a dependency is too broad for one session, first create a small Node fake server plus documented manual command, then add Playwright in the next session.

**Test cases:**
- disconnected state with no backend
- bad API key shows auth error, no retry storm
- first prompt creates `/v1/task` and subscribes to `/events`
- follow-up prompt does not force spec planning by default
- "open calculator" fake run selects an existing project and loads preview/code
- abort button calls `/abort` and clears streaming state

**Acceptance:** A repeatable command runs the harness locally and fails on forced-spec regressions.

#### Item 2: Replace directory scraping and `AG3NT_RESULT.json` with a typed project-result API

**Problem:** The UI currently scrapes the static `/projects/` directory listing and asks the agent to write `AG3NT UI/projects/AG3NT_RESULT.json`. This is fragile: directory listing format is server-dependent, stale result files can collide, and project selection is a side-effect outside the Oni event model.

**Files:** `AG3NT UI/app.jsx`, `packages/coding-agent/src/http/local-server.ts`, `packages/coding-agent/src/http/server.ts` if needed.

**Fix:** Add local-server project endpoints or event metadata:
- `GET /v1/ag3nt/projects` returns typed project ids, names, timestamps, and preview paths.
- `POST /v1/ag3nt/result` or a structured event lets a run select/open/update a project.
- UI consumes typed JSON only; remove HTML directory parsing.
- Keep static file serving separate from project metadata.

**Test:** Server unit/integration tests for project list/result, plus AG3NT harness tests for "open existing project".

**Acceptance:** No `href=".../"` parsing in `AG3NT UI/app.jsx`; stale result JSON cannot select the wrong run.

#### Item 3: Harden agent-chosen route behavior

**Problem:** The new general agent prompt asks Oni/Codex to choose open/inspect/update/plan/build/answer, but this is prompt-only. There is no contract test that planning is optional, or that broad new builds still get planning when justified.

**Files:** `AG3NT UI/app.jsx`, new route contract tests.

**Fix:** Create a clear route protocol with values such as `answer`, `open_project`, `update_project`, `create_direct`, `plan_then_build`, `local_task`. Let the agent emit/select a route, then let the UI render that route. Planning UI appears only for `plan_then_build` or explicit planning events.

**Test cases:**
- "open the calculator" -> `open_project`
- "polish this UI" with an active project -> `update_project`
- "build a simple calculator" -> may be `create_direct`, no forced SPEC
- "build a full mobile task manager with API" -> `plan_then_build`
- "what does this project do" -> `answer`

**Acceptance:** Planning stage is not entered solely because the prompt is first in a thread.

#### Item 4: Replace fake progress with event-backed run status

**Problem:** The UI still has timer-based progress and can appear stuck at arbitrary percentages. Users need evidence that the server is doing work: live events, file changes, heartbeat, process/session id, and last activity.

**Files:** `AG3NT UI/app.jsx`, `components/planning-panel.jsx`, `components/code-pane.jsx`, `components/preview-pane.jsx`, HTTP event mapping if needed.

**Fix:** Base status on:
- SSE event timestamps
- session id and current route
- active tool/command/file events
- file snapshot changes
- timeout/quiet-state thresholds
- explicit "waiting for model", "running command", "writing file", "no events for N seconds" states

**Test:** Harness simulates slow SSE, no SSE, file updates, and `prompt_error`.

**Acceptance:** UI never shows a fake stuck progress value without also showing last real activity and quiet duration.

### Block 2: Harden Codex-backed local server

#### Item 5: Add live-ish subprocess lifecycle tests for `CodexExecDriver`

**Problem:** `CodexExecDriver` has event-mapper tests but not enough process lifecycle coverage. Abort behavior uses `child.kill()` only; Windows process trees, stderr truncation, non-zero exits, malformed JSON, and schema drift need tests.

**Files:** `packages/coding-agent/src/drivers/codex-exec.ts`, `packages/coding-agent/test/drivers/codex-exec.test.ts`.

**Fix:** Add tests with a tiny fake `codex` executable/script that emits JSONL, stderr, malformed lines, long stderr, delayed output, and child process behavior. Verify:
- args include `exec --json --sandbox --cd`
- prompt is written to stdin
- abort stops the child and yields a stop event
- non-zero exit surfaces stderr tail
- malformed JSON becomes `thinking_delta`
- unsupported future event types are ignored safely

**Acceptance:** Driver lifecycle is test-covered without invoking the real Codex CLI.

#### Item 6: Add `oni serve` integration tests with fake driver and scoped cwd

**Problem:** `startLocalServer()` wires the runtime stack, storage health, session pool, and Codex driver path. Existing HTTP tests cover `createHttpServer`, but the local-server wrapper needs direct tests for defaults and cwd/project behavior.

**Files:** `packages/coding-agent/src/http/local-server.ts`, new tests under `packages/coding-agent/test/http/`.

**Fix:** Use dependency injection (`options.deps.driver`) to run local-server tests without Codex. Verify:
- `serve` starts with expected host/port/api key
- POST `/v1/task` with a cwd creates that directory and runs there
- `scope: own` prevents foreign session access
- storage-health events flow through local-server
- stop closes store, pool, and sockets

**Acceptance:** The local AG3NT bridge has integration tests separate from generic HTTP server tests.

#### Item 7: Add safer local connection config and key handling

**Problem:** AG3NT stores the local API key in `localStorage`. This is acceptable for local dev but should be explicit and hardened before R3. Also the default `oni-local-dev` key is convenient but weak.

**Files:** `AG3NT UI/app.jsx`, `AG3NT UI/README.md`, `packages/coding-agent/src/http/local-server.ts`, CLI docs.

**Fix:** Decide and implement a local posture:
- generate random local API key by default when not supplied
- show it in server startup output
- let UI store config only when user chooses persistence, or document localStorage risk
- redact key in UI logs/events
- add "copy connection from server output" flow if feasible

**Acceptance:** No secret is hardcoded into production-oriented docs; local dev default is clearly labeled.

### Block 3: Restore Oni-owned orchestration above Codex workers

#### Item 8: Add Oni-owned phase-worker orchestration for AG3NT advanced runs

**Problem:** Native Oni swarm/coordinator exists and is tested, but AG3NT currently launches one Oni/Codex session for a run. That makes the UI feel like a Codex wrapper for advanced project work and does not exercise Oni's planner/implementer/reviewer/tester hierarchy.

**Files:** likely new module under `packages/coding-agent/src/ag3nt/` or `src/http/`, plus AG3NT UI route/status handling.

**Fix:** Introduce an AG3NT run orchestrator that can explicitly launch multiple Oni sessions/Codex subprocesses for complex routes:
- planner creates route/spec/task graph
- implementer applies changes
- reviewer audits diff
- tester runs checks
- merger/finalizer reconciles outputs

Use existing `SessionPool`, subagent primitives, swarm/coordinator, or a thin orchestration layer. Do not bury fan-out inside one Codex prompt.

**Test:** Fake-driver integration with deterministic planner/implementer/reviewer/tester events and final merged result.

**Acceptance:** AG3NT can show separate phase workers as real Oni sessions/events.

#### Item 9: Add merge/review policy for multi-worker outputs

**Problem:** Fan-out without deterministic merge semantics can corrupt files or hide reviewer findings.

**Files:** same orchestrator area as Item 8, plus tests.

**Fix:** Define:
- write ownership per worker
- conflict detection
- reviewer veto and retry behavior
- test failure handling
- final summary/result protocol

**Acceptance:** A fake-driver test proves reviewer rejection blocks finalization until fixed or explicitly marked unresolved.

### Block 4: Productionize the frontend

#### Item 10: Convert AG3NT from CDN/Babel prototype to a bundled frontend

**Problem:** Browser console warnings are correct: Tailwind CDN and in-browser Babel should not be used for production. The UI has no package.json, build output, or static asset pipeline.

**Files:** `AG3NT UI/`, root package config if workspace integration is chosen.

**Fix:** Convert AG3NT to a real build:
- Vite or equivalent bundler
- React JSX compiled ahead of time
- Tailwind via PostCSS/CLI or plain CSS modules
- asset imports for logos
- dev server command and production build command
- generated app static serving remains separate

**Test:** Build command, smoke serve, Playwright screenshots.

**Acceptance:** No Tailwind CDN or Babel standalone in production HTML.

#### Item 11: Harden preview iframe sandbox, origin, and redaction

**Problem:** Preview iframe uses `allow-scripts` and `allow-same-origin`, which triggers a sandbox escape warning. Generated apps may need localStorage, but the current posture is not R3-ready.

**Files:** `AG3NT UI/components/preview-pane.jsx`, static server/dev server config, docs.

**Fix:** Choose one:
- serve previews from a distinct origin/port and keep `allow-same-origin` acceptable by isolation
- remove `allow-same-origin` and provide a storage shim/fallback
- add a user-toggle "trusted generated app" mode with warnings

Also add event redaction for secret-like text before display when configured.

**Test:** Browser harness asserts no console sandbox warning in default mode, generated app still loads, and secret-like event text is redacted or explicitly marked unredacted only in dev.

**Acceptance:** Default preview does not produce the sandbox escape warning.

#### Item 12: Improve responsive and accessibility gates

**Problem:** The user explicitly wants a polished professional UI. Current styling is better than mockups but has no automated visual or accessibility checks.

**Files:** AG3NT components and test harness.

**Fix:** Add desktop/tablet/mobile screenshot checks and basic accessibility assertions:
- no clipped primary controls
- chat input usable
- tabs reachable
- abort/settings/open controls labeled
- planning/code/preview panes usable at mobile widths

**Acceptance:** Screenshot artifacts are generated by the harness and reviewed in the session log.

### Block 5: Make the crucible executable

#### Item 13: Implement the first executable crucible harness slices

**Problem:** `docs/CRUCIBLE.md` is a strong plan, but there is no runner, manifest schema, fixture copy, oracle execution, or report output.

**Files:** new `crucible/` directory.

**Fix:** Implement:
- `crucible/manifest.schema.json`
- `crucible/manifests/local-r1.json`
- `crucible/runner/run-crucible.ts`
- report directory writer
- Phase 0 static gate runner
- Phase 1 install/CLI smoke runner

**Acceptance:** `node`/`tsx` command produces `crucible-reports/<timestamp>/manifest.json`, `environment.json`, `gate-results.json`, and `failures.md`.

#### Item 14: Update stale docs and release posture

**Problem:** `docs/CRUCIBLE.md` Phase 6b still says AG3NT has no direct backend integration. Some docs mix old v0.2-hardening status with the new local-agent product.

**Files:** `docs/CRUCIBLE.md`, `docs/ARCHITECTURE.md`, `AG3NT UI/README.md`, package README if needed.

**Fix:** Update docs to state:
- AG3NT uses `/v1/task` + SSE today
- current risk is testability/productization, not absence of backend connection
- planning is agent-chosen, not default
- Codex subscription driver is server-side
- native Oni swarm is available but not yet invoked by AG3NT advanced runs until Item 8

**Acceptance:** No stale "mock-only" claim remains.

#### Item 15: Define and run local dogfood scenarios

**Problem:** The system is not battle-tested. Automated tests are necessary but not enough for local production readiness.

**Files:** `docs/CRUCIBLE.md`, new dogfood report under `crucible-reports/` or `docs/reports/`.

**Fix:** Define at least five live local scenarios:
- open existing calculator
- polish existing generated app UI
- build simple new app directly
- build complex app with planning
- abort/retry long-running run
- run two sessions and verify scope isolation

Run them with current Codex subscription path and log failures.

**Acceptance:** A timestamped dogfood report exists with pass/fail, screenshots or transcripts, and backlog items for failures.

## Discovery Guidance

Use Mode B to look for issues adjacent to the Mode A item:

- AG3NT UI state machines: stuck `isStreaming`, stale `sessionId`, stale `projectId`, incorrect tab after errors.
- Event mapping: backend emits more than the UI renders; any event hidden from users may explain "I can't tell if anything is happening".
- File loading: static file cache busting, missing nested file support, generated file list hardcoded to only top-level files.
- Codex subprocess: Windows process tree, login status errors, stderr truncation, non-JSON frames, schema drift.
- Security: local API key storage, iframe sandbox, preview origin, generated app script privileges, secret-like text in event logs.
- Orchestration: any place AG3NT asks one Codex worker to simulate planners/reviewers/testers instead of launching Oni-owned workers.
- Docs drift: any user-facing doc that claims a mock, missing feature, or old branch state.

## Session Workflow

1. **Git:** `git checkout opt/oni-local-agent-productionization`.
2. **AMP load if available:**
   ```
   amp_load(task: "local agent optimizer session N: <item title>", tags: ["project:oni-code"])
   ```
   Check for prior decisions on v0.2 hardening, AG3NT integration, Codex driver, and swarm orchestration.
3. **Read restart files:**
   - `docs/prompts/oni-local-agent-optimizer-log.md`
   - last two session entries
   - relevant source docs from `docs/CRUCIBLE.md` and `AG3NT UI/README.md`
4. **Set working state if AMP exists:**
   ```
   amp_memory_insert(block: "working_state", scope: "project:oni-code",
     text: "local agent opt session N: Item #X - <title>")
   ```
5. **Mode A:** Work exactly the next backlog item. Write a failing test first when feasible. Keep edits scoped.
6. **Mode B:** Inspect adjacent code for 20-30 minutes. Fix small adjacent issues inline; add larger items to the log.
7. **Verify:**
   ```
   npm run typecheck
   npm run build
   npm test
   npm run lint
   ```
   Also run AG3NT frontend checks relevant to the files touched.
8. **Commit one session:**
   ```
   git add <changed files>
   git commit -m "opt(N): <item title> + M discovery fixes"
   ```
   No `Co-Authored-By`, no `--no-verify`, no force push.
9. **Update progress log:** completed item, new discoveries, test results, next item.
10. **AMP store if available:** store root cause, conventions, and architectural decisions, not a copy of the log.

## Stop Conditions

- Backlog empty and two consecutive Mode B passes find no new high/medium issues.
- Full gates and AG3NT browser harness pass.
- Crucible R1/R2 slices produce evidence reports.
- User decides local production readiness is good enough for the next phase.

When stopping, run final verification, summarize the branch diff, store a final AMP summary if available, then ask the user before merging or pushing.

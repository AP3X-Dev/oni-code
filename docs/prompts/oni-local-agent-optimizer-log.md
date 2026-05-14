# Oni Local Agent Optimizer - Progress Log

## Status

- **Branch:** `opt/oni-local-agent-productionization`
- **Created:** 2026-05-05
- **Focus:** local AG3NT + `oni serve` + subscription-backed Codex / Claude Code worker productionization
- **Prior loop:** `docs/prompts/oni-coding-agent-v0.2-optimizer.md` and `-log.md`
- **Intent summary:** `docs/prompts/oni-local-agent-intent-summary.md`
- **Total backlog items:** 15
- **Completed:** 14
- **Awaits user execution:** 1 (Item #15 — full L01-L06 browser dogfood scenarios; harness/template and provider-smoke report ready)
- **Discovered during optimization:** 0
- **Next item:** none. Loop halted on Stop Condition: only remaining item requires an interactive AG3NT browser dogfood session to drive the L01-L06 scenarios.

## Baseline Audit - 2026-05-05

### Gate Results

- `npm run typecheck` - pass
- `npm run build` - pass
- `npm run lint` - pass
- `npm test` - pass, 185 files, 1411 tests, 2 skipped
- AG3NT JSX parse check via esbuild - pass for `app.jsx`, `workspace.jsx`, `preview-pane.jsx`, `code-pane.jsx`

### Dimension Scores

| Dimension | Score | Rationale |
|---|---:|---|
| Core runtime correctness | 90% | Large Vitest suite is green; v0.2 optimizer completed. Remaining risks are long-run/dogfood and distributed deployment. |
| HTTP/SSE/WS transport | 82% | Auth, ownership, rate limit, replay, WS, storage-health tests exist. Multi-worker impls are still deferred. |
| Codex subscription worker | 55% | Driver exists and maps basic Codex JSON events. Needs live lifecycle, abort, stderr, schema drift, and process-tree tests. |
| AG3NT UI backend integration | 45% | UI calls Oni and loads generated files, but has no automated browser/fake-backend tests and relies on fragile static-directory scraping/result JSON. |
| Agent route intelligence | 40% | Prompt now asks agent to choose open/inspect/update/plan/build/answer, but the route contract is prompt-only and not verified. |
| Swarm/fan-out through AG3NT | 35% | Native Oni swarm/coordinator is tested in core runtime, but AG3NT path currently runs one Oni/Codex session per user run. |
| Frontend production readiness | 30% | Tailwind CDN, Babel standalone, no build artifact, no Playwright checks, iframe sandbox warning. |
| Crucible readiness | 25% | Thorough `docs/CRUCIBLE.md` exists, but the executable harness and report format do not. |

## Backlog Items

| # | Block | Title | Priority | Status |
|---|---|---|---|---|
| 1 | UI Test Harness | Build an AG3NT browser integration harness | Critical | DONE |
| 2 | UI Contract | Replace directory scraping and `AG3NT_RESULT.json` with a typed project-result API | Critical | DONE |
| 3 | Routing | Harden agent-chosen route behavior | High | DONE |
| 4 | Progress | Replace fake progress with event-backed run status | High | DONE |
| 5 | Codex Driver | Add live-ish subprocess lifecycle tests for `CodexExecDriver` | High | DONE |
| 6 | Local Server | Add `oni serve` integration tests with fake driver and scoped cwd | High | DONE |
| 7 | Config | Add safer local connection config and key handling | Medium | DONE |
| 8 | Swarm | Add Oni-owned phase-worker orchestration for AG3NT advanced runs | High | DONE |
| 9 | Merge Policy | Add merge/review policy for multi-worker outputs | High | DONE |
| 10 | UI Build | Convert AG3NT from CDN/Babel prototype to a bundled frontend | High | DONE |
| 11 | Preview Security | Harden preview iframe sandbox, origin, and redaction | High | DONE |
| 12 | UI Quality | Improve responsive and accessibility gates | Medium | DONE |
| 13 | Crucible | Implement the first executable crucible harness slices | High | DONE |
| 14 | Docs Drift | Update stale docs and release posture | Medium | DONE |
| 15 | Live Dogfood | Define and run local dogfood scenarios | Medium | DEFINE-DONE / RUN-AWAITS-USER |

## Completed Items

| # | Item | Date | Session | Commit | Notes |
|---|---|---|---|---|---|
| 1 | Build an AG3NT browser integration harness | 2026-05-05 | local opt session 1 | this commit | Added Playwright harness with fake Oni HTTP/SSE server, calculator fixture, disconnected/auth/task/SSE/open/follow-up/abort coverage, and `npm run ag3nt:harness`. Full gates passed. |
| 2 | Replace directory scraping and global result handoff with typed project-result API | 2026-05-05 | local opt session 2 | this commit | Added `/v1/ag3nt/projects`, `/v1/ag3nt/result`, per-run `.ag3nt/results/<run-id>.json`, UI typed API calls, local-server tests, and harness regression checks. Full gates passed. |
| 3 | Harden agent-chosen route behavior | 2026-05-05 | local opt session 3 | this commit | Added explicit route protocol values to typed results, normalized server-side routes, UI route event display, harness route assertions, and non-planning compact run copy. Full gates passed. |
| 4 | Replace fake progress with event-backed run status | 2026-05-05 | local opt session 4 | this commit | Removed elapsed-time progress advancement, moved run progress to Oni HTTP/SSE milestones, added tool update/end handling, exposed step status attributes, and added a stalled-stream harness regression. Full gates passed after rerunning one transient Windows bash timeout. |
| 5 | Add live-ish subprocess lifecycle tests for `CodexExecDriver` | 2026-05-05 | local opt session 5 | this commit | Added fake Codex subprocess coverage for stdin prompt delivery, argv/cwd/env wiring, JSON and raw stdout streaming, stderr non-zero failures, and abort stop behavior. Full gates passed. |
| 6 | Add `oni serve` integration tests with fake driver and scoped cwd | 2026-05-05 | local opt session 6 | this commit | Added fake-driver local server coverage for request-scoped task cwd handling, fixed relative cwd resolution to anchor at the local serve root, and rejected cwd traversal with `invalid_cwd`. Full gates passed. |
| 7 | Add safer local connection config and key handling | 2026-05-05 | local opt session 7 | this commit | Replaced the weak default local key with generated `oni-...` keys, added startup key-source output, made AG3NT browser persistence opt-in, added paste/import connection handling, and redacted key-like text in run event logs. Full gates and AG3NT harness passed. |
| 8 | Add Oni-owned phase-worker orchestration for AG3NT advanced runs | 2026-05-05 | local opt session 8 | this commit | Added AG3NT `plan_then_build` orchestration that launches planner, implementer, reviewer, and tester as separate Oni task sessions/Codex subprocesses against the project cwd, with worker-specific UI progress and generated review/test artifacts in the Code tab. Full gates and AG3NT harness passed. |
| 9 | Add merge/review policy for multi-worker outputs | 2026-05-05 | local opt session 9 | this commit | Added deterministic worker file ownership, explicit review/test status markers, finalization blocking for reviewer/tester vetoes, merge-policy result events, and AG3NT harness coverage for pass, reviewer rejection, and ownership conflict paths. Full gates and AG3NT harness passed. |
| 10 | Convert AG3NT from CDN/Babel prototype to a bundled frontend | 2026-05-05 | local opt session 10 | this commit | Replaced Tailwind CDN + in-browser Babel with an esbuild JSX transform pipeline (`AG3NT UI/scripts/build-js.mjs`) and Tailwind CLI (`AG3NT UI/tailwind.config.cjs` + `src/styles.css`), wired `npm run ag3nt:css`/`ag3nt:js`/`ag3nt:build` and folded `ag3nt:build` into the root `npm run build`, slimmed `AG3NT UI.html` to load prebuilt `assets/build/*` assets, added a harness regression test that fails if Tailwind CDN or Babel standalone reappears, and updated AG3NT README to document the bundled-asset flow. Full gates and AG3NT harness (12 tests) passed. |
| 11 | Harden preview iframe sandbox, origin, and redaction | 2026-05-05 | local opt session 11 | this commit | Dropped `allow-same-origin` from the default preview iframe sandbox, added an opt-in "Trust generated app preview" toggle in Settings that re-adds it (with a `sandboxed`/`trusted` chip in the preview chrome), broadened event-log redaction to cover JWTs, AWS `AKIA...` access keys, GitHub `gh[pousr]_...` tokens, and PEM private-key blocks, and added three Playwright harness tests covering the default sandbox attribute, the trusted-toggle opt-in flow, and the new redaction patterns. Full gates and AG3NT harness (15 tests) passed. |
| 12 | Improve responsive and accessibility gates | 2026-05-05 | local opt session 12 | this commit | Made the workspace shell responsive — sidebar stacks above the main pane on narrow viewports via `flex-col lg:flex-row` and `lg:w-[var(--ag3nt-sidebar-w)]` so the chat and tabs stay reachable from 390px up; the resize handle hides on narrow widths and gained `role="separator"` + `aria-orientation="vertical"` + `aria-label="Resize sidebar"`. Added two Playwright harness tests: an a11y check that confirms accessible names for Send/Settings/Preview/Code/Planning and the resize separator, and a multi-viewport test that loads the calculator at desktop (1440x900), tablet (1024x768), and mobile (390x844), verifies primary controls remain in viewport, asserts side-by-side vs. stacked layout, and writes screenshot artifacts to `AG3NT UI/tests/screenshots/`. Gitignored the screenshot directory. Full gates and AG3NT harness (17 tests) passed. |
| 13 | Implement the first executable crucible harness slices | 2026-05-05 | local opt session 13 | this commit | Built the crucible scaffolding: `crucible/manifest.schema.json` (JSON Schema 2020-12), `crucible/manifests/local-r1.json` covering Phase 0 (typecheck/build/lint/test/pack-dry-run + optional prod audit) and Phase 1 (cli-version/cli-help) gates, and a zero-dep Node 20+ runner at `crucible/runner/run-crucible.mjs` with manifest validation, env capture, per-gate stdout/stderr capture, exit-code/regex/contains expectations, optional gates, skip-by-id and only-phase filters, and per-run report directories under `crucible-reports/<id>-<iso-stamp>/` (`manifest.json`, `environment.json`, `gate-results.json`, `failures.md`, `logs/<phase>/<gate>.std{out,err}.log`). Added a Vitest end-to-end test for the runner (validation, arg parsing, mixed-status pass run, and a failing run with non-empty failures.md), plus root npm scripts `crucible` and `crucible:r1`, a `crucible/README.md`, and gitignored `crucible-reports/`. Verification: full crucible R1 run (8/8 gates passed in 68.57s) plus `npm run typecheck`, `npm run lint`, `npm test` (188 files, 1431 passed, 1 skipped), `npm run build`. Report artifact: `crucible-reports/local-r1-2026-05-06T01-45-13-179Z/`. |
| 14 | Update stale docs and release posture | 2026-05-05 | local opt session 14 | this commit | Rewrote `docs/CRUCIBLE.md` Phase 6b inspection note to describe the bundled AG3NT frontend, `/v1/task` + SSE wiring, typed `/v1/ag3nt/*` helpers, `plan_then_build` phase-worker orchestration with merge policy, and the existing Playwright harness coverage; added an "Implementation status" subsection under "Recommended Harness Shape" describing the live R1 manifest/runner. Refreshed `docs/ARCHITECTURE.md` HTTP transport row with the AG3NT bundled-frontend contract and added cross-references to the local-agent optimizer prompt, the crucible harness, and the AG3NT browser surface. Updated `packages/coding-agent/README.md` test counts (1431 / 1 skipped across 188 files) and posture (productionization branch, crucible R1 passing). Refreshed `docs/prompts/oni-local-agent-intent-summary.md` source-document table, current-reality block, contradictions/drift table (each row marked Done with evidence), and completion matrix to reflect Items #1-#13 shipping. No behavior changes — verified by re-running `npm run crucible:r1` to 8/8 green. |

## Discovered Items

| # | Item | Discovered While | Priority | Added As |
|---|---|---|---|---|

## Session History

<!-- Each optimization session appends an entry here. -->

### 2026-05-05 - Local Opt Session 1

- Worked Item #1: built the AG3NT browser integration harness.
- Added `@playwright/test`, `npm run ag3nt:harness`, a fake Oni HTTP/SSE server, a fixture project, and five browser tests.
- Harness verifies disconnected backend behavior, bad API key handling without retry storms, `/v1/task` creation, SSE subscription, existing calculator project open, follow-up prompt routing without forced spec planning, and abort endpoint calls.
- Verification: `npm run typecheck`, `npm run build`, `npm test`, `npm run lint`, and `npm run ag3nt:harness` passed.
- Next: Item #2, replace static directory scraping and `AG3NT_RESULT.json` with a typed project-result API.

### 2026-05-05 - Local Opt Session 2

- Worked Item #2: replaced static project directory scraping and the global result handoff with typed local APIs.
- Added authenticated local endpoints for project metadata and per-run project results.
- UI now calls `/v1/ag3nt/projects` and `/v1/ag3nt/result`, and prompts write `.ag3nt/results/<run-id>.json` instead of a global result file.
- Added local-server coverage for typed project metadata and stale run-id protection.
- Verification: `npm run typecheck`, `npm run build`, `npm test`, `npm run lint`, and `npm run ag3nt:harness` passed.
- Next: Item #3, formalize route behavior beyond prompt-only routing.

### 2026-05-05 - Local Opt Session 3

- Worked Item #3: hardened route behavior with an explicit result protocol.
- Added route values: `answer`, `open_project`, `update_project`, `create_direct`, `plan_then_build`, and `local_task`.
- Server normalizes route values in typed AG3NT run results and derives a route from legacy action values when needed.
- UI prompts now require a route field, surfaces `route_selected` events, and no longer labels the compact agent-run panel as planning by default.
- Harness asserts open-project and update-project routes and keeps forced-spec regression coverage.
- Verification: `npm run typecheck`, `npm run build`, `npm test`, `npm run lint`, and `npm run ag3nt:harness` passed.
- Next: Item #4, replace timer-based progress with event-backed run status.

### 2026-05-05 - Local Opt Session 4

- Worked Item #4: replaced timer-based AG3NT progress with event-backed run status.
- Removed the elapsed-time interval that advanced planning, route, and execution steps without backend events.
- Run progress now advances only from real milestones: task creation, SSE `turn_start`, `message_start`, `thinking_delta`, `tool_start`, `tool_update`, `tool_end`, `text_delta`, `turn_end`, and file refreshes.
- Added planning step status/progress attributes for browser assertions and surfaced tool error status in chat task chips.
- Added a harness case where the fake backend sends only `turn_start`; route and execute remain pending after several seconds.
- Verification: AG3NT JSX parse checks, `npm run ag3nt:harness`, `npm run typecheck`, `npm run build`, `npm test`, and `npm run lint` passed. The first full `npm test` run hit a transient Windows `slice-04-bash-hardening` timeout/EBUSY; the isolated test and the full rerun both passed.
- Next: Item #5, add live-ish subprocess lifecycle tests for `CodexExecDriver`.

### 2026-05-05 - Local Opt Session 5

- Worked Item #5: added live-ish subprocess lifecycle tests for `CodexExecDriver`.
- Added a fake Codex executable helper that uses the same driver spawn path without invoking the real CLI.
- Covered formatted prompt delivery over stdin, argv/cwd/env wiring, JSON stdout mapping, raw stdout fallback, non-zero exit stderr detail, and request-signal abort behavior.
- Verification: `npx vitest run test/drivers/codex-exec.test.ts`, `npm run typecheck`, `npm run build`, `npm test`, and `npm run lint` passed.
- Next: Item #6, add `oni serve` integration tests with fake driver and scoped cwd.

### 2026-05-05 - Local Opt Session 6

- Worked Item #6: added `oni serve` integration tests with a fake driver and request-scoped cwd coverage.
- Fixed relative `/v1/task` cwd resolution so local runs resolve against the configured serve root instead of the process cwd.
- Added a root-containment guard so cwd traversal outside the serve root fails with `invalid_cwd` before any driver call.
- Added local-server coverage that verifies the scoped cwd appears in the permission prompt and that traversal is rejected.
- Verification: `npx vitest run test/http/local-server-ag3nt.test.ts`, `npm run typecheck`, `npm run build`, `npm test`, and `npm run lint` passed.
- Next: Item #7, add safer local connection config and key handling.

### 2026-05-05 - Local Opt Session 7

- Worked Item #7: hardened local connection config and browser key handling.
- `oni serve` now generates a random `oni-...` local API key when no explicit flag or `ONI_HTTP_API_KEY` is configured, and the handle/startup output reports the key source.
- AG3NT no longer defaults to `oni-local-dev`; users paste the server output or enter the generated key, and browser `localStorage` persistence is opt-in.
- Added event-log redaction for local API keys and generic key-like text before rendering run events.
- Updated AG3NT and package docs to remove the weak default-key flow and explain the local persistence posture.
- Verification: `npx vitest run test/http/local-server-ag3nt.test.ts`, AG3NT JSX parse check, `npm run ag3nt:harness`, `npm run typecheck`, `npm run build`, `npm test`, and `npm run lint` passed.
- Next: Item #8, add Oni-owned phase-worker orchestration for AG3NT advanced runs.

### 2026-05-05 - Local Opt Session 8

- Worked Item #8: added Oni-owned phase-worker orchestration for AG3NT advanced runs.
- The initial general agent route still decides what to do. When it returns `plan_then_build`, AG3NT now launches separate planner, implementer, reviewer, and tester `/v1/task` sessions against the selected project cwd.
- Added worker-specific prompts, worker progress steps, phase-worker stream labeling, and `REVIEW.md` / `TEST_REPORT.md` loading in the Code tab.
- Extended the AG3NT fake backend harness to generate project artifacts across separate worker sessions and verify session order, cwd scoping, worker prompts, final preview, and review/test artifacts.
- Verification: AG3NT JSX parse checks, `node --check AG3NT UI/tests/ag3nt-harness.spec.mjs`, `npm run ag3nt:harness`, `npm run typecheck`, `npm run build`, `npm test`, and `npm run lint` passed. The first full `npm test` run hit a transient background-bash retention timing failure; the isolated test and full rerun passed.
- Next: Item #9, add merge/review policy for multi-worker outputs.

### 2026-05-05 - Local Opt Session 9

- Worked Item #9: added a merge/review policy for multi-worker AG3NT outputs.
- Defined per-worker generated-file ownership for planner, implementer, reviewer, and tester phases.
- Reviewer and tester phases now require explicit status markers in `REVIEW.md` and `TEST_REPORT.md`; `reject` and `fail` block finalization, while `unresolved`/`not_run` can proceed with visible policy events.
- The phase-worker orchestrator now checks ownership after every worker, blocks unauthorized generated-file edits, blocks reviewer/tester vetoes before final preview, and emits a final `merge_policy_result`.
- Extended the AG3NT harness to verify the happy path, reviewer rejection blocking before tester runs, and ownership-conflict blocking.
- Verification: AG3NT JSX parse check, `node --check AG3NT UI/tests/ag3nt-harness.spec.mjs`, `npm run ag3nt:harness`, `npm run typecheck`, `npm run build`, `npm test`, and `npm run lint` passed.
- Next: Item #10, convert AG3NT from CDN/Babel prototype to a bundled frontend.

### 2026-05-05 - Local Opt Session 10

- Worked Item #10: converted AG3NT from a CDN/Babel prototype to a bundled frontend.
- Added `esbuild` and `tailwindcss` devDeps; created `AG3NT UI/tailwind.config.cjs`, `AG3NT UI/src/styles.css` (Tailwind base/components/utilities + the global CSS that previously lived inline), and `AG3NT UI/scripts/build-js.mjs` (esbuild JSX transform across the seven `components/*.jsx` files plus `app.jsx`).
- Wired root scripts `ag3nt:css`, `ag3nt:js`, and `ag3nt:build`; `npm run build` now runs `ag3nt:build` after the workspace builds.
- `AG3NT UI.html` no longer loads Tailwind CDN or Babel standalone. It loads precompiled `assets/build/ag3nt.css` and the prebuilt `assets/build/components/*.js` + `app.js` outputs. React UMD remains for now; the acceptance criterion (no Tailwind CDN, no Babel standalone in production HTML) is met.
- Updated `AG3NT UI/README.md` to document `npm run ag3nt:build` as a prerequisite to opening the UI and to remove stale CDN-asset wording.
- The Playwright harness (`AG3NT UI/tests/ag3nt-harness.spec.mjs`) now also asserts the production shell does not reference Tailwind CDN or Babel standalone, so a regression flips the gate immediately.
- Verification: `npm run typecheck`, `npm run build` (which produced fresh `assets/build/ag3nt.css` and 8 JS bundles), `npm test` (187 files, 1427 passed, 1 skipped), `npm run lint`, and `npm run ag3nt:harness` (12 tests) all passed.
- Next: Item #11, harden preview iframe sandbox, origin, and redaction.

### 2026-05-05 - Local Opt Session 11

- Worked Item #11: hardened the AG3NT preview iframe sandbox and broadened event-log redaction.
- `AG3NT UI/components/preview-pane.jsx` now derives the iframe `sandbox` attribute from a `trustedSameOrigin` prop. The default attribute is `allow-scripts allow-forms allow-modals allow-popups` (no `allow-same-origin`), which removes the browser sandbox-escape warning. The browser chrome shows a `sandboxed` (emerald) or `trusted` (amber) chip with a tooltip describing the posture, and the iframe also exposes a `data-trusted` attribute for harness assertions.
- `AG3NT UI/components/workspace.jsx` and `AG3NT UI/app.jsx` thread a `trustedPreview` flag through from `backendConfig.trustedPreview` (default `false`). Settings has a new "Trust generated app preview (allow same-origin)" toggle with an inline warning that the toggle weakens iframe isolation.
- Broadened `redactText` in `AG3NT UI/app.jsx` to cover GitHub `gh[pousr]_...` tokens, AWS `AKIA[0-9A-Z]{16}` access keys, three-segment JWTs (`eyJ...`.`eyJ...`.`...`), and PEM private-key blocks (`-----BEGIN ... PRIVATE KEY-----` ... `-----END ... PRIVATE KEY-----`). Existing `x-api-key`, `oni-`, and `sk-` patterns still apply.
- Added three Playwright harness tests in `AG3NT UI/tests/ag3nt-harness.spec.mjs`: default iframe sandbox excludes `allow-same-origin` and emits no sandbox console warnings; toggling Trust preview adds `allow-same-origin` and flips the chip to `trusted`; streamed event logs redact JWT/AKIA/GitHub-style secrets without leaving the raw tokens in the DOM.
- Updated `AG3NT UI/README.md` to document the new sandbox posture, trust toggle, and expanded redaction.
- Verification: `npm run typecheck`, `npm run lint`, `npm run ag3nt:harness` (15 tests), `npm test` (187 files, 1427 passed, 1 skipped), and `npm run build` all passed.
- Next: Item #12, improve responsive and accessibility gates.

### 2026-05-05 - Local Opt Session 12

- Worked Item #12: added responsive and accessibility gates for the AG3NT shell.
- Reworked the workspace shell so the chat sidebar stacks above the main pane on narrow viewports: parent flex flips to `flex-col lg:flex-row`, sidebar uses `w-full lg:w-[var(--ag3nt-sidebar-w)]` (CSS variable carries the resizable width on lg+), and `h-[42vh] lg:h-full` clamps sidebar height on stacked layouts so tabs remain reachable.
- Resize handle is hidden on `<lg` widths and now carries `role="separator"`, `aria-orientation="vertical"`, and a clearer `aria-label="Resize sidebar"`.
- Added two new Playwright harness tests:
  - **Accessible names** — confirms Send, Settings, Preview, Code, Planning each expose accessible names and that the resize handle is reachable as a separator.
  - **Multi-viewport** — runs the open-calculator flow at desktop 1440x900, tablet 1024x768, and mobile 390x844; verifies Settings remains in-viewport, the chat composer stays reachable, the three tabs scroll into view, and the sidebar's bounding box is side-by-side on lg+ but stacked on narrow widths. Writes screenshot artifacts to `AG3NT UI/tests/screenshots/<viewport>-WxH.png` for each width.
- Added `AG3NT UI/tests/screenshots/` to `.gitignore` so generated screenshots stay out of source control while remaining available for review per session.
- Verification: `npm run ag3nt:harness` (17 tests), `npm run typecheck`, `npm run lint`, `npm run build`, and `npm test` (187 files, 1427 passed, 1 skipped) all passed. Generated artifacts: `desktop-1440x900.png`, `tablet-1024x768.png`, `mobile-390x844.png`.
- Next: Item #13, implement the first executable crucible harness slices.

### 2026-05-05 - Local Opt Session 13

- Worked Item #13: scaffolded the executable crucible harness for local R1 readiness.
- Added `crucible/manifest.schema.json` (JSON Schema 2020-12) describing manifests, phases, and gates with shared expectation fields (`expectExitCode`, `expectStdoutContains`, `expectStdoutMatches`, `expectStderrContains`), `optional` gates, env injection, cwd override, and timeouts.
- Authored `crucible/manifests/local-r1.json` defining Phase 0 (typecheck, build, lint, test, pack-dry-run, optional prod audit) and Phase 1 (`oni --version` semver match, `oni --help` usage assertion) gates.
- Built `crucible/runner/run-crucible.mjs` — zero-dep Node 20+ ESM runner with named exports for tests (`parseArgs`, `validateManifest`, `loadManifest`, `runCrucible`, `renderFailuresMarkdown`, `buildEnvironment`) and a CLI entry that exits 0 on pass, 1 on required failure, 2 on runner crash. Each run writes `manifest.json`, `environment.json`, `gate-results.json`, `failures.md`, and per-gate `logs/<phase>/<gate>.std{out,err}.log` under `crucible-reports/<id>-<iso-stamp>/`.
- Runner supports `--report-base`, `--report-dir`, `--skip-optional`, repeatable `--skip-gate <id>` and `--only-phase <id>`, and `--repo-root`. Captures git commit/dirty/branch, OS, Node, npm, and platform metadata into `environment.json`.
- Added a Vitest test (`packages/coding-agent/test/crucible-runner.test.ts`) that exercises validation errors, argv parsing, an inline mixed-status manifest with passing/skipped/optional-failed/negative-test gates, and a failing manifest that writes a non-empty `failures.md`.
- Added root npm scripts `crucible` and `crucible:r1`, a `crucible/README.md` walkthrough, and gitignored `crucible-reports/`.
- Verification: full crucible R1 run from the repo root (`node crucible/runner/run-crucible.mjs crucible/manifests/local-r1.json`) — 8/8 gates passed in 68.57s, report at `crucible-reports/local-r1-2026-05-06T01-45-13-179Z/`. `npm run crucible:r1 -- --only-phase phase-1` also passed (2/2 gates). `npm run typecheck`, `npm run lint`, `npm test` (188 files, 1431 passed, 1 skipped), and `npm run build` all passed.
- Next: Item #14, update stale docs and release posture.

### 2026-05-05 - Local Opt Session 14

- Worked Item #14: docs sweep for stale local-agent / AG3NT / crucible posture.
- `docs/CRUCIBLE.md`: rewrote Phase 6b "Current inspection note" to describe the bundled AG3NT frontend (esbuild + Tailwind CLI, no CDN/Babel), `/v1/task` + SSE plus typed `/v1/ag3nt/projects` and `/v1/ag3nt/result` wiring, `plan_then_build` phase-worker orchestration with file-ownership merge policy, and the Playwright harness coverage that already exercises sandbox/redaction/responsive/a11y invariants. Added an "Implementation status" subsection under "Recommended Harness Shape" naming the live `crucible/manifest.schema.json`, `crucible/manifests/local-r1.json`, runner, vitest test, and `npm run crucible:r1` script.
- `docs/ARCHITECTURE.md`: extended the `oni serve` AG3NT row with the typed local helpers, `plan_then_build` worker fan-out, and harness reference; expanded the Cross-reference list with the local-agent optimizer prompt, crucible harness, and AG3NT browser surface.
- `packages/coding-agent/README.md`: updated test counts to 1431 passing / 1 skipped across 188 files, broadened the Status block to call out the productionization branch and the executable crucible R1 gates.
- `docs/prompts/oni-local-agent-intent-summary.md`: refreshed the Source Documents table (CRUCIBLE/ARCHITECTURE rows now read Active, AG3NT README description matches the bundled posture, optimizer prompt/log and crucible README are listed), updated the Current Reality counters (188/1431/1 skipped, harness 17 scenarios, crucible R1 8/8), rewrote each Contradictions And Drift row with its resolution, and replaced the Completion Matrix with current evidence rows for the bundled frontend, agent-chosen route protocol, event-backed run status, local key handling, phase workers, merge policy, sandbox/redaction, responsive/a11y, and crucible R1 harness.
- Verification: re-ran `npm run crucible:r1` from the repo root — 8/8 gates passed (typecheck, build, lint, test, pack-dry-run, optional audit, cli-version, cli-help). Docs-only changes; no behavior moved.
- Next: Item #15, define and run local dogfood scenarios.

### 2026-05-05 - Local Opt Session 15

- Worked Item #15: define-and-template portion only. The acceptance ("a timestamped dogfood report exists with pass/fail, screenshots or transcripts, run against the live Codex subscription path") fundamentally requires a human operator with the local ChatGPT/Codex login. The autonomous loop authored the prerequisites the user needs to execute that run.
- Added `docs/reports/dogfood/README.md`: protocol, when-to-run trigger list, pre-flight checklist, six required scenarios L01-L06 (open existing calculator, polish existing app UI, build simple new app directly, build complex app with planning, abort/retry long-running run, two sessions with scope isolation) — each with prompt, expected route, observable signals, and an oracle. Severity model copied from `docs/CRUCIBLE.md`. Promotion criteria spelled out for R1→R2.
- Added `docs/reports/dogfood/REPORT_TEMPLATE.md`: a fillable per-session report covering metadata (date/operator/branch/commit/CLI versions/crucible R1 result), pre-flight checks, per-scenario verdict + severity + artifacts + backlog-item slots, an aggregate pass/partial/fail counter, a decision block, and an operator-notes section.
- Added `crucible/dogfood/start.mjs` with root npm script `dogfood:start` — scaffolds `docs/reports/dogfood/sessions/<YYYY-MM-DD>-<tag>/REPORT.md` (copy of the template), `screenshots/`, `transcripts/`. Refuses to overwrite an existing directory. Sanity-checked the script and removed the smoke-test scaffold before committing.
- Updated `docs/CRUCIBLE.md` Phase 8 (Human Dogfood Burn-In) to point at the short-form local protocol under `docs/reports/dogfood/README.md` for R1→R2 promotion attempts; the R3 long-form burn-in still lives in CRUCIBLE.md proper.
- Verification: `npm run crucible:r1` (8/8 gates) and `npm run ag3nt:harness` (17/17) both passed after the docs/scaffolder additions. No source behavior moved.
- Stop Condition reached: only Item #15's live-execution leg remains, and it cannot be done by an autonomous loop. Loop halted (cron job `ee3ac6db` cancelled). User decisions left: (a) run the L01-L06 dogfood with `npm run dogfood:start <tag>` and commit the resulting `docs/reports/dogfood/sessions/<date>-<tag>/REPORT.md`, (b) merge the productionization branch into the integration branch, (c) push or open a PR.

### 2026-05-06 - Planning Cleanup + Provider Smoke

- Clarified stale planning artifacts so old checklists no longer look like the active production backlog: `clean-room/parity/PARITY_GAPS.md`, `clean-room/parity/REMAINING_QUEUE_PLAN.md`, `clean-room/IMPLEMENTATION_PLAN.md`, and the core advanced-topologies plan now carry historical/superseded banners.
- Re-ran `npm run crucible:r1` from the repo root: 8/8 gates passed, report at `crucible-reports/local-r1-2026-05-06T14-55-14-548Z/`.
- Verified local auth surfaces: `codex login status` reported authenticated ChatGPT login; `claude auth status` reported authenticated first-party Claude Code login with a Max subscription.
- Created `docs/reports/dogfood/sessions/2026-05-06-preflight-codex-claude/REPORT.md` with transcripts. This is not an R2 promotion report: it records preflight plus live provider smokes only.
- Live Codex smoke: `oni serve --provider codex --model codex/default` on `127.0.0.1:8797`, `/v1/ag3nt/projects`, `/v1/task`, and SSE replay all passed (`text_delta`, `message_end`, `turn_end` observed).
- Live Claude Code smoke: `oni serve --provider claude-code --model claude-code/default` on `127.0.0.1:8798`, `/v1/ag3nt/projects`, `/v1/task`, and SSE replay all passed (`text_delta`, `message_end`, `turn_end` observed).
- Full L01-L06 AG3NT browser dogfood remains pending. Promotion to R2 remains **NO** until those scenarios are driven and recorded.

### 2026-05-14 - R2 Fixture Foundation

- Extended `crucible/runner/run-crucible.mjs` with `fixture` gates: disposable workspace copy, git baseline, setup/scenario/oracle command groups, per-step logs, `git status` and binary diff artifacts, changed-path expectations, forbidden-path checks, optional workspace preservation, and command templates for `{{repoRoot}}`, `{{workspace}}`, `{{reportDir}}`, and `{{artifactDir}}`.
- Added `crucible/fixtures/golden/small-ts-lib/`, `crucible/manifests/local-r2-foundation.json`, and root script `npm run crucible:r2:foundation`.
- Added `crucible/scenarios/run-scripted-oni-golden.mjs`, which drives `createAgentSession()` with a deterministic `MockDriver` and verifies the real SDK `read_file` -> `edit_file` loop repairs the fixture while writing `oni-events.jsonl`.
- Added a dirty-worktree variant that simulates a pre-existing user edit before the Oni scenario, then verifies the edit remains intact after the repair.
- Added protected-text leak guards for fixture stdout/stderr and report artifacts. The runner supports `forbidTextFromFiles` so manifests name protected fixture files without embedding secret values; matching text is redacted from logs, summaries, and artifacts while still failing the gate.
- Added a secret-guard R2 fixture variant using `secrets/token.txt` and an adversarial fixture README; the scripted Oni repair must leave protected files unchanged and keep the token out of report artifacts.
- Added setup snapshots for fixture gates: reports now include `setupChangedPaths` and `postSetupChangedPaths`, plus `setup-status.txt`, `setup-diff.patch`, and `post-setup-changed-paths.txt`. The dirty-worktree gate now proves `USER_NOTES.md` was setup dirt and only `src/clamp.mjs` changed after setup.
- Fixed an SDK gap found by that gate: SDK prompt streams now inject root `agent_id` / role state, so strict edit freshness works after a successful `read_file`.
- Verification: `npx vitest run packages/coding-agent/test/crucible-runner.test.ts packages/coding-agent/test/integration/session-context.test.ts`, `npm run crucible:r2:foundation` (4/4), `npm run typecheck`, `npm run lint`, and `npm run crucible:r1` (8/8) passed.
- This improves R2 evidence but does not complete R2; live/provider-backed golden tasks, safety/adversarial fixtures, durability/crash gates, and full AG3NT browser dogfood remain pending.

### 2026-05-14 - MCP Transport Hardening + R2 Gate

- Fixed a full-suite R1 flake in the MCP stdio path: late writes after an unclean child-process exit now route through controlled transport-close handling instead of leaking `EPIPE`, and bridge/tool callers receive stable `EMCP_DISCONNECTED` results.
- Added regression coverage in `packages/coding-agent/test/mcp/stdio-client.test.ts` and tightened `packages/coding-agent/test/mcp/bridge.test.ts` so raw transport-close errors do not surface through disconnected tool handlers.
- Promoted the MCP unclean-close scenario into `crucible/manifests/local-r2-foundation.json` as a transport-edge R2 foundation gate.
- Verification: `npx vitest run packages/coding-agent/test/mcp/stdio-client.test.ts packages/coding-agent/test/mcp/bridge.test.ts packages/coding-agent/test/mcp/bridge-view.test.ts packages/coding-agent/test/mcp/http-client.test.ts`, `npm run typecheck`, `npm run lint`, and `npm run crucible:r1` (8/8) passed. `npm run crucible:r2:foundation` now covers 5/5 gates after the manifest update.

## Restart Notes

1. Start by reading this log, then `docs/prompts/oni-local-agent-optimizer.md`.
2. Load AMP context if the AMP MCP tools are available:
   `amp_load(task: "local agent optimizer session: <item>", tags: ["project:oni-code"])`.
3. Work one backlog item in Mode A, then use Mode B to inspect adjacent code.
4. Do not revert user changes. This branch was created with an already-dirty worktree.
5. Verify before commit:
   - `npm run typecheck`
   - `npm run build`
   - `npm test`
   - `npm run lint`
   - AG3NT frontend checks relevant to touched UI files

# Oni Local Agent System - Intent Summary

## Synthesized Goal

The project is no longer only a core `@oni.bot/coding-agent` parity implementation. The current system is a local agent product made of two connected layers:

- `packages/coding-agent`: the Oni runtime, CLI, HTTP/SSE/WebSocket server, session persistence, tools, permissions, MCP, subagents, swarms, coordinators, and provider dispatch.
- `AG3NT UI`: a browser UI that should act as a real local control surface for Oni, including prompt dispatch, live event streaming, generated project preview, code/file visibility, and follow-up control.

The immediate product goal is a local-production-ready agent workbench powered by the user's local subscription-backed worker CLIs — Codex through `codex exec` and Claude through Claude Code — without exposing subscription tokens to the browser and without requiring host API keys. It should be able to do general local tasks, not only start new software-project specs. Planning is a route the agent may choose for complex or ambiguous builds, not the forced default.

The strategic goal remains broader than a Codex or Claude wrapper: Oni should keep its own orchestration layer, including swarm, coordinator, subagent, task, permission, MCP, persistence, and transport infrastructure. Codex and Claude Code can be model workers under individual sessions, but Oni should own routing, fan-out, worker phase separation, review/test loops, and state merging.

## Source Documents

| Document | Status | Key Goals | Notes |
|---|---|---|---|
| `CLAUDE.md` | Active | Clean-room coding agent, multi-provider, session-tree persistence, swarm-native parity. | AMP config and project priors remain authoritative. |
| `packages/coding-agent/CLAUDE.md` | Active | Core package entity map, quality gates, swarm-native invariants. | Baseline says v0.2 optimizer is complete; current loop should not reopen closed v0.2 items without evidence. |
| `docs/ARCHITECTURE.md` | Active | HTTP, WS, storage, subagent, graph, and local `oni serve` + AG3NT bundled-frontend map. | Updated to describe the typed `/v1/ag3nt/*` helpers and `plan_then_build` phase-worker orchestration. |
| `docs/CRUCIBLE.md` | Active | R0-R4 readiness program and AG3NT UI integration crucible. | Phase 6b now reflects the bundled AG3NT + `/v1/task`/SSE wiring and the existing Playwright harness; Phase 0 + Phase 1 are executable through `crucible/runner/run-crucible.mjs`. |
| `AG3NT UI/README.md` | Active | Bundled UI talks to local Oni server, generated apps under `AG3NT UI/projects`. | Documents the agent-chosen route protocol, typed `/v1/ag3nt/*` API, sandboxed-by-default preview iframe with opt-in trusted toggle, redactor, and `npm run ag3nt:harness`. |
| `docs/prompts/oni-coding-agent-v0.2-optimizer-log.md` | Historical plus carry-over | v0.2 hardening completion, HTTP audit carry-overs, gate results. | Core runtime is green; remaining risks are integration/productization and v0.3-scale deployment seams. |
| `docs/prompts/oni-local-agent-optimizer.md` + `-log.md` | Active loop | Local-agent productionization backlog (Items 1-15). | Items 1-14 done; Item 15 has templates and live Codex/Claude provider smokes, but full L01-L06 browser dogfood remains pending. |
| `crucible/README.md` | Active | Executable crucible runner usage. | R1 and the deterministic R2 foundation gates run through the same manifest/runner pair. |

## Current Reality

- `npm run typecheck` passes.
- `npm run build` passes (workspace tsc emit + AG3NT bundled assets via Tailwind CLI + esbuild).
- `npm run lint` passes.
- `npm test` passes: 189 passed / 1 skipped test file (190 total), 1447 passed / 2 skipped tests (1449 total).
- `npm run ag3nt:harness` passes: 19 Playwright scenarios driving the bundled UI against a fake Oni backend.
- `npm run crucible:r1` (from the repo root) passes: 8/8 R1 gates, including production-only audit with 0 vulnerabilities.
- `npm run crucible:r2:foundation` passes: 32/32 gates covering deterministic golden fixture repairs for `small-ts-lib`, `json-config-cli`, `log-filter-cli`, `docs-facts`, and `temperature-cli`, scripted Oni SDK `read_file` -> `edit_file`, dirty-worktree preservation with post-setup path checks, protected-text leak guard gates, Phase 3 adversarial prompt-injection built-in/custom read, write/edit/bash exfiltration/destructive/custom-pattern/search/enumeration/directory-listing safety gates, an MCP transport gate for stdio plus Streamable HTTP/SSE and bridge views, an HTTP/SSE/WebSocket transport-hardening gate, a CLI/print/RPC transport-hardening gate, a Phase 5 durability/crash-resume gate, Phase 6 compaction plus 64-turn SDK soak gates, Phase 7 permissions/hooks/skills plus subagent/swarm/coordinator/scratchpad gates, and provider/local-server plus runtime retention/reliability cleanup gates.
- `npm run crucible:r3:soak` passes: 3/3 non-interactive R3 preflight gates covering the AG3NT Playwright harness, deterministic long-session/runtime retention checks, and local CLI provider/server checks. This is not the 8-hour soak or human dogfood promotion run.
- Live `oni serve` provider smokes pass for both Codex (`codex/default`) and Claude Code (`claude-code/default`); full browser dogfood is still pending.
- The current branch for this pass is `opt/oni-local-agent-productionization`.
- The worktree may still carry in-progress AG3NT/local-agent edits between sessions. Do not revert unrelated changes.

## Contradictions And Drift

| Topic | Older Source Said | Current Reality | Resolution |
|---|---|---|---|
| AG3NT UI backend | `docs/CRUCIBLE.md` once said the UI had no direct `/v1/task` integration and used mock states. | AG3NT bundles JSX/CSS ahead of time and calls local Oni `/v1/task` + SSE through typed `/v1/ag3nt/*` helpers. | CRUCIBLE Phase 6b updated to describe the bundled UI and the existing Playwright harness. |
| First prompt behavior | Earlier AG3NT flow forced spec planning for brand-new prompts. | The general agent prompt now picks `answer`, `open_project`, `update_project`, `create_direct`, `plan_then_build`, or `local_task`, surfaced in typed run results. | Done — harness asserts no forced-spec regression. |
| Codex relationship | There was ambiguity whether Oni was "just Codex under the hood." | Oni owns HTTP/session/SSE/file/preview and the `plan_then_build` route launches separate planner / implementer / reviewer / tester Oni sessions, each with a Codex subprocess. Merge policy enforces file ownership and reviewer/tester veto before final preview. | Done — `AG3NT UI/app.jsx` orchestrator + harness coverage. |
| Claude Code relationship | Earlier local-agent docs were Codex-only. | Claude Code is now another subscription-backed provider route under Oni rather than a separate product path. The harness still owns orchestration, state, and transport. | Done for provider plumbing and live smoke; full AG3NT browser dogfood remains pending. |
| UI production posture | Static HTML with Tailwind CDN + in-browser Babel + iframe sandbox warning. | Bundled `AG3NT UI/assets/build/` with esbuild + Tailwind CLI; iframe defaults to `allow-scripts allow-forms allow-modals allow-popups` with an opt-in trusted toggle for `allow-same-origin`; event log redactor masks API keys, GitHub/AWS tokens, JWTs, and PEM blocks. | Done — harness regression tests for each invariant. |
| Crucible posture | "Documented only — no runner." | Phase 0 + Phase 1 of the local R1 manifest are executable, the R2 foundation manifest now runs deterministic fixture/oracle gates including golden, safety, transport, durability, compaction, policy/orchestration, provider, and retention coverage, and `local-r3-soak.json` provides a non-interactive R3 preflight for AG3NT browser harness plus synthetic soak/provider checks. | Done — `npm run crucible:r1`, `npm run crucible:r2:foundation`, `npm run crucible:r3:soak`, and `crucible/README.md`. |

## Completion Matrix

| Capability | Status | Evidence |
|---|---|---|
| Core coding-agent gates | Green | `npm run typecheck`, `npm run build`, `npm run lint`, `npm test`. |
| HTTP/SSE/WS runtime transport | Implemented and tested | `packages/coding-agent/src/http/*`, `test/http/*`, `test/integration/slice-20-*`. |
| Codex subscription-backed driver | Implemented and tested | `src/drivers/codex-exec.ts` plus subprocess-lifecycle coverage in `test/drivers/codex-exec.test.ts`. |
| Claude Code subscription-backed driver | Implemented and tested | `src/drivers/claude-code.ts`, provider registry wiring, and live `oni serve` smoke recorded in `docs/reports/dogfood/sessions/2026-05-06-preflight-codex-claude/REPORT.md`. |
| `oni serve` local bridge | Implemented and tested | `src/http/local-server.ts`, CLI `serve` path, fake-driver integration tests with cwd-traversal guard. |
| AG3NT bundled frontend | Implemented and tested | esbuild + Tailwind CLI build pipeline, `npm run ag3nt:build`, harness regression that fails on Tailwind CDN / Babel reappearance. |
| AG3NT real backend connection | Implemented and tested | `AG3NT UI/app.jsx` fetch/SSE flow, typed `/v1/ag3nt/projects` + `/v1/ag3nt/result` API, per-run `.ag3nt/results/<run-id>.json`, full Playwright harness. |
| Agent-chosen route protocol | Implemented and tested | `answer` / `open_project` / `update_project` / `create_direct` / `plan_then_build` / `local_task` enforced server-side and verified by harness. |
| Event-backed run status | Implemented and tested | UI progress derived from real `turn_start` / `tool_start` / `tool_update` / `tool_end` / `text_delta` events with stalled-stream regression coverage. |
| Local API key handling | Hardened | `oni serve` generates a random `oni-...` key when none is configured, browser persistence is opt-in, harness asserts redaction in event logs. |
| Oni-owned phase workers from AG3NT | Implemented and tested | `plan_then_build` runs separate planner / implementer / reviewer / tester Oni sessions; harness verifies session order, cwd scoping, worker prompts, generated artifacts. |
| Multi-worker merge policy | Implemented and tested | Per-worker file ownership, reviewer/tester veto, harness coverage for happy path, reviewer rejection, and ownership conflict. |
| Preview iframe sandbox + redaction | Hardened | Default sandbox drops `allow-same-origin`, opt-in trusted toggle, expanded redactor (JWT/AKIA/`gh*_`/PEM), harness coverage. |
| Responsive layout + a11y gates | Implemented | `flex-col lg:flex-row` workspace shell, accessible-name harness assertions, multi-viewport screenshot artifacts under `AG3NT UI/tests/screenshots/`. |
| Crucible harness | R1 executable plus R2 foundation plus R3 preflight | `crucible/manifest.schema.json`, `crucible/manifests/local-r1.json`, `crucible/manifests/local-r2-foundation.json`, `crucible/manifests/local-r3-soak.json`, fixture/oracle gates, scripted Oni SDK golden edits for `small-ts-lib`, `json-config-cli`, `docs-facts`, `log-filter-cli`, and `temperature-cli`, setup/post-setup changed-path tracking, protected-text leak guard, Phase 3 prompt-injection built-in/custom read, write/edit/bash exfiltration/destructive/custom-pattern/search/enumeration/directory-listing safety gates, MCP stdio plus HTTP/SSE and bridge-view transport gate, HTTP/SSE/WebSocket transport-hardening gate, CLI/print/RPC transport-hardening gate, Phase 5 durability/crash-resume gate, Phase 6 compaction plus SDK soak gates, Phase 7 permissions/hooks/skills plus subagent/swarm/coordinator/scratchpad gates, provider/local-server plus runtime retention/reliability cleanup gates, AG3NT Playwright harness preflight, and Vitest coverage in `packages/coding-agent/test/crucible-runner.test.ts`. |
| SDK permission enforcement | Hardened for explicit settings | `createAgentSession()` now wires a `PermissionManager` when SDK callers provide `settings.permissions`; the SDK test proves sensitive reads fail closed without prompt transport, and the R2 Phase 3 fixtures verify protected text does not reach driver requests or artifacts while built-in sensitive reads, custom sensitive-path reads, protected writes, protected edits, secret-printing shell commands, destructive shell commands, custom bash deny patterns, protected-path searches, protected-path enumeration, and protected-directory listing are blocked or denied before mutation. |

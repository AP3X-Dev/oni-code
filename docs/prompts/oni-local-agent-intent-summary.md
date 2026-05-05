# Oni Local Agent System - Intent Summary

## Synthesized Goal

The project is no longer only a core `@oni.bot/coding-agent` parity implementation. The current system is a local agent product made of two connected layers:

- `packages/coding-agent`: the Oni runtime, CLI, HTTP/SSE/WebSocket server, session persistence, tools, permissions, MCP, subagents, swarms, coordinators, and provider dispatch.
- `AG3NT UI`: a browser UI that should act as a real local control surface for Oni, including prompt dispatch, live event streaming, generated project preview, code/file visibility, and follow-up control.

The immediate product goal is a local-production-ready agent workbench powered by the user's local Codex/OpenAI subscription login through `codex exec`, without exposing subscription tokens to the browser and without requiring OpenAI API keys. It should be able to do general local tasks, not only start new software-project specs. Planning is a route the agent may choose for complex or ambiguous builds, not the forced default.

The strategic goal remains broader than a Codex wrapper: Oni should keep its own orchestration layer, including swarm, coordinator, subagent, task, permission, MCP, persistence, and transport infrastructure. Codex can be the model worker under individual sessions, but Oni should own routing, fan-out, worker phase separation, review/test loops, and state merging.

## Source Documents

| Document | Status | Key Goals | Notes |
|---|---|---|---|
| `CLAUDE.md` | Active | Clean-room coding agent, multi-provider, session-tree persistence, swarm-native parity. | AMP config and project priors remain authoritative. |
| `packages/coding-agent/CLAUDE.md` | Active | Core package entity map, quality gates, swarm-native invariants. | Baseline says v0.2 optimizer is complete; current loop should not reopen closed v0.2 items without evidence. |
| `docs/ARCHITECTURE.md` | Mostly active | HTTP, WS, storage, subagent, graph, and local `oni serve` map. | Already updated to mention Codex-backed local AG3NT bridge. |
| `docs/CRUCIBLE.md` | Partly stale | R0-R4 readiness program and AG3NT UI integration crucible. | Its Phase 6b still describes AG3NT as mock-only/no direct fetch, which was true before the recent UI bridge work and now needs revision. |
| `AG3NT UI/README.md` | Active but prototype-grade | Static UI talks to local Oni server, generated apps under `AG3NT UI/projects`. | Describes new general agent-run behavior and AG3NT_RESULT handoff. |
| `docs/prompts/oni-coding-agent-v0.2-optimizer-log.md` | Historical plus carry-over | v0.2 hardening completion, HTTP audit carry-overs, gate results. | Core runtime is green; remaining risks are integration/productization and v0.3-scale deployment seams. |

## Current Reality

- `npm run typecheck` passes.
- `npm run build` passes.
- `npm run lint` passes.
- `npm test` passes: 185 test files, 1411 tests, 2 skipped.
- AG3NT JSX parse checks pass through esbuild.
- The current branch for this pass is `opt/oni-local-agent-productionization`.
- The worktree is dirty from active local-agent/UI development. Do not revert unrelated changes.

## Contradictions And Drift

| Topic | Older Source Says | Current Reality | Resolution |
|---|---|---|---|
| AG3NT UI backend | `docs/CRUCIBLE.md` says UI has no direct `/v1/task` integration and uses mock states. | AG3NT now calls local Oni `/v1/task` and streams `/v1/session/:id/events`, but still has prototype build/runtime issues. | Update crucible wording and add executable UI integration tests. |
| First prompt behavior | Earlier AG3NT flow forced spec planning for brand-new prompts. | User clarified local agent must decide open/inspect/update/plan/build/answer. | Optimizer must harden the new general agent-run route and remove forced project lifecycle assumptions. |
| Codex relationship | There was ambiguity whether Oni was "just Codex under the hood." | Current path uses Oni for HTTP/session/SSE/file display and Codex CLI as model worker; native Oni swarm/coordinator is not yet explicitly used by AG3NT runs. | Add backlog for Oni-owned phase workers/swarm orchestration above Codex subprocesses. |
| UI production posture | Static HTML can run in browser. | It uses Tailwind CDN, Babel standalone, no bundled app, no automated browser tests, and iframe sandbox has a known warning. | Productionize the UI as a real built frontend with testable client contract. |

## Completion Matrix

| Capability | Status | Evidence |
|---|---|---|
| Core coding-agent gates | Green | `npm run typecheck`, `npm run build`, `npm run lint`, `npm test`. |
| HTTP/SSE/WS runtime transport | Implemented and tested | `packages/coding-agent/src/http/*`, `test/http/*`, `test/integration/slice-20-*`. |
| Codex subscription-backed driver | Implemented, lightly tested | `src/drivers/codex-exec.ts`, `test/drivers/codex-exec.test.ts`. Needs live/subprocess hardening. |
| `oni serve` local bridge | Implemented | `src/http/local-server.ts`, CLI `serve` path. Needs local-server integration tests and lifecycle checks. |
| AG3NT real backend connection | Implemented but prototype-grade | `AG3NT UI/app.jsx` fetch/SSE flow. Needs automated browser and fake-backend tests. |
| Agent-chosen planning route | Implemented in prompt/UI only | General agent prompt and `AG3NT_RESULT.json` handoff. Needs contract tests and backend-owned route metadata. |
| Oni-owned swarm/fan-out from AG3NT | Not yet implemented | Native swarm/coordinator exists, but AG3NT path launches one Codex-backed session per run. |
| Crucible harness | Documented only | `docs/CRUCIBLE.md`; no executable `crucible/` harness yet. |
| Frontend production bundle | Not implemented | Tailwind CDN and Babel standalone warnings in browser console. |

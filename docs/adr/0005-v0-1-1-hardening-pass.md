# ADR 0005 — v0.1.1 hardening pass: wired vs deferred

**Status:** Accepted (optimizer loop sessions 1–15, 2026-04-12). Historical record of what the v0.1.1 pass fixed; all listed items still in place after the v0.2 parity campaign. The v0.2 optimizer loop at `docs/prompts/oni-coding-agent-v0.2-optimizer-log.md` tracks the successor pass.
**Progress log:** `docs/prompts/oni-coding-agent-optimizer-log.md`.
**Advisor-log references:** Decisions 31 (settings.system_prompt field), 32 (Pregel nextNodes restart).

## Context

After v0.1.0 hit "implementation complete" (all plan groups `[x]`, 485 tests green), a deep architectural audit surfaced **correctness bugs** beneath the test-green surface — live turns didn't consume user settings/skills, session entry trees weren't populated, RPC model/thinking controls no-ops, AbortSignal never reached the driver, multi-turn conversations didn't actually work. The v0.1.1 optimizer loop was created to fix these before any new feature work.

## Decision

Run one commit per session, one backlog item at a time, with TDD against the **live path** (not unit-mocked seams — those were the exact seams that hid the bugs). 16 total items landed across 15 sessions.

## What landed (v0.1.1)

**Block 0 — Correctness:** session context wiring (skills + settings); `settings.system_prompt.{override,append}` consumed by `buildSystemPrompt`; session entry tree populated by real turns with correct parent chain; multi-turn Pregel restart (`restartThreadForNextTurn`); RPC `set_model`/`set_thinking_level` propagate via state channels; `abort_bash` actually kills the shell; `withRetry` wired with observable `auto_retry_*` RPC events; AbortSignal threaded through runtime → llm-call → driver; CLI provider/auth flow works end-to-end via `resolveDriver`.

**Block 1 — Wiring:** `watchThemes()` mounted in App useEffect; `checkVersionAndWarn()` helper + cli.ts startup hook; `makeTimer()` / `ONI_TIMING` instrumenting `turn` / `llm_call` / `tool:<name>` phases.

**Block 2 — Perf:** System-prompt mtime cache.

**Block 3 — API-surface triage:** SDK `PromptOptions.images` / `streaming_behavior` marked NOT IMPLEMENTED with once-per-session runtime warnings.

**Block 4 — Cleanup/docs:** ESLint 13 → 0 warnings; ADRs (this file + 4 others).

## What's explicitly deferred to v1.1+

- **ExtensionHost runtime instantiation.** The class + API are implemented; no runtime path instantiates it, so subscribed lifecycle hooks never fire. Full wiring requires deciding when/how to surface extension errors, which hooks gate execution, and how the hot-loader interacts with the runtime's abort signal.
- **Tool-executor AbortSignal threading.** `abort_bash` (#4a) covers the one tool that has a cancellable path today. Other tools are fast enough that mid-call cancel isn't worth the plumbing.
- **Chokidar-backed invalidation for the system-prompt cache.** `fs.stat` fan-out is <1ms on local disk; a persistent watcher isn't worth the complexity yet.
- **Default HTTPS → npm-registry fetcher for `checkVersionAndWarn`.** Helper signature accepts `fetch`; cli.ts doesn't supply one. Real network call belongs in a follow-up alongside upgrade UX design.
- **Compaction-phase timer instrumentation.** Rare hot-path; two-branch return would complicate the patch. Additive later.
- **Settings-field `themes.watch` config.** `App`'s `themeWatchEnabled` prop default = `true` is enough for v0.1.1.

## Consequences

- v0.1.1 is shipping-ready: every advertised CLI/SDK/RPC surface either works or surfaces a runtime warning. Tests now assert live-path behavior, not mocked seams.
- Lint baseline is 0 warnings. Future sessions hold the line.
- 531 tests, all green. Integration tests live under `test/integration/`.

## Tests

The entire optimizer pass. Each commit in `opt/` branch carries its own integration test in `test/integration/` — the breadcrumbs of what was verified.

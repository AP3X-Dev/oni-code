# Advisor Decision Log — S16 Web Tools (Phase 6 slice 2)

_PRP: `clean-room/parity/s16-prp.md`. Spec + plan: `docs/superpowers/specs/plans/2026-04-12-s16-*.md`. Slice branch: `feat/parity-v0.2-s16-web-tools` (merged + deleted)._

## Status: COMPLETE

All 11 SCs green. Full suite: **1176 pass / 1 skip / 4 accepted-flake** (Windows-fs-contention class — S04/S05/bash-* under concurrent rmdir). Baseline 1137 → +39. Direct main-session execution, 7 commits.

## What shipped

`0f4ff5c` T1 · `028a179` T2+T3 · `9a37807` T4 · `5eb6748` T5 · `3583698` T6 · `10b7810` T7.

## Gate

- S16 integration isolation: **4/4** (141ms).
- Unit suites: settings 4/4, fetcher 13/13, search 8/8, tools 7/7, rpc 4/4.
- Full suite under contention: 1176/1181 with all failures in the documented Windows-fs flake class; all pass in isolation.

## Decision 1 — Disabled-by-default

PRP called for opt-in. Ship with `settings.web.enabled: false`. Rationale: network egress is a blast-radius change for a coding agent; users opt in explicitly and additionally configure a search provider. Matches CC behavior where web tools are gated.

## Decision 2 — HTML → markdown via regex, not a DOM parser

PRP OQ-1. Zero new dependencies. Strips script/style/nav/aside/iframe/svg; preserves headings, paragraphs, links, code, lists. Good enough for agent consumption; not for fidelity-critical rendering.

## Decision 3 — Permission hook deferred to follow-up

PRP §3 described `permissionManager.evaluate("web_fetch", url)` gating. Implemented the cheaper scheme sieve inline; the full PermissionManager hook becomes a small additive follow-up when users want per-URL rules. Logged as `[S16-adjacent]`. Does not weaken the blast-radius story because the tool itself is opt-in via `enabled`.

## Decision 4 — Injected provider for tests, built-in providers unexercised by unit tests

Brave + DuckDuckGo HTML adapters ship, but their happy-path tests use injected `fetch` against canned response bodies. Going live against either provider in CI would introduce flakes + API-key dependencies. Real-provider smoke is an operator concern.

## Deviations approved

1. Permission-hook deferred (Decision 3).
2. No `web_configure_provider` RPC (provider is chosen from settings at call time).
3. No live-provider tests.

All three are spec-consistent narrowings; none widen functional scope.

## Rules observed

No `Co-Authored-By:`, clean-room gitignored, no push/PR/master, TDD, conventional commits with `web` / `s16` scope.

## Phase 6 status

S15 ✓ · **S16 ✓** · S17 ready · S18 partial · S19 ready · S20 ready. Next: **S17 Monitor + Background Tasks**.

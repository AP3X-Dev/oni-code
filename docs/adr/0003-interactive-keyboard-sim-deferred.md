# ADR 0003 — Interactive-mode keyboard simulation tests deferred

**Status:** Accepted (v0.1.0 implementation loop, 2026-04-11). Active. Re-verified 2026-04-13 — v0.2 did not rework interactive-mode key handling; the Ink/vitest stub-stdin limitation still applies.
**Advisor-log reference:** Decision 28.
**COVERAGE rows:** "Double-Escape → settings action", "Ctrl+C double-tap → exit" (`clean-room/COVERAGE.md`).

## Context

The Ink TUI has handlers wired for the Double-Escape action and the Ctrl+C double-tap exit (see `src/modes/interactive/App.tsx`). The PRP acceptance for these rows asks for behavioral tests that drive keyboard input through the component and assert the action fires.

`ink-testing-library` provides a `stdin` PassThrough for simulating key presses, but on Windows under Vitest the key-parser in Ink needs specific terminal quirks that the stub stdin doesn't reproduce. 5 attempted tests failed inconsistently even with controlled inputs. Real-pty-based testing (e.g. `node-pty`) would work but adds a heavyweight native dep for this slice alone.

## Decision

Defer the behavioral tests. Ship with:
- Unit tests that assert the handler logic (Double-Escape state-machine + Ctrl+C time window) in isolation.
- Component-rendering snapshot tests that confirm the App renders the expected header/footer/chat/editor regions.

The actual key-delivery tests are tracked as a follow-up that will either land via a real-pty harness or when Ink's test transport gains better cross-platform support.

## Alternatives considered

- **Introduce `node-pty` as a dev dep.** Rejected this iteration — adds native compilation on Windows and multiple OS-specific quirks for one test slice.
- **Skip the tests silently.** Rejected — leaving `[x]` on a row with no passing test is lying to the COVERAGE doc. `[!]` signals "intentional divergence with rationale here."
- **Write brittle tests that pass on some machines.** Rejected — flaky tests erode trust in the whole suite.

## Consequences

- Manual verification is required when changing `App.useInput` handlers for these actions.
- If interactive-TUI regressions slip through, they're caught by users in dogfood, not CI.

## Tests

`test/modes/interactive.test.tsx` covers component rendering + the state machines via direct prop manipulation. The note at the bottom of that file documents the deferred tests explicitly.

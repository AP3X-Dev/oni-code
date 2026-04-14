# ADR 0002 — Keybinding registry has 60 IDs, not 42

**Status:** Accepted (v0.1.0 implementation loop, 2026-04-11). Active. Re-verified 2026-04-13 — v0.2 did not touch the keybinding registry.
**Advisor-log reference:** Decision 23 (and research appendix R1 in `clean-room/DESIGN_DOC.md`).
**COVERAGE row:** "42 IDs total" (`clean-room/COVERAGE.md`).

## Context

The PRP claims pi-mono has "42+" keybinding IDs. This number was carried verbatim into `clean-room/IMPROVEMENTS.md` (item A11) and targeted as the v1 parity surface. During implementation, a research subagent dispatched per `clean-room/RESEARCH_PROTOCOL.md` enumerated the actual pi registry and found **60 distinct IDs** (the "42" figure appears to count visible-in-docs bindings and omits internal ones). The full list was appended to `clean-room/DESIGN_DOC.md` §Research R1.

## Decision

Ship the full 60-ID registry. Users who rebind keys via `~/.oni/agent/keybindings.json` can reach any of them. The 18 "extras" over the PRP number are mostly low-level bindings (history navigation granularity, autocomplete-specific keys, thinking-level cycling) — omitting them would produce a TUI where some documented user-facing behaviors can't be customized.

## Alternatives considered

- **Ship only 42 IDs.** Rejected — would omit real bindings users expect to customize, and the "42" was itself a PRP inaccuracy rather than a design intent.
- **Ship 60 but mark 18 as "internal, not customizable."** Rejected — creates a two-tier model with no clean line separating the tiers. Simpler: all IDs customizable, legacy names migrated via `LEGACY_NAME_MIGRATIONS`.
- **Ship some subset based on frequency analysis.** Rejected — no data to justify a cut, and IDs are cheap.

## Consequences

- The keybindings registry exposes 60 IDs with documented defaults. `RESERVED_IDS` flags the small subset that extensions can't override (app-critical actions like Ctrl+C).
- `LEGACY_NAME_MIGRATIONS` maps old pi names to the new ones for settings-file compatibility.

## Tests

`test/keybindings.test.ts` — asserts registry size and covers merge-override semantics.

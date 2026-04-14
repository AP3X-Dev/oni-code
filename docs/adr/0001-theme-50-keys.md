# ADR 0001 — Theme schema enforces 50 keys, not 46

**Status:** Accepted (v0.1.0 implementation loop, 2026-04-11). Active. Re-verified against v0.2 state 2026-04-13 (parity-v0.2 campaign did not touch the theme schema); this ADR remains the canonical reference.
**Advisor-log reference:** Decision 7.
**COVERAGE row:** "46-color schema enforced (JSON schema validation)" (`clean-room/COVERAGE.md`).

## Context

The PRP called for a "46-color schema" for themes, matching pi-mono's declared column counts per group (core UI / content / markdown / diffs / syntax highlight / thinking levels / bash mode). Counting the actual color slots per group during implementation produced 50 distinct keys, not 46 — the PRP row tallies were slightly off relative to the pi schema we compatibly reproduced.

## Decision

Enforce a 50-key schema. The extra 4 keys vs the PRP number are real fields that need values for the terminal renderer to produce coherent output; refusing them or folding them into other groups would regress rendering fidelity.

## Alternatives considered

- **Drop 4 keys to hit the PRP's "46" target.** Rejected — would leave concrete rendering paths (e.g. diff lines, thinking-level tints) using fallback defaults that don't match the authored theme.
- **Keep 46 in schema + 4 internal derived values.** Rejected — authors of custom themes would hit surprising "why can't I override this" moments.
- **Skip schema validation.** Rejected — D8/D9 pattern is to hard-fail on malformed inputs at boundaries, not silently accept.

## Consequences

- Custom `~/.oni/agent/themes/*.json` files must declare all 50 keys. The error message when one is missing lists the missing keys.
- The PRP text is slightly misleading here; this ADR is the canonical reference for the actual shape. If the PRP is ever re-released, update the count.

## Tests

`test/themes/load.test.ts` — schema-validation test exercises the 50-key requirement.

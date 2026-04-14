# Architecture Decision Records — `@oni.bot/coding-agent`

Short records of decisions that diverge from the PRP but are intentional. Each ADR documents the decision, the alternatives considered, the affected COVERAGE.md rows (marked `[!]`), and a pointer back to the advisor log entry that surfaced the decision.

| ADR | Title | Affected COVERAGE rows |
|-----|-------|-----------------------|
| [0001](./0001-theme-50-keys.md) | Theme schema enforces 50 keys, not 46 | "46-color schema enforced" |
| [0002](./0002-keybinding-60-ids.md) | Keybinding registry has 60 IDs, not 42 | "42 IDs total" |
| [0003](./0003-interactive-keyboard-sim-deferred.md) | Interactive keyboard-sim tests deferred | Double-Escape + Ctrl+C double-tap behavioral tests |
| [0004](./0004-image-support-refusal.md) | Image inputs refused (not silently accepted) | "Image magic-byte detection → refuse in v1" |
| [0005](./0005-v0-1-1-hardening-pass.md) | v0.1.1 optimizer pass: what was wired, what was deferred | Block 0/1/2/3/4 from the optimizer |
| [0006](./0006-runtime-internals-pattern.md) | Runtime-internals typed view (`_internals()` / `_internalsMut()`) | v0.2 refactor pattern — accepted long-term (per ADR 0007) |
| [0007](./0007-service-extraction-deferred.md) | AgentRuntime service extraction deferred | Opt backlog #14 — deferred indefinitely; gate on concrete driver |

## Why records?

The PRP captures the intended design, but some decisions were made at implementation time where the PRP was ambiguous or wrong. Without these ADRs, future maintainers reading `COVERAGE.md` would see `[!]` rows and have no idea why the numbers don't match. The advisor log has longer prose narratives; these ADRs are the short, searchable reference.

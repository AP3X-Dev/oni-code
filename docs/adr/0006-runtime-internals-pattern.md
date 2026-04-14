# ADR 0006 — Runtime-internals typed view (`_internals()` / `_internalsMut()`)

**Status:** Accepted (v0.2 refactor 2026-04-13, commits `8169921`..`e1d33e6`). Active. Originally framed as transitional pending backlog #14; ADR 0007 (2026-04-14) defers #14 indefinitely, making the `_internals()` boundary the accepted long-term pattern until a concrete service-extraction driver surfaces.
**Refactor plan:** `clean-room/parity/runtime-internals-refactor-prp.md` (gitignored).
**Affected modules:** `src/runtime.ts`, `src/runtime-internals.ts` (new), `src/subagent/subagent-ops.ts`, `src/subagent/coordinator.ts`, `src/subagent/swarm.ts`, `src/modes/rpc-wire.ts`.

## Context

`AgentRuntime` (`src/runtime.ts`, now 2569 LOC) is a god-object by the Apr-2026 external-reviewer standard. Several sibling modules — subagent ops (`spawn_subagent`, `resume_subagent`, swarm, coordinator) and the RPC wire layer — legitimately need access to runtime-owned state: the `_subagents` / `_resumableSubagents` Maps, the shared `deps` bundle, `activeThreadId`, `agentRole`, and per-agent `buildHookPayload` / `computeCurrentLineageDepth` helpers. Before this refactor those reads went through `(runtime as unknown as { deps: { ... } }).deps.X` casts — 25 live occurrences as of Apr 2026, flagged in the reviewer's Finding #3 as "concrete signals that the design no longer fits the surface".

## Decision

Keep runtime fields `private` (the class still owns them), but expose two narrow, typed boundary methods that ops modules consume:

- `runtime._internals(): RuntimeInternals` — read-only snapshot. Every field is `readonly`; Maps are returned as `ReadonlyMap`. Method fields (`buildHookPayload`, `computeCurrentLineageDepth`) bind `this` via arrow inheritance.
- `runtime._internalsMut(): RuntimeInternalsMut` — mutation facade limited to the four operations ops modules genuinely need: `registerSubagent`, `dropSubagent`, `registerResumable`, `dropResumable`, `setCoordinatorBrief`.

Shapes live in `src/runtime-internals.ts` — no runtime code, only types — so importing it doesn't create a cycle with `runtime.ts`.

## Alternatives considered

- **Widen `private` → `public`.** Rejected — leaks the entire class surface to SDK consumers.
- **Keep the `as unknown as { deps: ... }` casts.** Rejected — no type safety; every new field added to `deps` silently compiles in ops modules without the compiler verifying the cast still covers it.
- **Event-driven IPC between runtime and ops modules.** Rejected — overkill for synchronous calls in the same process; would obscure call graphs.

## Consequences

- Ops modules import `import type { RuntimeInternals, RuntimeInternalsMut } from "../runtime-internals.js"` and receive strongly-typed access. Fields added to the runtime must be added to the view to be visible; the compiler guarantees this.
- `_internals` and `_internalsMut` are explicitly internal (the leading underscore is load-bearing). Neither is re-exported from `src/sdk.ts`; they're not part of the public surface.
- Originally framed as a transitional hatch pending a five-service decomposition of `AgentRuntime` (backlog #14). ADR 0007 defers that extraction indefinitely: the typed boundary has no known correctness bugs, no consumer driver has emerged, and the optimizer loop closed 16 bounded wins around this hatch without friction. Revisit when a concrete driver appears (new runtime host, cross-process subagent, SDK consumer pain).

## Tests

No dedicated tests for the view itself; correctness is exercised by every integration test that drives subagent ops, swarm, coordinator, or RPC monitor-bash — ~200 tests collectively.

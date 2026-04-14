# ADR 0007 — AgentRuntime service extraction deferred

**Status:** Accepted 2026-04-14 (opt backlog #14). Deferred indefinitely; revisit when a concrete consumer driver surfaces.
**Supersedes (partially):** ADR 0006 §Consequences, last paragraph — the "end state" service decomposition is no longer scheduled.
**Affected modules:** `src/runtime.ts`, `src/runtime-internals.ts`, `src/subagent/subagent-ops.ts`, `src/subagent/coordinator.ts`, `src/subagent/swarm.ts`, `src/modes/rpc-wire.ts`.

## Context

Opt backlog #14 scoped an extraction of `AgentRuntime` into five composed services — `SubagentService`, `QueueService`, `PersistenceBridge`, `AbortCoordinator`, `HookBridge` — each with a constructor-injected deps view. ADR 0006 named this as the "end state" that would retire the `_internals()` / `_internalsMut()` transitional hatch.

Across the v0.2 optimizer loop (21 sessions), every advisor pick explicitly skipped #14 with one of three rationales: multi-session scope, invariant risk without a clear driver, no concrete consumer demanding the split. Meanwhile the other 16 backlog items (typed views, bootstrap dedup, HTTP ring buffer, credential caching, docs, verify block, #19 retention) landed bounded session-sized wins.

The cost-benefit changed as the optimizer loop progressed:
- **Benefit** diminished — `_internals()` is typed, narrow, and has no known correctness bugs. The reviewer's Finding #3 (`as unknown as` casts) is fully resolved.
- **Cost** stayed high — five services, cross-cutting invariants (lineage depth, agent-id threading, shutdown registry, abort cascade, compaction plumbing), no bounded slice shape.
- **Driver** never materialized — no new runtime host, no cross-process subagent, no SDK consumer asked for the service surface.

## Decision

Defer #14 indefinitely. Keep `_internals()` / `_internalsMut()` as the permanent ops-module boundary unless a specific driver emerges.

Gate on one of:
- A new runtime host (non-HTTP, non-CLI) that needs runtime composition from subsets.
- Cross-process subagent orchestration where `SubagentService` would live on a separate worker.
- SDK consumer pain — e.g., consumers embedding the runtime and needing to mock/replace one of the five candidate services.

Absent one of those, extraction is churn.

## Alternatives considered

- **Ship the split anyway for "architectural cleanliness".** Rejected — no driver, multi-session risk, no user-facing win. Optimizer loop discipline: fix what hurts, defer what doesn't.
- **Partial split (Subagent + Persistence only).** Rejected as worse than nothing — leaves two patterns in the codebase (new services alongside `_internals()` for the rest), raises the cognitive surface without retiring the hatch.
- **Close #14 as wontfix.** Rejected — "wontfix" implies we'd reject the work on merit. We're deferring on priority; the door stays open.

## Consequences

- ADR 0006's transitional framing is updated — `_internals()` / `_internalsMut()` is now the accepted long-term boundary. The "retires under backlog #14" note in `runtime.ts` doc comments and `packages/coding-agent/CLAUDE.md` is accurate but the timeline is open-ended.
- The `_internals()` contract is a stable internal API. Additions to `RuntimeDepsView` / `RuntimeInternals` / `RuntimeInternalsMut` follow the same review bar as any internal refactor — not driven by a pending deprecation.
- Future reviewers who flag the god-object shape should cite this ADR and either produce a concrete driver or accept the deferral.

## Tests

No tests. This is a scoping decision — the code path is unchanged.

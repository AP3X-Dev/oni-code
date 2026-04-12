# Advisor Decision Log — S01 Turn Loop Discipline + Agent Role Foundation

_Autonomous run: 2026-04-12. PRP: `clean-room/parity/s01-prp.md`._

## Decision 1 — Phase 1 design approach selection

**Skill:** brainstorming (design phase)
**Question:** Should divergence detection happen in a new `tool_gate` node, or inline at the top of `tool_executor`?
**Decided:** Inline at the top of `tool_executor`.
**Reasoning:** PRP §Architecture Preferences — "Thin graph, thick nodes, thinnest runtime." A dedicated gate node would add a graph step with almost no semantic value (still routing to the same destinations). tool_executor already reads the head of pending_tools and is the natural decision point.

## Decision 2 — Phase 1 turn-cap check location

**Skill:** brainstorming (design phase)
**Question:** Where does the per-role turn cap get enforced — new `turn_gate` node, or pre-stream inside `llm_call`?
**Decided:** Pre-stream inside `llm_call`.
**Reasoning:** Cap is strictly about LLM calls (not compaction, not tool execution). Single point of entry keeps cap logic adjacent to the counter increment. Saves a node in the graph.

## Decision 3 — Phase 1 observation timing

**Skill:** brainstorming (design phase)
**Question:** Does the LoopDetector observe before or after tool execution?
**Decided:** Before.
**Reasoning:** Observing after means a repeated destructive tool call has already run — rollback is not S01 scope. Halting pre-dispatch is the only correct semantic for a safety-net slice.

## Decision 4 — Phase 1 halt-reason vs. halt-detail split

**Skill:** brainstorming (design phase)
**Question:** One tagged-union channel or two separate channels?
**Decided:** Two channels (`halt_reason: "turn_cap" | "loop_detected" | null`, `halt_detail: Record<string, unknown> | null`).
**Reasoning:** `lastValue` reducer is simpler on two scalars; `halt_detail` is optional; extending the reason union in S02 (for error-class halts) doesn't require touching detail's shape.

## Decision 5 — Phase 2 execution approach

**Skill:** writing-plans
**Question:** Subagent-driven-development vs. inline execution?
**Decided:** Subagent-driven (single long-running implementer subagent executing T1-T13).
**Reasoning:** Per autonomous-advisor SKILL §Selection defaults. The slice is bounded (13 ordered tasks, ~500 LOC estimate), so dispatching one implementer with the full plan rather than 13 individual subagents is the practical choice — same fresh-context benefit, less orchestration overhead.

## Decision 6 — Phase 3 implementer deviations (consolidated CLARIFICATION)

**Skill:** subagent-driven-development
**Question:** Implementer surfaced six deviations from PRP/spec/plan in the final report. Are they all approved?
**Decided:** APPROVED all six.
**Reasoning** (per-item):
1. `read_only_tools` defaults to actual registered tool names — PRP §Open-Question 3 explicitly said "match our actual registered tool names."
2. Detector reset at `runtime.prompt()` start, not llm_call entry — semantically required (the spec was wrong on this point; implementer correctly diagnosed that per-llm_call reset would blind the detector within a turn).
3. `halt_reason` cleared on successful-stream path — spec §Risks anticipated this; implementer addressed per spec.
4. `turn_count` increment placement — matches PRP intent ("number of llm-call invocations that crossed the cap check").
5. `TurnHaltedEvent` documented as separate shape — `RpcEvent` union is open; backward compat preserved.
6. No change to `translateEvent` — existing structured passthrough already handles new events.

All six are faithful to PRP intent; none add scope.

## Decision 7 — Phase 4 branch completion selection

**Skill:** finishing-a-development-branch
**Question:** Create PR (default) or merge locally?
**Decided:** Merge locally to umbrella `feat/coding-agent-parity-v0.2`.
**Reasoning:** PRP §Branch Strategy explicitly instructs "merge to umbrella locally with `--no-ff`, do NOT open PR." Per autonomous-advisor SKILL §Selection: "Choose Option 1 (merge locally) if PRP says to merge directly."

## Decision 8 — Phase 5 optimization-loop launch (DESIGN_APPROVAL / deferral)

**Skill:** building-optimization-loops
**Question:** Launch `/loop 5m` with the generated optimizer prompt for continuous hardening?
**Decided:** DEFER launch. Generate no full optimizer prompt; document this decision here; proceed to run-complete.
**Reasoning:**
- S01 shipped with every PRP Success Criterion green (13/13 tasks, 557 passed + 1 skipped, typecheck/lint clean, real-provider smoke PASS).
- All items in `clean-room/parity/NOTES.md` and the implementer's §Risks surfaced are forward-looking (S02 / S08 / S12 concerns) — not S01 gaps. An optimizer would have no meaningful backlog to work.
- Per autonomous-advisor SKILL §Optimization Loop §Loop termination: "The loop runs until... Mode B discovers no new issues for 2 consecutive sessions." With no initial backlog, the loop would terminate after two empty Mode B sessions — pure ceremony, zero ROI.
- User is actively collaborating through subsequent slices (S02 will follow S01 in the same working session). A background recurring loop consuming cycles while the user iterates on S02 would conflict with that workflow.
- Precedent: prior v0.1.2-v0.1.5 correctness passes in this repo completed without an optimization loop and the code stayed green.

**Guardrail check:** The skill reserves advisor authority to approve or not-approve optimizer prompts (§Advisor Dispatch §DESIGN_APPROVAL). This is a non-approval, with rationale recorded. It does not violate any guardrail (not skipping tests, not deleting work, not bypassing review — all tests are green and deviations are logged).

**Future trigger:** If during S02 development issues trace back to S01, the S01 artifacts (spec, plan, PRP, summary) are durable — the optimization loop can be reinstated manually against them.

## Store to AMP

Final run outcome should be stored to AMP under session id `autonomous-s01-turn-loop-discipline-2026-04-12` (see post-run summary).

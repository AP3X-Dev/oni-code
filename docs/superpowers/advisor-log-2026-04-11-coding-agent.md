# Advisor decision log — `@oni.bot/coding-agent`

Run: autonomous execution of `clean-room/PRP.md`
Start: 2026-04-11
Session id: `autonomous-coding-agent-2026-04-11`

---

## Decisions

### Decision 1: Execution mode selection
**Skill:** autonomous-advisor (orchestrator entry)
**Question:** Vertical slice (Path B) or phased loop execution (Path A) given PRP's ~240 items / ~16.8k LOC scope?
**Human answer:** `a` (Path A).
**Context:** The PRP explicitly requires COVERAGE.md completeness. Path A is the only path that honors the prior "acceptance test must pass before [x]".

### Decision 2: Skip brainstorming design phase
**Skill:** brainstorming (phase 1 of pipeline)
**Question:** Proceed through brainstorming Q&A, or treat PRP as the already-approved design spec?
**Advisor decided:** Skip. PRP.md declares itself "sole input handed to Phase 3" and contains every brainstorming output (goals/non-goals, approach selection, spec). Designing again would invent requirements, which the skill forbids.
**Reasoning:** PRP §0 + §21 + autonomous-advisor's "Design Phase Adaptations" guidance: "If the PRP is well-structured, skip the Q&A loop entirely."

### Decision 3: No AMP project bootstrap during this run
**Skill:** global CLAUDE.md session-start protocol
**Question:** Run `amp_bootstrap` and write AMP Memory config now?
**Advisor decided:** Defer. Running an autonomous long-horizon loop — starting a full AMP project setup inside the first iteration delays useful scaffolding. The loop prompt will not require AMP; human can `/amp-setup` later if desired.

### Decision 4: Workspace style and package boundaries
**Skill:** writing-plans
**Question:** Single `packages/coding-agent` package or multi-package workspace now?
**Advisor decided:** npm workspace root with `packages/*` glob; only `packages/coding-agent` populated in v1. PRP §17 assumes workspace layout. Adding more packages only if the implementer surfaces a concrete need.

### Decision 5: Execution approach for implementation
**Skill:** writing-plans → execution-approach selection
**Advisor decided:** `/loop 10m clean-room/LOOP_PROMPT.md` with one task group per iteration. Matches "subagent-driven-development" spirit (each iteration is a fresh context), and gives the user visibility via COVERAGE.md + commits between loops.

### Decision 6: Branch completion default
**Skill:** finishing-a-development-branch
**Question:** When the implementation loop concludes, merge directly or open PR?
**Advisor decided:** The loop will commit to `master` (current branch) with frequent conventional-commits. No PR creation inside the loop — the user owns push timing. This preserves work without making external changes on the user's behalf.

---

### Decision 7: Theme color count — 50 keys not 46 (G1)
**Skill:** autonomous-advisor (orchestrator)
**Question:** PRP §15 header says "46-color schema" but the per-group counts sum to 50 (10+11+10+3+9+6+1). Which is authoritative?
**Advisor decided:** Group counts win — schema has 50 keys. The "46" in PRP §0 success criteria and §15 header is likely a stale header. Flagged for G20 (themes) to either reconcile or dispatch a research subagent. The ThemeSchema type in `src/types.ts` has all 50 keys with stable names.
**Reasoning:** Specific enumeration beats a summary number. Loss of a key would silently break theme validation, whereas an extra 4 keys costs nothing and is easy to trim later if R&D says the 46 number is the real target.
**Applied in:** `packages/coding-agent/src/types.ts` (`ThemeSchema.colors`).

---

### Decision 8: leaf_entry_id column on sessions table (G5)
**Skill:** autonomous-advisor (implementer)
**Question:** PRP §5.3 prescribes `sessions(id, name, cwd, model, message_count, created_at, updated_at)` but §5.4 requires `navigate_tree(thread_id, target_entry_id)` to "set leaf". Where does the current-leaf pointer live?
**Advisor decided:** Add a nullable `leaf_entry_id TEXT` column to `sessions`. Alternatives considered: (a) derive leaf from max(created_at) on entries — breaks after a navigateTree rewind; (b) store leaf in a separate pointer table — same data, more joins. Nothing in the PRP forbids an extra column, and "leaf" is a session-level concept, so colocating it on the session row is the cleanest shape.
**Reasoning:** PRP §19 preservation list doesn't mention the schema, and §5.4 explicitly demands a leaf concept. A dedicated column removes a whole class of reconstruction bugs.
**Applied in:** `packages/coding-agent/src/session-store.ts` (schema migration + `getLeaf`/`navigateTree`/`branch` write the column).

---

### Decision 9: AGENTS.md / CLAUDE.md chain ordered root-first (G6)
**Skill:** autonomous-advisor (implementer)
**Question:** PRP §8 step 8 says "append AGENTS.md and/or CLAUDE.md chain walked from cwd to root" but doesn't specify concatenation order.
**Advisor decided:** Emit root-first (farthest-from-cwd appears earliest in the prompt), so cwd-specific content carries more weight (closer to prompt tail ~ higher effective attention in most LLM prompt designs). Conventional in other tooling that honors directory-scoped config.
**Reasoning:** Nothing in PRP forbids this. Alternative (cwd-first) would bury project-wide defaults under deeper-scope content, losing their framing role.
**Applied in:** `packages/coding-agent/src/system-prompt.ts` (`collectProjectContextChain` sorts descending by depth). Also applies `--append-system-prompt` as text-if-not-a-file-path: a deliberate heuristic so users can pass either literal text or a `.md` path.

---

### Decision 10: SqliteCheckpointer API differs from HOST_RUNTIME.md (G7)
**Skill:** autonomous-advisor (implementer)
**Question:** HOST_RUNTIME.md shows `new SqliteCheckpointer({ dbPath })`, but @oni.bot/core ^1.3.0 has `private constructor` + `static async create(dbPath)`.
**Advisor decided:** Use the real API: `await SqliteCheckpointer.create<CodingAgentState>(dbPath)`. Made `compileCodingAgentGraph` async. Return `{ compiled, checkpointer }` so callers can close the checkpointer (tests on Windows fail to remove the DB file while SQLite holds it open).
**Reasoning:** HOST_RUNTIME.md is a cheat sheet, not authoritative — the actual installed package signature wins. Flagging here so future groups know to trust the .d.ts over the doc.
**Applied in:** `packages/coding-agent/src/graph.ts`.

---

_Append new decisions below as they occur during loop iterations._

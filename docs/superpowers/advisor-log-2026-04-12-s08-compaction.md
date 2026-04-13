# Advisor Decision Log — S08 Compaction Reliability

_Autonomous run: 2026-04-12 (Phase 3 slice 1/2). PRP: `clean-room/parity/s08-prp.md`._

## Decision 1 — Escalation multipliers `[1.0, 0.75, 0.5]` (OQ-1)

**Decided:** Default `escalation_steps: [1.0, 0.75, 0.5]`.
**Reasoning:** Balances aggressiveness with signal retention. 0.5 is the floor before the model loses enough recent context to break reasoning. Users can override via settings.

## Decision 2 — Head-only file restoration snippets (OQ-2)

**Decided:** Head-only snippet strategy in S08.
**Reasoning:** Smart-window (ranges from tool-use history) adds complexity without proven ROI. Head-only is CC's default and handles the 80% case (model wants to see file structure + top imports). Future slice can add range-based restoration if users hit the limit.

## Decision 3 — Prior summary dropped before fold (OQ-3)

**Decided:** When a `<conversation_summary>` message exists at messages[0], extract it and drop from the pre-cut block passed to the summarizer.
**Reasoning:** The prior summary is what we're folding INTO the new summary; having it appear twice (once as input, once as part of the cut block) creates duplicate content and confuses the model. Fold template shows it explicitly in a `<prior>` tag.

## Decision 4 — Subagent brief as structured prose (OQ-4)

**Decided:** `- task: ... - completed: ... - findings: ... - blockers: ...` format.
**Reasoning:** YAML is brittle (parse failures on special chars); JSON is LLM-unfriendly (escape hell); structured prose with `-` prefixes is CC's pattern and is both LLM-friendly and regex-parseable. S12 consumer can parse trivially.

## Decision 5 — Summarization runs at `thinking: "off"` (OQ-5)

**Decided:** Compaction always runs with thinking off, regardless of turn-level thinking setting.
**Reasoning:** Cheap summary models (gpt-4o-mini, haiku) often don't support extended thinking at all; even when supported, thinking adds cost + latency with no benefit for summarization (deterministic task). Simpler defaults.

## Decision 6 — Restored files ordered AFTER summary, BEFORE kept tail (OQ-6)

**Decided:** `[...removals, summaryMessage, ...restoredMessages, ...keptTail]`.
**Reasoning:** Narrative ordering — summary sets scene, restored files provide reference material, kept tail continues the conversation. Putting restored files first would confuse the model (files appearing before the summary that explains the compaction).

## Decision 7 — Empty freshness silently skips restoration (OQ-7)

**Decided:** No event, no error when `state.file_freshness` is empty at compaction time.
**Reasoning:** Normal on fresh threads (first compaction often triggers before any Read/Edit tool). Events would be noise. Only emit `compaction_file_restore_skipped` for specific candidates that fail (missing on disk, over-budget).

## Decision 8 — Manual compaction bypasses escalation ladder (OQ-8)

**Decided:** `trigger === "manual"` does not increment `compact_escalation_level`; an overflow following a manual compact still resolves via the normal threshold/overflow path with level bookkeeping intact.
**Reasoning:** Manual is user-initiated; escalation is an automatic-response mechanism for unsupervised overflow. Keeping manual out of the ladder makes reasoning about state simpler.

## Decision 9 — `skill_depth` reset on compaction boundary (S07 backlog)

**Decided:** State patch on successful compaction includes `skill_depth: 0`.
**Reasoning:** Compaction discards the history where skill invocations live; the depth counter must reset to match. S07 left this as a backlog item; S08 is the natural home because compaction is the only code path that creates the boundary.

## Decision 10 — Phase 2 execution (SELECTION)

**Decided:** Subagent-driven; single implementer.
**Reasoning:** S01-S07 precedent. S08 scope (~2900 LOC + 43 tests) fits one long-running implementer.

## Decision 11 — Phase 3 implementer deviations (consolidated CLARIFICATION)

**Decided:** APPROVED all 4 deviations.
**Reasoning:**
1. **D-1 FreshnessEntry ranking by `at` timestamp, not `last_read_turn`/`last_edit_turn`** — Spec referenced fields that don't exist on the S03 FreshnessEntry shape (only `mtime`, `sha256`, `at`, `agent_id`, `over_cap`). Implementer correctly noticed and used `at` as recency proxy. Spec oversight, not scope creep. `RestoredFileEntry.reason` defaults to `"read"` since we can't distinguish. Future slice can extend freshness with turn-indexed fields and swap the ranker.
2. **D-2 Byte-budget enforcement moved from `selectRestoreFiles` to `buildRestoredMessages`** — cleaner with actual on-disk sizes (selection doesn't know file sizes). Functionally equivalent. Over-budget candidates get `reason: "over_budget"` skip entries.
3. **D-3 Restored messages carry top-level `tool_call_id` + `metadata: {restored: true}`** — additive on top of the spec's content shape; the id also appears in the `<restored_file tool_call_id="..." ...>` XML so extractors work either way. Improves robustness.
4. **D-4 `compact_escalation_level` reset at turn-start instead of turn-end** — functionally equivalent (first thing a new turn sees is level=0); avoids an extra post-stream state write that races with the messagesChannel merge. Node-internal bumps within the turn still work identically.

None add scope beyond PRP. All preserve spec intent.

## Decision 12 — S04 bash flakes on Windows (ESCALATION — accepted)

**Question:** S08 full-suite runs show 1 S04 test failing consistently — rotates between `finished_task_retention_sec=0: registry drops entry and unlinks temp file` (the S07-era flake) and `foreground timeout: SIGTERM → SIGKILL within kill_grace_ms` (Windows EBUSY on tmpdir rmdir). Both in the S04 bash hardening file. Block S08 merge or accept?
**Decided:** Accept. Document both as pre-existing S04 flakes in the same backlog slot as S07 Decision 11.
**Reasoning:**
- Both tests pass in isolation AND in S04's own verification.
- Failure mode in both cases is Windows file-system contention under parallel worker pool — `setTimeout(0)` race in one, `rmdir` racing with subprocess file handle close in the other.
- Same root cause class: parallelism-induced timing in Windows fs operations. A single S04 hardening slice can address both (use `fs.rm({force, maxRetries})` + longer retention windows in tests).
- 847/848 other tests green; typecheck/lint/build clean; smoke PONG verified.
- Merge gate preserved from S07: "new tests all green + S04 flake(s) as-is."

## Decision 13 — Phase 4 branch completion (SELECTION)

**Decided:** Merge to umbrella with `--no-ff`.
**Reasoning:** PRP explicit; precedent across S01-S07.

## Decision 14 — Phase 5 optimization loop (DESIGN_APPROVAL / deferral)

**Decided:** DEFER.
**Reasoning:**
- S08 shipped 847/848 green (1 S04 flake accepted per Decision 12).
- 5 `[S08-adjacent]` NOTES.md entries all forward-looking for S09+ or S12 consumer wiring.
- Phase 3 slice 1/2 complete; next slice is S09 (checkpoint + queue durability) in the same phase.

## Phase 3 progress

**1/2 done**: S08 Compaction Reliability ✓. Next: **S09 Checkpoint + Queue Durability** — persist steering/follow-up queues in SessionStore per-thread, intra-turn checkpoint after each tool result, detect interrupted turn on startup, `resume` RPC with retry/abandon strategy.

Combined after S08: **848 tests** (up from 806 at Phase 2 end); iterative-fold summaries + 3-level escalation ladder + per-role compaction all swarm-aware from day one.

## Backlog from S08

- **S04 bash flakes on Windows** — two tests (retention + foreground-timeout tmpdir rmdir) rotate under full-suite contention. Triage in an S04 hardening slice: use `fs.rm({force, maxRetries})`, longer retention windows, or skip-on-windows annotations if root cause is Windows-specific.
- **`FreshnessEntry` turn-indexed fields** — add `last_read_turn`, `last_edit_turn` to the freshness channel so restoration ranking can prefer edit-recency over absolute timestamps. Small S03 extension.
- **Smart-window restoration snippets** — future slice can restore specific byte ranges from tool-use history rather than head-only.
- **`coordinator_brief` consumer** — S13 worker-index harvesting populates this channel.
- **`subagent_brief` consumer** — S12 subagent dispatch finalizer reads this when parent absorbs subagent's turn result.

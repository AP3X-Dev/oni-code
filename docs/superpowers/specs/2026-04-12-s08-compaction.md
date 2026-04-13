# S08 Design Spec — Compaction Reliability

_Date: 2026-04-12. PRP: `clean-room/parity/s08-prp.md`. Builds on S01 (agent_role/agent_id/halt_reason), S03 (file_freshness), S06 (HooksEngine), S07 (skill_depth)._

## Architecture

```
tool-executor.ts / llm-call.ts
  └─ state.context_tokens exceeds threshold OR overflow detected
       └─ sets state.compact_needed = true, compact_reason = "threshold"|"overflow"|"manual"

graph → compaction_node  (makeCompactionNode)
  ├─ PreCompact hook (extended payload: agent_role, escalation_level, summary_model_resolved, prior_summary_present)
  │     └─ veto → compaction_skipped_by_hook, state reset, continue
  ├─ escalation decision:
  │     level = state.compact_escalation_level + (trigger === "overflow" ? 1 : 0)
  │     if level > 3 → emit compaction_aborted, set halt_reason = "overflow_after_compact"
  │     keep_recent_applied = base_keep_recent * escalation_steps[level - 1]
  ├─ summary model resolution:
  │     resolved = settings.compaction.summary_model ?? effectiveModel
  │     summary_driver = dispatchDriver?.getDriver(resolved) ?? deps.driver
  ├─ template selection (by agent_role):
  │     root        → ROOT_TEMPLATE    (iterative fold if prior summary)
  │     subagent    → SUBAGENT_TEMPLATE (result brief)
  │     coordinator → COORDINATOR_TEMPLATE (stub; tagged)
  ├─ compact() core:
  │     cut = findCutPoint(messages, keep_recent_applied)
  │     prior_summary = extractPriorSummary(messages)  // nullable
  │     precut = messages[0..cut] minus prior_summary message
  │     summary = driveSummary(template, precut, prior_summary, summary_driver)
  │     if agent_role === "subagent": subagent_brief = summary
  ├─ file restoration (root only):
  │     candidates = selectRestoreFiles(state.file_freshness, cutIndex, opts)
  │     restored_messages = buildRestoredMessages(candidates, readBytes)
  ├─ PostCompact hook (extended payload)
  ├─ SessionStore CompactionEntry with extended payload
  └─ state delta:
        - RemoveMessage for all pre-cut messages
        - append summary + restored + kept-tail
        - reset compact_needed, compact_reason, skill_depth → 0
        - subagent path: set subagent_brief
        - escalation bookkeeping: compact_escalation_level += 1 if trigger === "overflow"

runtime.prompt() turn-end:
  └─ reset compact_escalation_level to 0 when turn_count ticks
```

## Types

### `src/compaction.ts` — extended CompactionInput / CompactionResult

```ts
export type CompactionRole = "root" | "subagent" | "coordinator";

export type CompactionInput = {
  messages: Message[];
  trigger: CompactionTrigger;
  settings: Settings;
  driver: LLMStreamDriver;           // primary turn driver
  summaryDriver?: LLMStreamDriver;   // NEW — resolved by runtime when summary_model set
  modelName: string;
  summaryModelName?: string;         // NEW — resolved model, for hook payload
  thinkingLevel: ThinkingLevel;
  customInstructions?: string | undefined;
  fromHook?: boolean;
  agentRole: CompactionRole;         // NEW
  escalationLevel: 0 | 1 | 2 | 3;    // NEW — applied BEFORE compact() (node computes)
  keepRecentApplied: number;         // NEW — effective keep_recent after escalation
  priorSummary?: string | null;      // NEW — extracted from messages[0] if <conversation_summary>
};

export type CompactionResult = {
  messages: Message[];               // summary + restored files + kept tail
  firstKeptIndex: number;
  summary: string;
  trigger: CompactionTrigger;
  fromHook: boolean;
  agentRole: CompactionRole;
  escalationLevel: 0 | 1 | 2 | 3;
  restoredFiles: RestoredFileEntry[];
  brief?: string | null;             // subagent only; null otherwise
};

export type RestoredFileEntry = {
  path: string;
  bytes: number;
  tool_call_id: string;
  reason: "read" | "edit";
};
```

### `src/compaction-restore.ts` (new)

```ts
export interface RestoreOpts {
  topK: number;
  perFileMaxBytes: number;
  bytesBudget: number;
}

export function selectRestoreFiles(
  freshness: Record<string, FreshnessEntry>,
  cutIndex: number,
  opts: RestoreOpts,
): FreshnessEntry[];

export async function buildRestoredMessages(
  files: FreshnessEntry[],
  opts: RestoreOpts,
  readFile: (path: string) => Promise<Buffer | null>,
): Promise<{ messages: Message[]; entries: RestoredFileEntry[] }>;
```

**Selection rule:**
- Filter: entries whose `last_read_turn` OR `last_edit_turn` falls within pre-cut region (i.e., older than `cutIndex` in message-turn space).
  - For S08, we approximate via turn_count: if `entry.last_edit_turn` OR `entry.last_read_turn` is < current `turn_count` (i.e., previously active), the file is eligible. Post-cut files are already referenced in the kept tail.
- Rank: `max(last_read_turn, last_edit_turn)` desc, tie-break by `last_edit_turn` desc (edited files beat read-only).
- Take top K, subject to per-file and total budget.

**Restoration message shape:**
```ts
{
  id: `restore-${Date.now()}-${i}`,
  role: "tool",
  tool_call_id: `restore-${i}`,
  content: `<restored_file path="${path}">\n<snippet bytes="${bytes}">\n${head}\n</snippet>\n</restored_file>`,
}
```

### `src/compaction-escalation.ts` (new)

```ts
export function applyEscalation(
  baseKeepRecent: number,
  level: 0 | 1 | 2 | 3,
  steps: [number, number, number],
): number;

export function shouldAbort(level: 0 | 1 | 2 | 3): boolean {
  return level > 3;
}
```

### `src/compaction-templates.ts` (new)

```ts
export const ROOT_SUMMARY_TEMPLATE = `...`;           // current prompt
export const ROOT_FOLD_TEMPLATE = `...`;              // "prior summary + new chunk → merged"
export const SUBAGENT_BRIEF_TEMPLATE = `...`;         // structured brief format
export const COORDINATOR_SUMMARY_TEMPLATE = `...`;    // tagged, stub for S13
```

The fold template:
```
You are updating a running conversation summary. You have:
1. A prior summary (may be partial).
2. A new chunk of conversation.

Produce a single updated summary that:
- Preserves content from the prior summary unless the new chunk explicitly invalidates it
- Integrates new decisions, new files touched, new open questions
- Stays under {maxSummaryTokens} tokens
- Uses plain prose, no headers

Prior summary:
<prior>
{priorSummary}
</prior>

New chunk follows as regular messages.
```

The subagent brief template:
```
You are a subagent producing a result brief for the parent agent.
Emit exactly this structure, no prose outside:

- task: <one-line restatement of what you were asked to do>
- completed: <comma-separated list of accomplishments, or "none">
- findings: <key outputs/observations, or "none">
- blockers: <any unresolved issues, or "none">

Stay under {maxBriefTokens} tokens. No preamble, no markdown headers.
```

### State channel additions

```ts
// src/state.ts
compact_escalation_level: number;  // lastValue(() => 0)
subagent_brief: string | null;     // lastValue(() => null)
coordinator_brief: string | null;  // lastValue(() => null) — reserved

halt_reason: "turn_cap" | "loop_detected" | "unrecoverable_error" | "overflow_after_compact" | null;
```

### Settings additions

```ts
// src/types.ts
compaction: {
  enabled: boolean;
  reserve_tokens: number;
  keep_recent_tokens: number;
  max_summary_tokens: number;                  // NEW default 800
  summary_model?: string;                       // NEW optional
  restore_files_top_k: number;                  // NEW default 3
  restore_file_max_bytes: number;               // NEW default 16384
  restore_bytes_budget: number;                 // NEW default 32768
  escalation_steps: [number, number, number];   // NEW default [1.0, 0.75, 0.5]
  subagent_brief_max_tokens: number;            // NEW default 300
};
```

## Compaction Node (extended)

```ts
export type CompactionNodeDeps = {
  driver?: LLMStreamDriver;
  dispatchDriver?: DispatchDriver;       // NEW — for summary_model resolution
  modelName?: string;
  thinkingLevel?: ThinkingLevel;
  customInstructions?: string;
  sessionStore?: SessionStore;
  threadId?: string;
  getThreadId?: () => string | undefined;
  hooksEngine?: HooksEngine;
  emitDirect?: (event: string, payload: Record<string, unknown>) => void;
  defaultCwd?: string;
  readFile?: (path: string) => Promise<Buffer | null>;  // NEW for restoration
};
```

Flow (pseudo):
```ts
async (state) => {
  const trigger = state.compact_reason ?? "manual";
  const baseKeepRecent = state.settings.compaction.keep_recent_tokens;
  const steps = state.settings.compaction.escalation_steps;

  // 1. Escalation bookkeeping
  const nextLevel = trigger === "overflow"
    ? (state.compact_escalation_level + 1) as 0|1|2|3
    : (state.compact_escalation_level as 0|1|2|3);

  if (shouldAbort(nextLevel)) {
    emit("compaction_aborted", { reason: "EOVERFLOW_AFTER_COMPACT", level: nextLevel, agent_id: state.agent_id });
    return {
      compact_needed: false,
      compact_reason: null,
      halt_reason: "overflow_after_compact",
      halt_detail: `overflow persisted through escalation level ${nextLevel}`,
    };
  }

  if (trigger === "overflow" && nextLevel > 1) {
    emit("compaction_escalated", { level: nextLevel, keep_recent_tokens_applied: applyEscalation(baseKeepRecent, nextLevel, steps), agent_id: state.agent_id });
  }

  const keepRecentApplied = applyEscalation(baseKeepRecent, nextLevel, steps);

  // 2. Summary model resolution
  const summaryModelName = state.settings.compaction.summary_model;
  const summaryDriver = summaryModelName && deps.dispatchDriver
    ? deps.dispatchDriver.getDriver(summaryModelName)
    : undefined;

  // 3. PreCompact hook (extended payload)
  if (deps.hooksEngine) {
    const payload = buildHookPayload("PreCompact", {
      reason: trigger,
      agent_role: state.agent_role,
      escalation_level: nextLevel,
      summary_model_resolved: summaryModelName ?? effectiveModel,
      prior_summary_present: hasPriorSummary(state.messages),
    });
    const pre = await deps.hooksEngine.run("PreCompact", payload);
    if (!pre.allowed) { /* existing skip path */ }
  }

  // 4. Role + prior summary
  const agentRole = (state.agent_role ?? "root") as CompactionRole;
  const priorSummary = extractPriorSummary(state.messages);
  const messagesForCompact = priorSummary
    ? state.messages.slice(1)   // drop prior summary; fold will reintroduce it
    : state.messages;

  // 5. Compact
  const result = await compact({
    messages: messagesForCompact,
    trigger,
    settings: state.settings,
    driver: deps.driver!,
    summaryDriver,
    modelName: effectiveModel,
    summaryModelName: summaryModelName,
    thinkingLevel: effectiveThinking,
    customInstructions: deps.customInstructions,
    agentRole,
    escalationLevel: nextLevel,
    keepRecentApplied,
    priorSummary,
  });

  // 6. File restoration (root only)
  let restoredFiles: RestoredFileEntry[] = [];
  let restoredMessages: Message[] = [];
  if (agentRole === "root") {
    const candidates = selectRestoreFiles(state.file_freshness, result.firstKeptIndex, {
      topK: state.settings.compaction.restore_files_top_k,
      perFileMaxBytes: state.settings.compaction.restore_file_max_bytes,
      bytesBudget: state.settings.compaction.restore_bytes_budget,
    });
    const built = await buildRestoredMessages(candidates, opts, deps.readFile ?? defaultReadFile);
    restoredFiles = built.entries;
    restoredMessages = built.messages;
    for (const entry of restoredFiles) {
      emit("compaction_file_restored", { path: entry.path, bytes: entry.bytes, tool_call_id: entry.tool_call_id });
    }
  }

  // 7. Subagent brief channel
  let subagentBrief: string | null = null;
  if (agentRole === "subagent") {
    subagentBrief = result.summary;
    emit("compaction_brief_produced", { agent_id: state.agent_id, role: "subagent", tokens: estimateTokens([summaryMessage]) });
  }

  // 8. PostCompact hook
  if (deps.hooksEngine) {
    await deps.hooksEngine.run("PostCompact", buildHookPayload("PostCompact", {
      reason: trigger,
      agent_role: agentRole,
      escalation_level: nextLevel,
      summary: result.summary,
      after_tokens: kept,
      restored_files: restoredFiles.map(({ path, bytes, reason }) => ({ path, bytes, reason })),
      brief: subagentBrief,
    }));
  }

  // 9. SessionStore
  deps.sessionStore?.appendEntry({
    ...,
    payload: {
      trigger: result.trigger,
      summary: result.summary,
      first_kept_index: result.firstKeptIndex,
      from_hook: result.fromHook,
      escalation_level: nextLevel,
      restored_files: restoredFiles.map(({ path, bytes }) => ({ path, bytes })),
      summary_model_used: summaryModelName ?? effectiveModel,
      brief: subagentBrief,
    },
  });

  // 10. State patch
  const removals = state.messages.slice(0, result.firstKeptIndex).map(m => new RemoveMessage(m.id ?? ""));
  return {
    messages: [...removals, summaryMessage, ...restoredMessages, ...result.messages.slice(1)],
    compact_needed: false,
    compact_reason: null,
    overflow_attempted: trigger === "overflow",
    compact_escalation_level: nextLevel,
    skill_depth: 0,                   // S07 backlog — reset across boundary
    ...(subagentBrief !== null ? { subagent_brief: subagentBrief } : {}),
  };
};
```

## Runtime wiring

```ts
// src/runtime.ts
const compactionNode = makeCompactionNode({
  driver,
  dispatchDriver,        // NEW
  ...existing deps,
  readFile: fs.promises.readFile,   // NEW
});

// turn-end hook — reset compact_escalation_level when turn increments
// in existing prompt() flow after turn_count reducer applies
```

Summary-model resolution happens inside the compaction node — runtime only needs to pass the dispatchDriver reference.

## RPC

```ts
// src/modes/rpc.ts
rpc.on("compact", async (args) => {
  // existing manual trigger — return shape extended:
  return {
    thread_id,
    summary: lastCompactionSummary,
    restored_files: lastRestoredFiles,
    escalation_level: state.compact_escalation_level,
  };
});

rpc.on("get_compaction_status", async (args) => {
  const threadId = args.thread_id ?? runtime.threadId;
  const lastEntry = sessionStore.getLastCompactionEntry(threadId);
  return {
    last_compaction_at: lastEntry?.timestamp ?? null,
    summary_preview: lastEntry?.payload.summary?.slice(0, 200) ?? null,
    escalation_level: runtime.state.compact_escalation_level,
    restore_files_count: lastEntry?.payload.restored_files?.length ?? 0,
  };
});
```

## Defaults

```ts
// src/defaults.ts additions
compaction: {
  enabled: true,
  reserve_tokens: 2048,
  keep_recent_tokens: 8000,
  max_summary_tokens: 800,
  // summary_model: undefined  (opt-in)
  restore_files_top_k: 3,
  restore_file_max_bytes: 16384,
  restore_bytes_budget: 32768,
  escalation_steps: [1.0, 0.75, 0.5],
  subagent_brief_max_tokens: 300,
}
```

## Tests

Unit:
1. `test/compaction/iterative-fold.test.ts` — ~5 cases
   - prior summary detected and extracted
   - fold template used when prior present
   - root template used when prior absent
   - summary model resolution happy path
   - re-prompt on max_summary_tokens overshoot
2. `test/compaction/escalation.test.ts` — ~4 cases
   - level 0→1 normal (no event)
   - level 1→2 emits compaction_escalated, keep_recent * 0.75 applied
   - level 2→3 emits compaction_escalated, keep_recent * 0.5 applied
   - level 3→abort emits compaction_aborted, halt_reason set
3. `test/compaction/restore.test.ts` — ~6 cases
   - top-K selection respects rank order
   - budget cap drops lowest-ranked
   - per-file max bytes truncates snippet
   - skip missing file emits compaction_file_restore_skipped
   - empty freshness = no restoration, no event
   - subagent role path skips restoration
4. `test/compaction/subagent-brief.test.ts` — ~3 cases
   - subagent role uses brief template
   - state.subagent_brief populated, compaction_brief_produced fired
   - root role leaves subagent_brief null

Integration: `test/integration/slice-08-compaction.test.ts` — ~10 cases per Success Criteria 1-10.

Total new: **~28-32**. Expected after S08: ~833+1 (from 805+1).

## Advisor decisions at design time

- **OQ-1 escalation steps [1.0, 0.75, 0.5]** — balance aggressiveness with signal retention.
- **OQ-2 head-only restoration snippets** — smart-window is future slice.
- **OQ-3 prior summary dropped before fold** — avoids duplicate content in merged summary.
- **OQ-4 subagent brief as structured prose with `-` prefixes** — CC pattern; LLM-friendly.
- **OQ-5 summarization thinking always off** — cheap models often don't support it; overhead.
- **OQ-6 restored files AFTER summary, BEFORE kept tail** — summary-first ordering preserves narrative flow.
- **OQ-7 empty freshness = silent skip** — normal on fresh threads, no noise.
- **OQ-8 manual trigger bypasses escalation** — user-initiated compaction uses single-shot abort path.
- **skill_depth reset in compaction node patch** — S07 backlog.
- **agent_role drives template selection** — N=2 native from S01.
- **Restoration is tool-result messages, not assistant text** — models pattern-match on tool-use framing.
- **Freshness untouched by restoration** — restoration doesn't re-read; last_read_turn unchanged.

## Out-of-scope reminders

- Progressive / summary-tree structures (B-10 full version) — future.
- LLM-ranked file selection — heuristic only.
- S12 subagent dispatch reading the brief — channel populated; consumer next slice.
- S13 coordinator worker-index harvesting — channel reserved only.
- Cross-thread file restoration — per-thread only.
- Per-tool-call compaction — different axis.

## Risks and mitigations

- **Risk:** Iterative fold summaries drift (LLM forgets early content over many folds). **Mitigation:** max_summary_tokens cap + prompt explicitly says preserve unless invalidated. Future slice can add periodic "rebase" regeneration from full history if drift observed.
- **Risk:** File restoration tokens displace kept-tail tokens and cause immediate overflow-after-compact. **Mitigation:** restore_bytes_budget (32KB default) is small fraction of typical 200K windows; escalation ladder catches the case anyway.
- **Risk:** Summary model gives low-quality summaries. **Mitigation:** opt-in only; default keeps primary model.
- **Risk:** Escalation ladder masks a real problem (context is genuinely too large). **Mitigation:** Level 3 aborts with clear halt_reason; events emitted at every escalation; user/script can observe.
- **Risk:** Subagent brief format not parseable by parent. **Mitigation:** structured prose is regex-friendly; S12 consumer decides parsing; if brittle, channel can carry additional fields.
- **Risk:** skill_depth reset loses in-flight skill composition. **Mitigation:** compaction already discards the history where those skill invocations live; resetting depth matches the discarded history. Test covers the invariant explicitly.
- **Risk:** Race between turn-end reset of `compact_escalation_level` and node bumping it. **Mitigation:** lastValue reducer; node's patch writes last; turn-end reset happens via explicit state delta in runtime.prompt() after turn_count increments.

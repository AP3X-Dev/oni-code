# S09 Design Spec — Checkpoint + Queue Durability

_Date: 2026-04-12. PRP: `clean-room/parity/s09-prp.md`. Builds on S01 (agent_id/agent_role), S02 (rollback entries), S08 (compaction/escalation)._

## Architecture

```
RPC: steer / follow_up
   └─ runtime.steer(text) / runtime.followUpMsg(text)
        ├─ sessionStore.appendEntry({kind:"queue_enqueue", payload:{queue, item_id, text, agent_id}})
        ├─ push to in-memory _steering / _followUp
        ├─ emit queue_enqueue_persisted {thread_id, queue, item_id, agent_id}
        └─ emit queue_update {steering, follow_up}

prompt(text) → turn loop
   └─ drainQueues({into: prompt})
        ├─ collect in-memory items to include in prompt
        ├─ sessionStore.appendEntry({kind:"queue_drain", payload:{queue, drained_item_ids, turn_index, agent_id}})
        ├─ clear in-memory _steering / _followUp
        ├─ emit queue_drain_persisted + queue_update (empty arrays)
        └─ prompt proceeds through graph

tool-executor node → after each tool result merged into state
   └─ deps.emitCheckpoint({turn_index, agent_id, last_tool_call_id, messages_length})
        └─ runtime's supplier:
            if counter % every_n === 0:
              sessionStore.appendEntry({kind:"checkpoint", payload:{...info, state_hash, created_at}})
              emit checkpoint_written

runtime construction / setThreadId
   └─ rebuildQueuesFromStore(thread_id)
        ├─ _steering = sessionStore.getActiveQueue(thread_id, "steering")
        ├─ _followUp = sessionStore.getActiveQueue(thread_id, "follow_up")
        └─ emit queue_update
   └─ if settings.checkpoint.detection_on_startup:
        reports = sessionStore.detectInterruptedTurns({thread_id})
        if reports.length > 0:
          runtime.resumable = true
          runtime.resumeReport = reports[0]
          emit thread_resumable {thread_id, report}

RPC: resume({thread_id, strategy})
   ├─ "retry_tool" → re-invoke orphan via tool host; result lands as tool_result entry
   ├─ "abandon_tool" → synthesize tool_result (is_error: true) + turn_end
   └─ "inspect" → return report + last 20 entries, no writes
   emit turn_resumed {thread_id, strategy, turn_index}

RPC: list_interrupted_turns
   └─ sessionStore.detectInterruptedTurns({}) for all threads

RPC: list_queue / clear_queue
   └─ sessionStore.getActiveQueue / synthesize drain entry
```

## Types

### `src/types.ts` extensions

```ts
export type SessionEntryKind =
  | "message"
  | "compaction"
  | "branch_summary"
  | "model_change"
  | "thinking_level_change"
  | "label"
  | "halt"
  | "rollback"
  | "permission_decision"
  | "custom"
  | "queue_enqueue"    // NEW
  | "queue_drain"      // NEW
  | "checkpoint";      // NEW

export interface QueuedItem {
  id: string;
  text: string;
  enqueued_at?: number;
}

export interface InterruptedTurnReport {
  thread_id: string;
  agent_id: string;
  turn_index: number;
  orphan_tool_call_id: string;
  orphan_tool_name: string;
  orphan_tool_args?: Record<string, unknown>;
  last_checkpoint_id: string | null;
  last_checkpoint_at: number | null;
  enqueued_messages_since_checkpoint: QueuedItem[];
}

export type ResumeStrategy = "retry_tool" | "abandon_tool" | "inspect";

export interface ResumeResult {
  strategy: ResumeStrategy;
  thread_id: string;
  turn_index: number;
  applied_entries: SessionEntry[];
  halt_reason?: string;
}

// Settings additions
settings.checkpoint = {
  enabled: boolean;               // default true
  every_n_tool_results: number;   // default 1
  detection_on_startup: boolean;  // default true
};
settings.queue_durability = {
  enabled: boolean;               // default true
};
```

### Payload shapes

```ts
// queue_enqueue
{
  queue: "steering" | "follow_up",
  item_id: string,
  text: string,
  enqueued_at: number,
  agent_id: string,
}

// queue_drain
{
  queue: "steering" | "follow_up",
  drained_item_ids: string[],
  drained_at: number,
  turn_index: number,
  agent_id: string,
}

// checkpoint
{
  turn_index: number,
  agent_id: string,
  last_tool_call_id: string | null,
  messages_since_turn_start: number,
  state_hash: string,
  created_at: number,
}
```

## SessionStore extensions (`src/session-store.ts`)

```ts
class SessionStoreImpl {
  getActiveQueue(thread_id: string, queue: "steering" | "follow_up"): QueuedItem[] {
    // Walk entries for thread_id:
    //   - enqueued: item_ids from queue_enqueue entries matching queue
    //   - drained: item_ids from all queue_drain entries matching queue
    // Active = enqueued - drained, preserve enqueue order.
  }

  getLastCheckpoint(thread_id: string): SessionEntry | null {
    // SELECT * FROM entries WHERE thread_id = ? AND kind = 'checkpoint' ORDER BY id DESC LIMIT 1
  }

  getToolCallByUseId(thread_id: string, tool_use_id: string): SessionEntry | null {
    // Walk message entries; find one with payload.content containing tool_use.id == tool_use_id
    // Return entry + extracted tool_name + args.
  }

  detectInterruptedTurns(opts: { thread_id?: string } = {}): InterruptedTurnReport[] {
    // For each thread (or single if thread_id given):
    //   - Walk entries backward from leaf
    //   - Find most recent turn_start
    //   - Collect tool_call tool_use_ids AND tool_result tool_use_ids since that turn_start
    //   - If any tool_call lacks matching tool_result AND no halt/turn_end after → orphan
    //   - Build InterruptedTurnReport
    //   - Include enqueued-since-last-checkpoint items from getActiveQueue minus any drained-since-checkpoint
  }
}
```

### Detection algorithm (pseudocode)

```ts
function detectInterruptedTurns({thread_id}) {
  const threads = thread_id ? [thread_id] : sessionStore.listThreadIds();
  const out: InterruptedTurnReport[] = [];
  for (const tid of threads) {
    const entries = sessionStore.entries(tid);  // oldest first
    // find most recent turn_start
    let turnStartIdx = -1;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].kind === "custom" && entries[i].payload.type === "turn_start") {
        turnStartIdx = i;
        break;
      }
    }
    if (turnStartIdx === -1) continue;  // no turn in progress recorded
    const turnEntries = entries.slice(turnStartIdx);
    // post-turn_start, look for turn_end or halt
    const terminated = turnEntries.some(e =>
      (e.kind === "custom" && e.payload.type === "turn_end") || e.kind === "halt"
    );
    if (terminated) continue;
    // collect tool_use_ids
    const calls = new Map<string, ToolCallInfo>();   // tool_use_id -> {name, args, entry}
    const results = new Set<string>();                // tool_use_ids with matching results
    for (const e of turnEntries) {
      if (e.kind !== "message") continue;
      const content = e.payload.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === "tool_use") {
            calls.set(block.id, { name: block.name, args: block.input, entry: e });
          } else if (block.type === "tool_result") {
            results.add(block.tool_use_id);
          }
        }
      }
    }
    const orphanIds = [...calls.keys()].filter(id => !results.has(id));
    if (orphanIds.length === 0) continue;
    if (orphanIds.length > 1) {
      // halt with EINTERRUPTED_MULTI_ORPHAN, don't build report
      // (or build one with "multi" marker; spec says halt — we surface as error report)
      out.push({ /* ...partial, marked multi... */ });
      continue;
    }
    const [orphanId] = orphanIds;
    const info = calls.get(orphanId)!;
    const lastCheckpoint = sessionStore.getLastCheckpoint(tid);
    out.push({
      thread_id: tid,
      agent_id: extractAgentIdFromTurn(turnEntries),
      turn_index: extractTurnIndexFromTurn(turnEntries),
      orphan_tool_call_id: orphanId,
      orphan_tool_name: info.name,
      orphan_tool_args: info.args,
      last_checkpoint_id: lastCheckpoint?.id ?? null,
      last_checkpoint_at: lastCheckpoint?.payload.created_at ?? null,
      enqueued_messages_since_checkpoint: computeEnqueuedSince(entries, lastCheckpoint?.id ?? null),
    });
  }
  return out;
}
```

## Runtime wiring (`src/runtime.ts`)

```ts
class AgentRuntime {
  resumable = false;
  resumeReport: InterruptedTurnReport | null = null;
  private _checkpointCounter = 0;

  constructor(opts) {
    // ...existing construction...
    this.rebuildQueuesFromStore(opts.threadId);
    this.maybeDetectInterrupted(opts.threadId);
  }

  setThreadId(newThreadId) {
    // existing reset...
    this._steering = [];
    this._followUp = [];
    this.resumable = false;
    this.resumeReport = null;
    // rebuild
    this.rebuildQueuesFromStore(newThreadId);
    this.maybeDetectInterrupted(newThreadId);
  }

  private rebuildQueuesFromStore(threadId) {
    if (!this.settings.queue_durability.enabled) return;
    if (!this.sessionStore) return;
    this._steering = this.sessionStore.getActiveQueue(threadId, "steering");
    this._followUp = this.sessionStore.getActiveQueue(threadId, "follow_up");
    this.emit("queue_update", {
      steering: [...this._steering],
      follow_up: [...this._followUp],
    });
  }

  private maybeDetectInterrupted(threadId) {
    if (!this.settings.checkpoint.detection_on_startup) return;
    if (!this.sessionStore) return;
    const reports = this.sessionStore.detectInterruptedTurns({ thread_id: threadId });
    if (reports.length > 0) {
      this.resumable = true;
      this.resumeReport = reports[0];
      this.emitDirect("thread_resumable", { thread_id: threadId, report: reports[0] });
    }
  }

  steer(text: string): void {
    const item = { id: this.nextId("s"), text, enqueued_at: Date.now() };
    if (this.settings.queue_durability.enabled && this.sessionStore) {
      this.sessionStore.appendEntry({
        thread_id: this.threadId,
        parent_id: this.sessionStore.getLeaf(this.threadId),
        kind: "queue_enqueue",
        payload: {
          queue: "steering",
          item_id: item.id,
          text,
          enqueued_at: item.enqueued_at,
          agent_id: this.agentId,
        },
      });
      this.emitDirect("queue_enqueue_persisted", {
        thread_id: this.threadId,
        queue: "steering",
        item_id: item.id,
        agent_id: this.agentId,
      });
    }
    this._steering.push(item);
    this.emit("queue_update", {
      steering: [...this._steering],
      follow_up: [...this._followUp],
    });
  }

  // followUpMsg is symmetric

  drainQueues(turnIndex: number): string[] {
    const drained_item_ids_steering = this._steering.map(x => x.id);
    const drained_item_ids_follow_up = this._followUp.map(x => x.id);
    const parts: string[] = [
      ...this._steering.map(x => x.text),
      ...this._followUp.map(x => x.text),
    ];
    if (this.settings.queue_durability.enabled && this.sessionStore) {
      if (drained_item_ids_steering.length > 0) {
        this.sessionStore.appendEntry({
          thread_id: this.threadId,
          parent_id: this.sessionStore.getLeaf(this.threadId),
          kind: "queue_drain",
          payload: {
            queue: "steering",
            drained_item_ids: drained_item_ids_steering,
            drained_at: Date.now(),
            turn_index: turnIndex,
            agent_id: this.agentId,
          },
        });
        this.emitDirect("queue_drain_persisted", {
          thread_id: this.threadId,
          queue: "steering",
          drained_item_ids: drained_item_ids_steering,
          turn_index: turnIndex,
          agent_id: this.agentId,
        });
      }
      if (drained_item_ids_follow_up.length > 0) {
        // symmetric
      }
    }
    this._steering = [];
    this._followUp = [];
    this.emit("queue_update", { steering: [], follow_up: [] });
    return parts;
  }

  clearQueue(queue: "steering" | "follow_up"): string[] {
    const arr = queue === "steering" ? this._steering : this._followUp;
    const ids = arr.map(x => x.id);
    if (this.settings.queue_durability.enabled && this.sessionStore && ids.length > 0) {
      this.sessionStore.appendEntry({
        thread_id: this.threadId,
        parent_id: this.sessionStore.getLeaf(this.threadId),
        kind: "queue_drain",
        payload: {
          queue,
          drained_item_ids: ids,
          drained_at: Date.now(),
          turn_index: this._currentTurnIndex ?? 0,
          agent_id: this.agentId,
        },
      });
    }
    if (queue === "steering") this._steering = [];
    else this._followUp = [];
    this.emit("queue_update", {
      steering: [...this._steering],
      follow_up: [...this._followUp],
    });
    return ids;
  }

  emitCheckpoint(info) {
    if (!this.settings.checkpoint.enabled) return;
    this._checkpointCounter++;
    const every = Math.max(1, this.settings.checkpoint.every_n_tool_results);
    if (this._checkpointCounter % every !== 0) return;
    const state_hash = this.computeStateHash();
    if (this.sessionStore) {
      this.sessionStore.appendEntry({
        thread_id: this.threadId,
        parent_id: this.sessionStore.getLeaf(this.threadId),
        kind: "checkpoint",
        payload: {
          ...info,
          state_hash,
          created_at: Date.now(),
        },
      });
    }
    this.emitDirect("checkpoint_written", {
      thread_id: this.threadId,
      turn_index: info.turn_index,
      tool_call_id: info.last_tool_call_id,
      agent_id: this.agentId,
    });
  }

  private computeStateHash(): string {
    // stable-JSON of curated subset; sha256-hex
    const subset = {
      messages_length: this.state.messages.length,
      turn_count: this.state.turn_count,
      compact_escalation_level: this.state.compact_escalation_level,
      skill_depth: this.state.skill_depth,
      halt_reason: this.state.halt_reason,
      aborted: this.state.aborted,
    };
    return sha256hex(stableStringify(subset));
  }

  async resume(strategy: ResumeStrategy): Promise<ResumeResult> {
    if (!this.resumable || !this.resumeReport) throw new Error("no resumable turn");
    const report = this.resumeReport;
    const applied: SessionEntry[] = [];
    if (strategy === "inspect") {
      return {
        strategy,
        thread_id: report.thread_id,
        turn_index: report.turn_index,
        applied_entries: [],
      };
    }
    if (strategy === "abandon_tool") {
      const syntheticResult = this.sessionStore.appendEntry({
        thread_id: report.thread_id,
        parent_id: this.sessionStore.getLeaf(report.thread_id),
        kind: "message",
        payload: {
          role: "tool",
          content: [{
            type: "tool_result",
            tool_use_id: report.orphan_tool_call_id,
            content: `ABANDONED: turn interrupted by previous session crash; tool was not re-executed`,
            is_error: true,
          }],
        },
      });
      const turnEnd = this.sessionStore.appendEntry({
        thread_id: report.thread_id,
        parent_id: syntheticResult.id,
        kind: "custom",
        payload: { type: "turn_end", turn_index: report.turn_index, stop_reason: "resumed_after_abandon" },
      });
      applied.push(syntheticResult, turnEnd);
      this.resumable = false;
      this.resumeReport = null;
      this.emitDirect("turn_resumed", {
        thread_id: report.thread_id,
        strategy,
        turn_index: report.turn_index,
        agent_id: this.agentId,
      });
      return { strategy, thread_id: report.thread_id, turn_index: report.turn_index, applied_entries: applied, halt_reason: "resumed_after_abandon" };
    }
    if (strategy === "retry_tool") {
      // Re-invoke via toolHost; result lands as tool_result SessionEntry via existing pipeline.
      const result = await this.toolHost.invoke({
        name: report.orphan_tool_name,
        args: report.orphan_tool_args ?? {},
        tool_use_id: report.orphan_tool_call_id,
        agent_id: this.agentId,
      });
      // existing pipeline appends message entry + emits tool_result event
      const entry = this.sessionStore.appendEntry({
        thread_id: report.thread_id,
        parent_id: this.sessionStore.getLeaf(report.thread_id),
        kind: "message",
        payload: {
          role: "tool",
          content: [{
            type: "tool_result",
            tool_use_id: report.orphan_tool_call_id,
            content: result.output,
            is_error: !result.success,
          }],
        },
      });
      applied.push(entry);
      this.resumable = false;
      this.resumeReport = null;
      this.emitDirect("turn_resumed", {
        thread_id: report.thread_id,
        strategy,
        turn_index: report.turn_index,
        agent_id: this.agentId,
      });
      return { strategy, thread_id: report.thread_id, turn_index: report.turn_index, applied_entries: applied };
    }
  }
}
```

## Tool-executor wiring (`src/nodes/tool-executor.ts`)

```ts
export type ToolExecutorNodeDeps = {
  // ... existing ...
  emitCheckpoint?: (info: {
    turn_index: number;
    agent_id: string;
    last_tool_call_id: string | null;
    messages_length: number;
  }) => void;
};
```

Call after each tool result is merged into state patch (AFTER S02 rollback logic, AFTER S05 permission gate, AFTER S06 post-tool-use hook):
```ts
deps.emitCheckpoint?.({
  turn_index: state.turn_count,
  agent_id: state.agent_id,
  last_tool_call_id: toolCall.id,
  messages_length: state.messages.length + 1,
});
```

## RPC (`src/modes/rpc.ts`)

```ts
rpc.on("resume", async (args, ctx) => {
  requireGraphHook(ctx.onResume, "resume");
  return await ctx.onResume(args);
});

rpc.on("list_interrupted_turns", async (_args, ctx) => {
  return { reports: ctx.sessionStore.detectInterruptedTurns({}) };
});

rpc.on("list_queue", async (args, ctx) => {
  const threadId = args.thread_id ?? ctx.currentThreadId?.();
  if (!threadId) return { steering: [], follow_up: [] };
  const which = args.queue ?? "both";
  const result: any = {};
  if (which === "steering" || which === "both") {
    result.steering = ctx.sessionStore.getActiveQueue(threadId, "steering");
  }
  if (which === "follow_up" || which === "both") {
    result.follow_up = ctx.sessionStore.getActiveQueue(threadId, "follow_up");
  }
  return result;
});

rpc.on("clear_queue", async (args, ctx) => {
  requireGraphHook(ctx.onClearQueue, "clear_queue");
  return await ctx.onClearQueue(args);
});
```

## Defaults (`src/defaults.ts`)

```ts
checkpoint: {
  enabled: true,
  every_n_tool_results: 1,
  detection_on_startup: true,
},
queue_durability: {
  enabled: true,
},
```

## Tests

Unit:
1. `test/session-store/queue-persistence.test.ts` — ~6 cases
   - getActiveQueue with empty store
   - enqueue 3 → active 3
   - enqueue 3, drain 2 → active 1
   - drain all → active 0
   - multiple queues isolated
   - enqueue/drain across multiple threads isolated
2. `test/session-store/checkpoint.test.ts` — ~4 cases
   - getLastCheckpoint returns most recent
   - returns null for thread without checkpoints
   - turn_index monotonic in sequence
   - state_hash field present
3. `test/session-store/interrupted-turn-detection.test.ts` — ~6 cases
   - no turn_start → no report
   - turn_start + tool_call + tool_result → no report
   - turn_start + tool_call + turn_end → no report
   - turn_start + tool_call + halt → no report
   - turn_start + tool_call → orphan detected
   - multi-thread: only flagged thread reported

Integration: `test/integration/slice-09-checkpoint.test.ts` — ~12 cases per Success Criteria 1-21.

Total: **+~28**. Final: **~880+1**.

## Advisor decisions at design time

- **OQ-1** — Checkpoint every tool result (configurable).
- **OQ-2** — Curated state_hash subset (deterministic).
- **OQ-3** — Retry goes through permission/hook gates fresh.
- **OQ-4** — Abandon uses plain-English `ABANDONED:` prefix.
- **OQ-5** — Multi-orphan halts with explicit error; no auto-handling.
- **OQ-6** — Startup detection is flag-gated but default on.
- **OQ-7** — Synchronous SessionStore writes for queue durability (sqlite is fast).
- **OQ-8** — Compaction preserves checkpoints (tool_use_ids and turn_index survive).
- **Rebuild queues from store on setThreadId** — user-visible queue state is what's durable, not the in-memory array.
- **No auto-resume** — always explicit via RPC; UI/user decides.
- **Resume "retry_tool" creates a fresh invocation** — does NOT try to reproduce the original execution environment (e.g., cwd may have changed); this is a design trade-off for simplicity.
- **Checkpoint at tool-result boundary only** — not at LLM message boundary; tool-result is the natural transaction boundary for state mutation.

## Out-of-scope reminders

- No message-level checkpointing.
- No state-hash auto-rebase / divergence resolution.
- No cross-thread queue routing.
- No resume from mid-turn checkpoint replay.
- No queue TTL or pruning.

## Risks and mitigations

- **Risk:** SessionStore write failure during enqueue corrupts queue state. **Mitigation:** wrap in try/catch; on failure, log but still push to in-memory (best-effort) and emit `queue_update`; the user-visible queue is still accurate even if persistence fails. Pre-existing pattern from S08 CompactionEntry persistence.
- **Risk:** Orphan detection false-positives on abandoned turns (user manually killed mid-turn via `abort` but no `halt` entry written). **Mitigation:** `abort()` already writes a `halt` SessionEntry with `halt_reason: "aborted"` (S01 invariant). If any future code path aborts without writing halt, detection surfaces it — which is the correct behavior.
- **Risk:** Checkpoint writes cause latency on fast tool chains. **Mitigation:** SQLite writes are sub-millisecond for append-only; S04 and S08 SessionStore writes already cost zero observable latency. If profiling shows impact, the `every_n_tool_results` setting provides an escape hatch.
- **Risk:** `state_hash` mismatch on resume implies bug. **Mitigation:** log at warn but don't fail resume; future slice can add divergence-resolution if observed in practice.
- **Risk:** Resume "retry_tool" re-invokes a side-effecting tool (e.g., `write_file`) that partially landed before crash. **Mitigation:** user selects strategy explicitly; `inspect` path + `abandon_tool` path exist for this exact case. Document in CLAUDE.md agent guidance.
- **Risk:** N=2 subagent interleaving during interruption detection — parent and subagent both have orphans. **Mitigation:** detection is per-thread; each surfaces independently. Parent's resume doesn't touch subagent's thread.
- **Risk:** `turn_index` ambiguity when detected across compaction boundaries. **Mitigation:** `turn_index` is monotonic within a thread; compaction doesn't reset it (verified via S08 tests). Checkpoint + detection read from the same monotonic space.

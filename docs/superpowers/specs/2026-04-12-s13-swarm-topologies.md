# S13 Spec — Multi-Topology Swarm

Branch: `feat/parity-v0.2-s13-swarm-topologies` off umbrella `feat/coding-agent-parity-v0.2` at `5330b78`.

Lifts S12 primitive subagent surface into four declarative N-worker topologies:
**fan_out**, **sequential**, **race**, **debate**. One declarative tool `Swarm`
plus one runtime API `runtime.runSwarm(...)` that the tool wraps. Topologies
compose on top of `spawnSubagent` — no thread-lineage surgery.

## Surfaces

### src/subagent/swarm.ts (new)

```ts
type SwarmTopology = "fan_out" | "sequential" | "race" | "debate";

interface SwarmTaskSpec {
  prompt: string;
  agent_role?: "subagent" | "coordinator";
  tool_allowlist?: string[];
  permission_mode?: PermissionMode;
  permission_rules_patch?: Rule[];
  system_prompt?: string;
  model?: string;
  metadata?: Record<string, unknown>;
  timeout_ms?: number;
  worktree_path?: string;
  execution_mode?: SubagentExecutionMode;  // default "async"
}

interface SwarmArgs {
  topology: SwarmTopology;
  tasks: SwarmTaskSpec[];        // fan_out/race/debate ≥2; sequential ≥1
  continue_on_error?: boolean;   // sequential only; default false
  judge?: Omit<SwarmTaskSpec, "prompt"> & { prompt_template?: string };
  swarm_timeout_ms?: number;     // default settings.swarm.default_timeout_ms
  swarm_id?: string;
}

interface SwarmTaskResult {
  index: number;
  subagent_id: string;
  status: "completed" | "failed" | "aborted" | "cancelled";
  halt_reason?: string;
  summary?: string;
}

interface SwarmResult {
  swarm_id: string;
  topology: SwarmTopology;
  status: "completed" | "failed" | "aborted" | "timed_out";
  tasks: SwarmTaskResult[];
  winner_index?: number;     // race + debate
  final_summary?: string;    // sequential last; debate judge
  duration_ms: number;
}
```

`runSwarm` is exposed on `AgentRuntime` directly.

### Topology semantics

- **fan_out** — spawn all tasks (`execution_mode: "async"` default). Await every
  terminal via `waitSubagent`. Status = `failed` if any failed; `aborted` if any
  aborted; else `completed`.
- **sequential** — spawn task i, await terminal, append
  `\n\n[Prior task summary: ${summary}]` to task i+1's prompt. Stop on first
  non-`completed` unless `continue_on_error: true`. `final_summary` = last task
  summary.
- **race** — spawn all async. First `completed` wins. On winner terminal, abort
  all others; best-effort wait `race_loser_grace_ms`. Losers' statuses are
  `aborted` or `cancelled`. `winner_index` set; `final_summary` = winner summary.
- **debate** — spawn all async (contenders). On all terminal, synthesize judge
  prompt (default template lists indexed answers). Spawn judge sync,
  `auto_background_after_ms: null`, allowlist inherits parent strip-default
  minus SpawnSubagent/Swarm. Parse `winner:\s*(\d+)` from judge summary →
  `winner_index`; parse failure → `winner_index: -1`, status still `completed`.

### Settings (settings.swarm — additive)

```ts
swarm: {
  default_timeout_ms: 600_000,
  race_loser_grace_ms: 5_000,
  allow_nested: false,
  debate_judge_prompt_template:
    "Given these {N} candidate answers, pick the best and explain. " +
    "Answer with a line `winner: <index>` followed by your reasoning.\n\nAnswers:\n{ANSWERS}",
}
```

### src/tools/swarm.ts (new) — `Swarm` tool

Wraps `runSwarm`. Validates:
- `topology` enum.
- `tasks` length ≥1 (sequential) / ≥2 (fan_out|race|debate).
- Each `tasks[i].prompt` non-empty.
- Worker `tool_allowlist` MUST NOT include `Swarm` when
  `settings.swarm.allow_nested === false` → throws `ESWARM_NESTED_FORBIDDEN`
  before runSwarm.
- Default per-worker `tool_allowlist` = parent set minus
  `strip_tools_by_default` minus `Swarm`.

Lifecycle events bubbled via `runtime.deps.emit`:
`swarm_started`, `swarm_task_spawned`, `swarm_task_completed`,
`swarm_completed`, `swarm_failed`, `swarm_aborted`, `swarm_timed_out`.

### RPC (additive on `RpcContext`)

- `run_swarm` handler → `ctx.onRunSwarm` → `runtime.runSwarm`.
- New event types listed above bubble through `ctx.emitEvent`.

### Abort propagation

- `runtime.abort()` mid-swarm → swarm aborts all in-flight workers via
  `abortSubagent`; resolves with `status: "aborted"`.
- `swarm_timeout_ms` exceeded → aborts in-flight workers; resolves with
  `status: "timed_out"`.

## Success Criteria (12)

1. fan_out happy path (N=3).
2. fan_out partial failure surfaces overall `failed`; siblings still `completed`.
3. sequential summary handoff into next prompt; `final_summary` = last summary.
4. sequential stop-on-fail; later tasks never spawned.
5. sequential `continue_on_error: true`; all 3 entries; status `failed`.
6. race winner cancels losers within grace; `winner_index: 0`.
7. race timeout → `status: "timed_out"`.
8. debate parses `winner: 1`; `winner_index: 1`; `final_summary` = judge summary.
9. debate parse failure → `winner_index: -1`; status `completed`.
10. parent `runtime.abort()` mid-swarm → `swarm_aborted`; result `aborted`.
11. lifecycle events emitted in correct order.
12. nested-swarm rejected (`ESWARM_NESTED_FORBIDDEN`) when allow_nested false.

Plus full-suite green (~1055 from 1035 baseline).

## Out of Scope

- S14 coordinator profiles / scratchpad / restricted worker profiles.
- Topology-result cache (task-hash → TTL).
- Multi-round debate.
- Topology mixing / nested swarms by default.

## Hard Rules

1. No `Co-Authored-By:` trailers.
2. `clean-room/` stays gitignored.
3. No push / PR / master.
4. TDD on live-path. Real `AgentRuntime` parent + scripted-driver workers
   (factory injection). Runtime mocks NOT.
5. S04 Windows tmpdir EBUSY flake accepted.

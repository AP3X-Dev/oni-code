# S14 Spec — Coordinator Mode

Branch: `feat/parity-v0.2-s14-coordinator-mode` off umbrella `feat/coding-agent-parity-v0.2` at `c752381`.

Lifts S13 anonymous-worker topologies into **supervisor-pattern coordination** with named worker profiles, sibling-shared scratchpad, and auto-background-worker defaults. Matches Claude Code CC-10 and goes beyond via declarative profiles + first-class scratchpad channel + auto-background as default.

Composes on top of `runtime.runSwarm` — does NOT reimplement fan_out / sequential logic.

## Surfaces

### src/settings.ts / src/defaults.ts — `settings.coordinator`

```ts
interface WorkerProfile {
  name: string;
  description?: string;
  tool_allowlist?: string[];
  tool_denylist?: string[];
  permission_mode?: PermissionMode;
  permission_rules_patch?: Rule[];
  system_prompt_suffix?: string;
  model?: string;
  default_timeout_ms?: number;
  auto_background_after_ms?: number;
}

interface CoordinatorSettings {
  worker_profiles: Record<string, WorkerProfile>;
  default_auto_background_after_ms: number; // 30_000
  default_timeout_ms: number;               // 900_000
  scratchpad_max_bytes: number;             // 256 * 1024
  scratchpad_max_keys: number;              // 128
  allow_worker_scratchpad_write: boolean;   // true
  allow_nested_coordinators: boolean;       // false
}
```

Seed profiles in `defaults.ts`:

- **researcher** — read-only: `read_file`, `grep_files`, `find_files`, `list_dir`, `ScratchpadRead`, `ScratchpadWrite`, `ScratchpadAppend`. No edit / bash / Swarm / SpawnSubagent / StartCoordinator / plan-mode.
- **implementer** — read + edit + bash + task tools + Scratchpad*. No Swarm / SpawnSubagent / StartCoordinator / plan-mode.
- **reviewer** — read-only + TaskUpdate + Scratchpad*. No edit / bash / Swarm / SpawnSubagent / StartCoordinator.

### src/subagent/scratchpad.ts (new)

```ts
class Scratchpad {
  readonly coordinator_id: string;
  readonly max_bytes: number;
  readonly max_keys: number;
  read(key?: string): string | Record<string, string>;
  write(key: string, value: string): void;   // ESCRATCHPAD_OVERFLOW
  append(key: string, value: string): void;  // ESCRATCHPAD_OVERFLOW
  delete(key: string): boolean;
  snapshot(): Record<string, string>;
  size(): { keys: number; bytes: number };
}

class ScratchpadError extends Error { readonly code: "ESCRATCHPAD_OVERFLOW" | "ESCRATCHPAD_KEY_LIMIT"; }
```

### src/tools/scratchpad.ts (new) — `ScratchpadRead/Write/Append/Delete`

Tools look up scratchpad via worker's `metadata.coordinator_id`. Missing → `ESCRATCHPAD_NO_COORDINATOR`. ScratchpadWrite/Append/Delete gated by `settings.coordinator.allow_worker_scratchpad_write`.

Runtime exposes `coordinatorScratchpadResolver: (coord_id) => Scratchpad | null` accessed via subagentFactory deps (parent emits + allows child toolhost to resolve at call time).

### src/subagent/coordinator.ts (new)

```ts
interface CoordinatorWorkerSpec {
  profile: string;
  prompt: string;
  name?: string;
  auto_background_after_ms?: number;
  worktree_path?: string;
  metadata?: Record<string, unknown>;
  tool_allowlist?: string[];
  permission_rules_patch?: Rule[];
}

interface CoordinatorArgs {
  brief: string;
  workers: CoordinatorWorkerSpec[];
  topology?: "fan_out" | "sequential";
  continue_on_error?: boolean;
  scratchpad_init?: Record<string, string>;
  coordinator_timeout_ms?: number;
  coordinator_id?: string;
}

interface CoordinatorResult {
  coordinator_id: string;
  status: "completed" | "failed" | "aborted" | "timed_out";
  workers: Array<{
    index: number;
    profile: string;
    subagent_id: string;
    status: "completed" | "failed" | "aborted" | "backgrounded" | "cancelled";
    halt_reason?: string;
    summary?: string;
  }>;
  scratchpad_final: Record<string, string>;
  duration_ms: number;
}
```

Semantics:

- Sets `coordinator_brief` state channel (already reserved in state.ts).
- Each worker's system_prompt gets `[Coordinator brief]\n<brief>\n` appended.
- Builds `SwarmTaskSpec[]` by resolving each worker's profile → tool_allowlist / permission / model / auto_background / system_prompt_suffix — merging per-call overrides.
- Injects `metadata.coordinator_id` + `metadata.worker_profile` on every worker.
- Dispatches via `runtime.runSwarm({topology, tasks})` — coordinator itself does not spawn a child runtime.
- Registers abort listener via `runtime.registerAbortListener` for mid-spawn cascade.
- On each worker terminal, updates `workers[i].status`. Auto-backgrounded workers surface as `status: "backgrounded"` — they still count as "terminal for coordinator aggregation".

Events (bubbled via `runtime.deps.emit`):

- `coordinator_started { coordinator_id, topology, worker_count, profiles }`
- `coordinator_worker_backgrounded { coordinator_id, worker_index, subagent_id }`
- `coordinator_completed { coordinator_id, status }`
- `coordinator_failed { coordinator_id, reason }`
- `coordinator_aborted { coordinator_id, reason }`
- `coordinator_timed_out { coordinator_id }`
- `scratchpad_written { coordinator_id, key, bytes }`

### src/tools/coordinator.ts (new) — `StartCoordinator`

Thin async wrapper over `runtime.startCoordinator`. Validates profile names known; rejects nested coordinators when `allow_nested_coordinators === false`.

Errors: `ECOORDINATOR_PROFILE_UNKNOWN`, `ECOORDINATOR_NO_WORKERS`, `EPERMISSION_ESCALATION`, `ECOORDINATOR_NESTED_FORBIDDEN`.

### RPC (additive)

- `start_coordinator` → `ctx.onStartCoordinator`
- `scratchpad_read / scratchpad_write / scratchpad_append / scratchpad_delete` → `ctx.onScratchpad*`
- `list_coordinator_workers` → `ctx.onListCoordinatorWorkers`
- Events above bubble through `ctx.emitEvent`

### Runtime surface

- `runtime.startCoordinator(args): Promise<CoordinatorResult>`
- `runtime.pruneCoordinator({coordinator_id})` — drops scratchpad; terminal-only.
- `runtime.listCoordinatorWorkers({coordinator_id})` — live snapshot.
- `runtime._scratchpads: Map<coordinator_id, Scratchpad>` (private)
- `runtime._coordinatorMeta: Map<coordinator_id, {workers: CoordinatorResult["workers"]; topology}>` (private)

## Success Criteria (13)

1. Seed profiles resolve (`researcher` / `implementer` / `reviewer` registered; unknown tool in allowlist → validation error).
2. Happy path N=3 mixed profiles — all `completed`; scratchpad_final reflects writes.
3. Worker tool restriction — researcher calling `write_file` → permission denied (surfaced through profile tool_allowlist narrowing).
4. Scratchpad read/write round-trip — worker 1 writes key, worker 2 reads it; `scratchpad_written` event.
5. Scratchpad overflow — writing past max_bytes → `ESCRATCHPAD_OVERFLOW`; state unchanged.
6. Scratchpad scope isolation — two concurrent coordinators, A vs B; A's keys invisible to B.
7. Auto-background fires — N=3 with small auto_background_after_ms; `coordinator_worker_backgrounded` event; result entry `status: "backgrounded"`.
8. Unknown profile rejected — `ECOORDINATOR_PROFILE_UNKNOWN`.
9. Escalation rejected — widening permission_rules_patch → `EPERMISSION_ESCALATION`.
10. Sequential chain N=3 — worker 2 sees worker 1's summary; chain stops on first failure unless continue_on_error.
11. Abort cascade — `runtime.abort()` mid-coordinator → workers aborted; scratchpad preserved; `coordinator_aborted` event.
12. Coordinator timeout — `coordinator_timeout_ms: 200` with slow workers → `status: "timed_out"`.
13. Nested coordinator forbidden — profile granting `StartCoordinator` → `ECOORDINATOR_NESTED_FORBIDDEN`.

Full-suite target ~1089 from baseline 1062 (+~27).

## Out of Scope

- Distributed coordinators.
- Scratchpad persistence across process restart.
- Coordinator-of-coordinators (nested).
- Worker-profile hot-reload.
- UI / TUI integration.

## Hard Rules

1. No `Co-Authored-By:` trailers.
2. `clean-room/` stays gitignored.
3. No push / PR / master merge.
4. TDD on live-path. Real `AgentRuntime` parent + scripted-driver factory.
5. S04 Windows tmpdir EBUSY flake accepted.
6. Conventional commits with scope `coordinator` or `s14`.

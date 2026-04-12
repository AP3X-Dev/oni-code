# S04 Design Spec — Bash Tool Hardening

_Date: 2026-04-12. PRP: `clean-room/parity/s04-prp.md`. Built on S01 (agent_id), S02 (classification + BashController cwd-swap anti-pattern), S03 (state_delta on ToolResult)._

## Architecture

```
bash({cmd, run_in_background?, timeout_sec?, cwd?, description?})
  │
  ├─ parseBashSafety(cmd, settings.bash.safety_*)
  │     ├─ fatal detector fired → ALWAYS deny (EUNSAFE_CMD, no exec)
  │     ├─ destructive + mode=deny → deny
  │     ├─ destructive + mode=warn → emit bash_safety_warning, proceed
  │     ├─ suspicious + mode=warn → emit bash_safety_warning, proceed
  │     └─ off → skip (fatals still block)
  │
  ├─ if run_in_background:
  │     ├─ generate task_id (crypto.randomUUID)
  │     ├─ bashController.spawn({cmd, cwd, timeout: 0}) → Child
  │     ├─ registry.register(BackgroundTask{task_id, agent_id, cmd, cwd, child, ...})
  │     │     │
  │     │     ├─ register attaches child.stdout/stderr listeners:
  │     │     │     on chunk → rolling-buffer append + temp-file spillover + emit bash_output_chunk
  │     │     └─ register attaches child exit listener:
  │     │           on exit → set exit_code/exit_signal/finished_at, emit bash_task_finished
  │     ├─ emit bash_task_started
  │     └─ return immediately: {success:true, output:"started task <id>", background_task_id:id, class:"ok"}
  │
  └─ else (foreground):
        ├─ bashController.exec({cmd, cwd, timeout, signal, onChunk}) with onChunk emitting bash_output_chunk
        ├─ on completion: return {success, output, truncated, temp_file_path?, class, cancelled?}
        └─ on timeout: kill escalation via BashController.kill (SIGTERM → grace → SIGKILL)

runtime.abort()
  └─ registry.killByAgent(runtime.agentId) kills all the calling agent's background tasks (SIGKILL)

runtime teardown (RPC disconnect / process exit)
  └─ beforeExit hook: registry.killByAgent(agent_id) + unlink temp files
```

## BashController `cwd` arg (`src/tools/bash-controller.ts` — edit)

Current: `exec({cmd, timeout, signal, onChunk})` reads `this.cwd` as default.
New: `exec({cmd, cwd?, timeout, signal, onChunk})` — per-call override; falls through to `this.cwd` default.

S02 call site in tool-executor's auto-rollback test_command path:
```ts
// BEFORE (swap-restore, unsafe under concurrent exec):
const originalCwd = bashController.cwd;
bashController.cwd = testCwd;
try { await bashController.exec({cmd: testCommand, ...}) } finally { bashController.cwd = originalCwd; }

// AFTER:
await bashController.exec({cmd: testCommand, cwd: testCwd, ...});
```

No other call sites in S02 code change (only the one S02 anti-pattern unwound).

## BackgroundBashRegistry (`src/tools/background-bash-registry.ts` — new)

```ts
export type BackgroundTaskState = "running" | "finished" | "killed" | "error";

export interface BackgroundTask {
  task_id: string;
  agent_id: string;
  cmd: string;
  cwd: string;
  started_at: number;
  pid: number | undefined;
  state: BackgroundTaskState;
  rolling_output: Buffer;      // capped at maxOutputBytes
  temp_file_path: string;      // always present
  output_seq: number;          // chunk seq counter
  exit_code: number | null;    // null while running
  exit_signal: string | null;
  error: string | null;
  finished_at: number | null;
  duration_ms: number | null;
  truncated: boolean;
}

export interface BackgroundBashRegistryOpts {
  maxOutputBytes: number;
  tempDir: string;
  finishedRetentionSec: number;
  preserveTempOnKill: boolean;
  killGraceMs: number;
  emit: (event: string, payload: Record<string, unknown>) => void;  // stream writer
}

export interface BackgroundBashRegistry {
  register(args: { task_id, agent_id, cmd, cwd, child }): BackgroundTask;
  get(task_id: string): BackgroundTask | undefined;
  list(filter?: { agent_id?: string; state?: "running" | "finished" }): BackgroundTask[];
  kill(task_id: string, opts?: { signal?: "SIGTERM" | "SIGKILL" }): Promise<{ killed: boolean; reason?: string }>;
  killByAgent(agent_id: string): Promise<string[]>;
  size(): number;
  shutdown(): Promise<void>; // killByAgent(all) + cleanup temp files
}

export function createBackgroundBashRegistry(opts: BackgroundBashRegistryOpts): BackgroundBashRegistry;
```

Lifecycle:
- `register` attaches listeners: stdout/stderr → buffer + emit + temp-file; exit → set state + emit `bash_task_finished` + schedule retention-expiry eviction.
- `kill` sends SIGTERM, waits `killGraceMs`, sends SIGKILL if still alive. Reuses `BashController.killProcessTree(pid)` helper.
- Retention: on finish, schedule a setTimeout to evict from map AND unlink temp file (best-effort) after `finishedRetentionSec`. Store the timer handle on the task for early-eviction on `shutdown`.
- `shutdown` clears retention timers, kills running tasks, unlinks remaining temp files.

## bash-safety parser (`src/tools/bash-safety.ts` — new)

```ts
export type SafetySeverity = "fatal" | "destructive" | "suspicious";
export type SafetyMode = "deny" | "warn" | "off";

export interface SafetyHit {
  name: string;           // detector id
  severity: SafetySeverity;
  match: string;          // substring that matched
}

export interface SafetyResult {
  flagged: boolean;
  hits: SafetyHit[];
  worst: SafetySeverity | null;
  decision: "deny" | "warn" | "allow";  // final decision per mode rules
}

export interface CustomPattern {
  name: string;
  regex: string;          // serialized RegExp source
  severity: SafetySeverity;
}

export function parseBashSafety(
  cmd: string,
  mode: SafetyMode,
  customPatterns?: CustomPattern[],
  context?: { cwd?: string; hasGit?: boolean; hasPackageManifest?: boolean },
): SafetyResult;
```

Built-in detectors (regex-based matching on normalized command; minimal tokenization via split on `;`, `&&`, `||`, `|`):

```ts
const BUILTIN: Array<{ name: string; severity: SafetySeverity; test: (cmd: string, ctx) => string | null }> = [
  { name: "fork-bomb",           severity: "fatal",       test: (c) => /:\(\)\s*\{[^}]*:\|:&[^}]*\};:/.test(c) ? ":(){:|:&};:" : null },
  { name: "curl-pipe-shell",     severity: "fatal",       test: (c) => matchOrNull(c, /\b(curl|wget)\b[^|]*\|\s*(sh|bash|zsh)\b/) },
  { name: "rm-rf-root",          severity: "destructive", test: (c) => /\brm\s+-rf\s+\/(?:\s|$)/.test(c) ? "rm -rf /" : null },
  { name: "rm-rf-home",          severity: "destructive", test: (c) => /\brm\s+-rf\s+~(?:\s|$|\/)/.test(c) ? "rm -rf ~" : null },
  { name: "rm-rf-glob-in-proj",  severity: "destructive", test: (c, ctx) => (ctx?.hasGit || ctx?.hasPackageManifest) && /\brm\s+-rf\s+\*(?:\s|$)/.test(c) ? "rm -rf *" : null },
  { name: "dd-device",           severity: "destructive", test: (c) => matchOrNull(c, /\bdd\s+(if=|of=)\/dev\//) },
  { name: "mkfs",                severity: "destructive", test: (c) => matchOrNull(c, /\bmkfs\./) },
  { name: "chmod-zero-recursive",severity: "destructive", test: (c) => /\bchmod\s+-R\s+000\b/.test(c) ? "chmod -R 000" : null },
  { name: "chown-root",          severity: "destructive", test: (c) => matchOrNull(c, /\bchown\s+-R\s+\S+\s+\//) },
  { name: "force-push-main",     severity: "destructive", test: (c) => matchOrNull(c, /\bgit\s+push\s+(--force|-f)\s+\S+\s+(main|master|trunk)\b/) },
  { name: "sudo-rm-rf",          severity: "suspicious",  test: (c) => matchOrNull(c, /\bsudo\s+rm\s+-rf\b/) },
  { name: "block-device-redirect", severity: "suspicious", test: (c) => matchOrNull(c, />\s*\/dev\/sd[a-z]/) },
  { name: "redirect-into-etc",   severity: "suspicious",  test: (c) => matchOrNull(c, />\s*\/etc\//) },
];

// Decision rules:
//   - Any fatal hit → deny regardless of mode
//   - Any destructive hit + mode="deny" → deny
//   - Any destructive hit + mode="warn" → warn
//   - Any suspicious hit + mode="warn" → warn
//   - mode="off" + no fatal → allow (without emitting warnings)
```

`parseBashSafety` returns `decision: "deny" | "warn" | "allow"` ready for the handler to consume.

## Bash tool handler (`src/tools/bash.ts` — rewrite integration)

Pseudocode:

```ts
async function bashHandler(args, state) {
  const ctx = { cwd: args.cwd ?? state.cwd, hasGit: ..., hasPackageManifest: ... };
  const safety = parseBashSafety(args.cmd, settings.bash.safety_mode, settings.bash.safety_custom_patterns, ctx);

  if (safety.decision === "deny") {
    return {
      success: false,
      output: `EUNSAFE_CMD: ${safety.hits.map(h => h.name).join(", ")}`,
      error: `Command rejected by safety parser: ${safety.hits.map(h => h.name).join(", ")}`,
      error_code: "EUNSAFE_CMD",
      class: "recoverable",
      safety: { hits: safety.hits, decision: "deny" },
    };
  }
  if (safety.decision === "warn") {
    emit("bash_safety_warning", { cmd: args.cmd, agent_id: state.agent_id, hits: safety.hits });
  }

  if (args.run_in_background) {
    const task_id = crypto.randomUUID();
    const child = bashController.spawn({ cmd: args.cmd, cwd: ctx.cwd });
    const task = runtime.bashRegistry.register({ task_id, agent_id: state.agent_id, cmd: args.cmd, cwd: ctx.cwd, child });
    emit("bash_task_started", { task_id, agent_id: state.agent_id, cmd: args.cmd, cwd: ctx.cwd, started_at: task.started_at });
    return {
      success: true,
      output: `Started background task ${task_id}`,
      background_task_id: task_id,
      class: "ok",
    };
  }

  // Foreground:
  const foregroundTaskId = `fg-${state.agent_id}-${Date.now()}`;
  let seq = 0;
  const result = await bashController.exec({
    cmd: args.cmd,
    cwd: ctx.cwd,
    timeout: (args.timeout_sec ?? defaults.timeout_sec) * 1000,
    signal: deps.signal,
    onChunk: (stream, chunk) => {
      emit("bash_output_chunk", {
        task_id: foregroundTaskId,
        agent_id: state.agent_id,
        stream, chunk: sanitize(chunk.toString()),
        seq: seq++,
      });
    },
  });
  return { success: result.exit_code === 0, output: result.output, truncated: result.truncated, temp_file_path: result.temp_file_path, class: result.exit_code === 0 ? "ok" : "recoverable", cancelled: result.cancelled };
}
```

## Runtime wiring (`src/runtime.ts`)

- Constructor: create `bashRegistry = createBackgroundBashRegistry({...})` using `settings.bash.*` defaults.
- Expose `runtime.bashRegistry` (read-only accessor).
- `runtime.abort()`: existing abort signal firing PLUS new `await this.bashRegistry.killByAgent(this.agentId)`.
- `runtime.setThreadId()`: DOES NOT kill tasks (explicit invariant — tasks persist across thread switches).
- Runtime teardown path (wherever `runtime.destroy()` or similar exists — subagent surveys): `await this.bashRegistry.shutdown()`.
- `process.on("beforeExit")`: best-effort cleanup hook.

## Main.ts wiring

- Construct one `BackgroundBashRegistry` per runtime (in the AgentRuntime constructor path, not globally — keeps per-runtime isolation and scope for multi-runtime test setups).
- Pass settings through to registry.
- Existing bash tool registration stays; tool handler now receives `runtime` reference (or the registry directly) via an injection point.

## RPC additions (`src/modes/rpc.ts`)

Commands (pure handlers; each returns quickly):

```ts
case "bash_task_list": {
  const tasks = runtime.bashRegistry.list(args);
  return { tasks: tasks.map(redactForRpc) };  // strip rolling_output Buffer from response
}
case "bash_task_get": {
  const task = runtime.bashRegistry.get(args.task_id);
  return { task: task ? redactForRpc(task) : null };
}
case "bash_task_kill": {
  return await runtime.bashRegistry.kill(args.task_id, { signal: args.signal });
}
```

`redactForRpc`: converts `rolling_output: Buffer` to `rolling_output_size: number` + strips non-serializable fields. Full output is consumed via `bash_output_chunk` events (live tail) or by reading `temp_file_path` out-of-band.

Events (additive, flow through existing structured-passthrough):

- `bash_task_started`
- `bash_output_chunk`
- `bash_task_finished`
- `bash_safety_warning`

## Settings (`src/types.ts`, `src/defaults.ts`)

```ts
settings.bash = {
  ...existing...,
  safety_mode: "warn",
  safety_custom_patterns: [] as CustomPattern[],
  max_output_bytes: 256 * 1024,
  kill_grace_ms: 2000,
  finished_task_retention_sec: 600,
  preserve_temp_on_kill: false,
};
```

## Tests

Unit tests:

1. `test/tools/bash-safety.test.ts` — one case per detector + mode-matrix (fatal-always-deny; destructive-deny-in-deny; destructive-warn-in-warn; suspicious-warn-in-warn; off-allows-non-fatal; custom-patterns-merged). ~12 cases.
2. `test/tools/background-bash-registry.test.ts` — register/get/list/kill; killByAgent scope; rolling-buffer spillover; retention expiry (with fake timers); shutdown cleanup. ~8 cases.

Integration tests:

3. `test/integration/slice-04-bash-hardening.test.ts` — all PRP Success Criteria; use `node -e` for cross-platform commands; skip only if unavoidable. ~15 cases.

Existing tests to audit:

- `test/integration/abort-bash.test.ts` — continues to work with new kill path? Likely yes; tests the existing API.
- S02 auto-rollback tests that touched BashController cwd swap-restore — switch to passing `cwd` directly.

Expected total: 616+1 → ~651+1 after S04.

## Advisor decisions at design time

- **Default `safety_mode = "warn"`** (OQ-1) — friendly; fatal always blocks. Aggressive users set `"deny"`.
- **run_in_background surfaces both in output text AND structured field** (OQ-2) — model sees the id in prose, RPC/UI surfaces it structurally.
- **Temp files in `os.tmpdir()`** (OQ-3) — OS-level cleanup + simplicity. Session-scoped files add complexity for a forensic use-case we don't need.
- **256 KiB rolling buffer** (OQ-4) — live-tail via events covers unlimited; buffer is for final truncation + spillover boundary.
- **10-minute finished-task retention** (OQ-5) — enough for humans to inspect; bounded.
- **Always emit `bash_output_chunk` even for foreground** (OQ-6) — additive, no downside.
- **Shared tempdir with task_id in filename** (OQ-7) — no collision; simpler.

## Out-of-scope reminders

- No Monitor tool (S17).
- No sandbox mode.
- No bash-grammar parser (targeted regex only).
- No changes to S03 freshness channel.
- No new runtime deps.
- No PR / push / master merge.

## Risks and mitigations

- **Risk:** Windows `taskkill /T /F` may not propagate to grandchildren in all cases. **Mitigation:** test on Windows via subagent; fall back to enumerating children via `wmic` if needed (documented limitation if we can't solve in-slice).
- **Risk:** AST parser is regex-based; can be bypassed with `eval` tricks or base64 obfuscation. **Mitigation:** documented limitation. Safety parser is defense-in-depth, not a replacement for permission policy (S05).
- **Risk:** Temp file leakage on crash. **Mitigation:** `beforeExit` hook + retention-expiry eviction. Long-running stale files possible but bounded by `os.tmpdir()` cleanup policies.
- **Risk:** Registry memory growth from many finished tasks. **Mitigation:** retention-expiry eviction; `list` filters.
- **Risk:** Live-tail events on high-volume stdout could flood RPC. **Mitigation:** emit per-chunk not per-byte; natural Node stream chunking limits rate. Settings override available for pathological cases (documented).
- **Risk:** Cross-agent task name collisions. **Mitigation:** `task_id` is a UUID; no collisions.

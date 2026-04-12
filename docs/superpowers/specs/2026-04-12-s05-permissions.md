# S05 Design Spec — Permissions Vertical

_Date: 2026-04-12. PRP: `clean-room/parity/s05-prp.md`. Built on S01 (agent_id/agent_role/parent_agent_id state), S02 (policy_blocked ToolResultClass reserved), S04 (parseBashSafety integration)._

## Architecture

```
tool_executor (pre-handler)
  │
  ├─ build EvaluationContext from state:
  │   {agent_id, agent_role, parent_agent_id, cwd, tool, args, thread_id}
  │
  ├─ permissionManager.evaluate(tool, args, ctx) → decision
  │     │
  │     ├─ walk rules (CLI → local → project → user → built-in defaults) — first match wins
  │     │   matchers: tool glob, path glob, args regex, role scope
  │     ├─ if subagent: walk parent's rules-as-if-root, filter by subagent_restricted_tools
  │     ├─ no match → mode default (auto/interactive/plan/deny/allow)
  │     ├─ sensitive check (BUILTIN_SENSITIVE_PATTERNS + bash safety hits from parseBashSafety for bash tool)
  │     │   → bump non-deny → prompt (unless explicit allow rule matched)
  │     └─ return {effect, reason, matched_rule?, source?, sensitive_hits?}
  │
  ├─ allow → dispatch handler (existing flow unchanged)
  ├─ deny → emit permission_denied → return ToolResult{class:"policy_blocked", ...}
  └─ prompt:
     ├─ prompt_id = crypto.randomUUID()
     ├─ emit permission_prompt{prompt_id, agent_id, ...}
     ├─ await runtime.permissionPromptRegistry.await(prompt_id, ctx, timeout)
     │    timeout → fail-closed deny + permission_timeout event
     │    RPC permission_decide({prompt_id, effect}) → resolves registry promise
     ├─ effect="always_allow" → persist sticky rule via permissionManager.addRule(..., "local"); treat as allow
     ├─ effect="allow" → emit permission_granted (if audit=all); dispatch handler
     └─ effect="deny" → emit permission_denied; return policy_blocked
```

## PermissionManager (`src/permissions/manager.ts` — new)

```ts
export type RuleSource = "cli" | "local" | "project" | "user" | "managed" | "builtin";

export interface Rule {
  id: string;
  tool?: string | string[];
  path?: string | string[];
  args_match?: Record<string, string>;         // regex strings
  roles?: Array<"root" | "subagent" | "coordinator">;
  effect: "allow" | "deny" | "prompt";
  reason?: string;
  sticky?: boolean;
  source: RuleSource;
}

export interface EvaluationContext {
  agent_id: string;
  agent_role: "root" | "subagent" | "coordinator";
  parent_agent_id: string | null;
  cwd: string;
  tool: string;
  args: unknown;
  thread_id?: string;
}

export interface PermissionDecision {
  effect: "allow" | "deny" | "prompt";
  reason: string;
  matched_rule?: string;
  source?: RuleSource | "mode_default" | "sensitive" | "prompt";
  sensitive_hits?: string[];
}

export interface PermissionManagerOpts {
  getSettings: () => Settings;                            // thunk for live reads
  sessionStore?: SessionStore;
  writeLocalRule: (rule: Rule) => Promise<void>;
  removeLocalRule: (ruleId: string) => Promise<boolean>;
  readLocalRules: () => Rule[];
  emit: (event: string, payload: Record<string, unknown>) => void;
  registerPendingPrompt: (promptId: string, ctx: EvaluationContext, timeoutMs: number) => Promise<PermissionDecision>;
  bashSafety?: (cmd: string, mode: string, custom: CustomPattern[], context?: object) => SafetyResult;
}

export interface PermissionManager {
  evaluate(tool: string, args: unknown, ctx: EvaluationContext): Promise<PermissionDecision>;
  addRule(rule: Omit<Rule, "id" | "source">, scope: "local"): Promise<{rule_id: string}>;
  deleteRule(rule_id: string, scope: "local"): Promise<{deleted: boolean}>;
  listRules(scope?: RuleSource): Rule[];
  setMode(mode: PermissionMode): { previous_mode: PermissionMode; mode: PermissionMode };
  getMode(): PermissionMode;
  snapshot(): { mode: PermissionMode; rules: Rule[] };
}

export function createPermissionManager(opts: PermissionManagerOpts): PermissionManager;
```

Internal state: `{mode, rulesBySource: Map<RuleSource, Rule[]>, ruleOrder: RuleSource[]}`.

Ordered sources for evaluation: `["cli", "local", "project", "user", "managed", "builtin"]`. Each `addRule` with scope="local" appends to the `local` bucket.

## Rule matcher (`src/permissions/rules.ts` — new)

```ts
export function matchesRule(rule: Rule, ctx: EvaluationContext): boolean;
// checks rule.roles vs ctx.agent_role
// checks rule.tool against ctx.tool via glob
// checks rule.path against arg-path via glob (extracts path from args: args.path / args.file_path / args.file / args.target)
// checks rule.args_match regex set against String(args[key])
// empty matchers = match anything at that layer (must be explicit)

// Minimal glob matcher (~25 LOC): support *, **, ?, simple char classes. No brace expansion (can add later).
export function globMatch(pattern: string, value: string): boolean;
```

Inline glob. POSIX-style; converts Windows paths to forward slashes for matching (`path.posix`-flavored).

## Sensitive detector (`src/permissions/sensitive.ts` — new)

```ts
export const BUILTIN_SENSITIVE_PATTERNS: string[] = [
  "**/.ssh/**",
  "**/.env*",
  "**/.aws/**",
  "**/credentials*",
  "**/*.key",
  "**/*.pem",
  "**/*.pfx",
  "**/*.p12",
  "**/.oni/**",
];

export function detectSensitive(
  tool: string,
  args: unknown,
  extraPatterns: string[] = [],
  bashSafety?: SafetyResult,
): string[]; // returns list of pattern names that matched
```

For the `bash` tool, if `bashSafety` (computed by caller via `parseBashSafety`) has hits of severity `destructive` or `fatal`, include their names as sensitive hits.

## Storage (`src/permissions/storage.ts` — new)

```ts
export interface PermissionStorage {
  load(): Promise<Rule[]>;
  append(rule: Rule): Promise<void>;
  remove(rule_id: string): Promise<boolean>;
  clear(): Promise<void>;
}

export function createPermissionStorage(localPath: string): PermissionStorage;
```

Atomic writes via temp-file + rename. Schema: `{version: 1, rules: Rule[]}`.

## Tool-executor integration (`src/nodes/tool-executor.ts` — edit)

Pre-handler:

```ts
const ctx: EvaluationContext = {
  agent_id: state.agent_id,
  agent_role: state.agent_role,
  parent_agent_id: state.parent_agent_id,
  cwd: deps.cwd,
  tool: call.name,
  args: call.args,
  thread_id: deps.getThreadId?.() ?? undefined,
};

const decision = await deps.permissionManager.evaluate(call.name, call.args, ctx);

if (decision.effect === "deny") {
  deps.emit("permission_denied", { agent_id: state.agent_id, tool: call.name, reason: decision.reason, matched_rule: decision.matched_rule });
  audit(state, ctx, decision, "deny");
  return { success: false, output: decision.reason, error_code: "EPOLICY", class: "policy_blocked" };
}

if (decision.effect === "prompt") {
  const promptId = crypto.randomUUID();
  deps.emit("permission_prompt", { prompt_id: promptId, agent_id: state.agent_id, agent_role: state.agent_role, tool: call.name, args_summary: summarizeArgs(call.args), cwd: deps.cwd, sensitive_hits: decision.sensitive_hits });
  const resolved = await deps.runtime.permissionPromptRegistry.await(promptId, ctx, settings.permissions.prompt_timeout_ms);
  if (resolved.effect === "deny") {
    deps.emit("permission_denied", {...});
    audit(state, ctx, resolved, "deny");
    return { success: false, output: resolved.reason ?? "denied by user", error_code: "EPOLICY", class: "policy_blocked" };
  }
  // always_allow: persist rule first
  if (resolved.source === "prompt" && resolved.effect === "allow" && resolved.reason?.startsWith("always_allow")) {
    await deps.permissionManager.addRule({ tool: call.name, ..., effect: "allow", sticky: true, reason: "user_always_allow" }, "local");
  }
  // fallthrough to allow
}

// allow (or resolved allow): proceed with existing handler dispatch
if (settings.permissions.audit === "all") {
  deps.emit("permission_granted", {...});
  audit(state, ctx, decision, "allow");
}
```

## Runtime (`src/runtime.ts` — edit)

- New field: `permissionPromptRegistry: Map<prompt_id, PendingPrompt>`.
- New method: `permissionPromptRegistry.await(prompt_id, ctx, timeoutMs): Promise<PermissionDecision>` — registers promise with timeout; `permission_decide` resolves it.
- New method: `resolvePermissionPrompt(prompt_id, effect, reason?): boolean` — called by RPC command handler.
- `abort()` — for all pending prompts where ctx.agent_id === this.agentId, reject with `deny` + emit `permission_timeout`/`permission_denied`.
- `setThreadId()` — does NOT cancel pending prompts.
- `destroy()` — reject all pending prompts (parent runtime teardown).

Simple implementation (not a full abstracted registry class):

```ts
private _prompts: Map<string, { resolve, reject, timeout, agent_id }> = new Map();

async awaitPrompt(promptId, ctx, timeoutMs): Promise<PermissionDecision> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      this._prompts.delete(promptId);
      this.emit("permission_timeout", { prompt_id: promptId, agent_id: ctx.agent_id, tool: ctx.tool });
      resolve({ effect: "deny", reason: "prompt_timeout", source: "prompt" });
    }, timeoutMs);
    this._prompts.set(promptId, { resolve, reject, timeout, agent_id: ctx.agent_id });
  });
}

resolvePrompt(promptId, effect, reason) {
  const pending = this._prompts.get(promptId);
  if (!pending) return false;
  clearTimeout(pending.timeout);
  this._prompts.delete(promptId);
  pending.resolve({ effect, reason: reason ?? `user_${effect}`, source: "prompt" });
  return true;
}

// in abort():
for (const [id, p] of this._prompts.entries()) {
  if (p.agent_id !== this.agentId) continue;
  clearTimeout(p.timeout);
  this._prompts.delete(id);
  p.resolve({ effect: "deny", reason: "aborted", source: "prompt" });
}
```

## RPC (`src/modes/rpc.ts` — edit)

5 new commands delegating to manager or runtime:

```ts
case "set_permission_mode": {
  const { previous_mode, mode } = permissionManager.setMode(args.mode);
  return { previous_mode, mode };
}
case "set_permission_rule": {
  const { rule_id } = await permissionManager.addRule(args.rule, args.scope ?? "local");
  return { rule_id, source: args.scope ?? "local" };
}
case "delete_permission_rule": {
  const { deleted } = await permissionManager.deleteRule(args.rule_id, args.scope ?? "local");
  return { deleted };
}
case "list_permission_rules": {
  return { rules: permissionManager.listRules(args.scope) };
}
case "permission_decide": {
  const ok = runtime.resolvePermissionPrompt(args.prompt_id, args.effect, args.reason);
  return { ack: ok };
}
```

Events (all via existing structured passthrough).

## SessionStore entry

New kind `"permission_decision"` — type-level addition; payload structure per PRP §FR-22.

## Settings

```ts
settings.permissions = {
  mode: "interactive",                         // "auto" | "interactive" | "plan" | "deny" | "allow"
  rules: [] as Rule[],                         // project-scoped rules from settings.json
  prompt_timeout_ms: 60000,
  audit: "deny_only",                          // "all" | "deny_only" | "off"
  subagent_restricted_tools: [] as string[],
  sensitive_paths_extend: [] as string[],
};
```

## Main.ts wiring

- Construct `PermissionStorage(".oni/permissions.json")`.
- Construct `PermissionManager({getSettings, sessionStore, writeLocalRule, emit, registerPendingPrompt, bashSafety: parseBashSafety})`.
- Pass manager into tool-executor deps.
- Pass runtime into manager for `registerPendingPrompt`.
- Build `localRules = await storage.load()`; add to manager via `addRule(scope:"local")` loop or pre-seed constructor.

## Tests

Unit:
1. `test/permissions/rules.test.ts` — glob matcher (*, **, ?); rule matcher (tool/path/args_match/roles combos); empty-matcher semantics. ~10 cases.
2. `test/permissions/sensitive.test.ts` — 9 built-in patterns hit + negative match + bash-safety hit integration. ~10 cases.
3. `test/permissions/manager.test.ts` — setMode/getMode; addRule/deleteRule/listRules; evaluate order-precedence; inheritance-chain for subagent; mode-default fallback. ~10 cases.

Integration: `test/integration/slice-05-permissions.test.ts` — 17 cases per PRP Success Criteria.

Expected: 658+1 → ~695+1 (+37).

## Advisor decisions at design time

- **Default mode = `"interactive"`** (OQ-1). CC uses `ask`; same intent.
- **Prompt timeout = 60s** (OQ-2). Generous; configurable.
- **Audit = `"deny_only"`** (OQ-3). Balance.
- **`subagent_restricted_tools` default empty** (OQ-4). Machinery in place; S12 refines.
- **Inline glob matcher** (OQ-5). No dep.
- **Start with 9 built-in sensitive patterns** (OQ-6). Extensible via `sensitive_paths_extend`.
- **`always_allow` → local scope** (OQ-7). User can promote manually via `set_permission_rule({scope:"user"})`.
- **First-match-wins semantics** (not highest-severity wins) — simpler; matches CC; users compose by ordering rules carefully.
- **Fail-closed timeout** — silence ≠ consent.
- **Sensitive bump is additive** — explicit allow still wins.

## Risks and mitigations

- **Risk:** Tool-executor awaiting a prompt blocks the turn. **Mitigation:** single-runtime has one turn at a time anyway; async prompt is deliberate. Test verifies parent-prompt doesn't block sibling subagent's unrelated tool calls (different runtime).
- **Risk:** Prompt flood on a noisy model. **Mitigation:** `always_allow` shorts; modes can tighten to `auto` + explicit allows.
- **Risk:** Rule eval O(rules × matchers) on hot path. **Mitigation:** typical rule count <50; worst-case still ms-scale. If profiling shows an issue, add path-prefix index later.
- **Risk:** Settings hot-reload mid-prompt creates stale rule snapshots. **Mitigation:** evaluation uses a snapshot at `evaluate()` entry; hot-reload effect applies to next evaluate.
- **Risk:** `.oni/permissions.json` concurrent write corruption. **Mitigation:** atomic temp-file + rename; single-writer per process.
- **Risk:** Smoke test breaks (interactive mode blocks the respond PONG path). **Mitigation:** PONG path uses no tools; mode only applies to tool dispatch. Smoke still works.

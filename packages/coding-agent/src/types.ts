/**
 * Shared types for @oni.bot/coding-agent.
 *
 * Kept implementation-free. Nothing here imports runtime code from `@oni.bot/core`
 * beyond type-only imports, so this module can be consumed from the public SDK.
 */

// ---------------------------------------------------------------------------
// Messages & tool calls
// ---------------------------------------------------------------------------

/**
 * Local mirror of the shape we rely on from `@oni.bot/core/messages`.
 * We avoid re-exporting the core `Message` type here to keep this file
 * dependency-free (the SDK uses this same type; core may be unavailable at
 * type-resolve time for some downstream consumers).
 */
export type MessageRole = "system" | "user" | "assistant" | "tool";

export type MessageContent =
  | string
  | Array<
      | { type: "text"; text: string }
      | { type: "tool_use"; id: string; name: string; input: unknown }
      | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean }
      | { type: "thinking"; text: string }
    >;

export type Message = {
  id?: string;
  role: MessageRole;
  content: MessageContent;
  /** Free-form per-provider metadata (usage, stop-reason, etc.). */
  meta?: Record<string, unknown>;
};

export type ToolCall = {
  id: string;
  name: string;
  args: Record<string, unknown>;
};

/**
 * S02 — classification emitted alongside every tool result. The tool-executor
 * is the single classification authority: handlers declare what happened
 * (via `class` on their return or by throwing), the executor decides retry /
 * halt / rollback / emit. All eight values are declared; only the first four
 * are emitted by S02 code. The others are reserved for S05 (permissions),
 * S12 (subagents / worktrees), and S13/S14 (coordinators) — declaring them
 * now means those slices do not need to change this union.
 */
export type ToolResultClass =
  | "ok"
  | "transient"
  | "recoverable"
  | "unrecoverable"
  | "policy_blocked"
  | "subagent_failed"
  | "coordinator_aborted"
  | "worktree_conflict";

export type ToolResult =
  | { tool_name: string; success: true; output: string; details?: Record<string, unknown>; class?: ToolResultClass }
  | { tool_name: string; success: false; error: string; error_code?: string; class?: ToolResultClass };

// ---------------------------------------------------------------------------
// Permissions (S05)
// ---------------------------------------------------------------------------

/**
 * Where a rule was loaded from. Evaluation walks these in the listed order.
 *
 * S12a — `"spawn"` is added for subagent forks: `PermissionManager.fork`
 * appends `rules_patch` into a dedicated `spawn` bucket that sits between
 * `cli` and `local` in precedence. Spawn rules cannot widen parent scope
 * (enforced by `fork` — mode narrowing only; appended rules may only add
 * constraints, effect evaluation already honors first-match-wins).
 */
export type RuleSource = "cli" | "spawn" | "local" | "project" | "user" | "managed" | "builtin";

/** Permission mode set on `settings.permissions.mode`. */
export type PermissionMode = "auto" | "interactive" | "plan" | "deny" | "allow";

/** Agent role — mirrors `CodingAgentState.agent_role`. */
export type AgentRoleLike = "root" | "subagent" | "coordinator";

/** A permission rule. Data-only; evaluation happens in `PermissionManager.evaluate`. */
export interface Rule {
  /** Auto-generated at addRule if omitted. */
  id: string;
  /** Glob(s) over tool name. */
  tool?: string | string[];
  /** Glob(s) over resolved target path argument. */
  path?: string | string[];
  /** Shallow arg key → regex-source match (applied over `String(args[key])`). */
  args_match?: Record<string, string>;
  /** Role scope; absent/empty matches all roles. */
  roles?: Array<AgentRoleLike>;
  /** Decision applied when this rule matches. */
  effect: "allow" | "deny" | "prompt";
  /** Human-readable reason for audit. */
  reason?: string;
  /** When true, `always_allow` prompts persist this rule to `.oni/permissions.json`. */
  sticky?: boolean;
  /** Source bucket; supplied by PermissionManager at construction / addRule. */
  source: RuleSource;
}

/** Runtime-built context supplied to `evaluate`. */
export interface EvaluationContext {
  agent_id: string;
  agent_role: AgentRoleLike;
  parent_agent_id: string | null;
  cwd: string;
  tool: string;
  args: unknown;
  thread_id?: string;
}

/** Result of `PermissionManager.evaluate`. */
export interface PermissionDecision {
  effect: "allow" | "deny" | "prompt";
  reason: string;
  matched_rule?: string;
  source?: RuleSource | "mode_default" | "sensitive" | "prompt";
  sensitive_hits?: string[];
}

/** LLM-compatible tool schema. Shape mirrors JSON-Schema so TypeBox outputs pass straight through. */
export type ToolSchema = {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
};

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

export type Skill = {
  name: string;
  description: string;
  /** Absolute path to the markdown file. */
  path: string;
  /** Resolved origin — tells the loader where first-wins dedupe picked this skill from. */
  source: "project" | "global" | "package";
  disableModelInvocation: boolean;
  body: string;
};

// ---------------------------------------------------------------------------
// Settings (PRP §7 — keep in lockstep with defaults.ts)
// ---------------------------------------------------------------------------

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type Settings = {
  // system prompt — consumed by buildSystemPrompt(). `override` replaces the
  // default base prompt (equivalent to --system-prompt); `append` is appended
  // after the file-based APPEND_SYSTEM chain (and is trumped by the
  // --append-system-prompt CLI flag). Both are optional.
  system_prompt?: {
    override?: string;
    append?: string;
  };

  // model & thinking
  default_provider?: string;
  default_model?: string;
  default_thinking_level: ThinkingLevel;
  thinking_budgets?: Record<string, number>;
  hide_thinking_block: boolean;

  /**
   * Opt-8 Item #18 — provider credential hardening. When omitted (or
   * `allow_shell_credentials` is `false`), `!shell-cmd` values in
   * provider-registry `apiKey` fields are refused with
   * `EPROVIDERS_SHELL_DISABLED`. Opt in explicitly for the password-
   * manager-backed-key workflow (`!pass show ...`, `!1password ...`).
   */
  providers?: {
    allow_shell_credentials?: boolean;
  };

  // UI & display
  theme: string;
  quiet_startup: boolean;
  collapse_changelog: boolean;
  double_escape_action: "tree" | "fork" | "none";
  tree_filter_mode: "default" | "no-tools" | "user-only" | "labeled-only" | "all";
  editor_padding_x: number;
  autocomplete_max_visible: number;
  show_hardware_cursor: boolean;

  // compaction
  compaction: {
    enabled: boolean;
    reserve_tokens: number;
    keep_recent_tokens: number;
    /** S08 — cap for summary output tokens; retry-with-stricter-prompt if exceeded (max 2 attempts). */
    max_summary_tokens: number;
    /** S08 — optional cheaper model override for summarization. When empty/undefined, the primary turn model is used. */
    summary_model?: string;
    /** S08 — how many of the most recently-touched files to restore as synthetic tool messages after compaction. */
    restore_files_top_k: number;
    /** S08 — per-restored-file snippet byte cap (head-slice). */
    restore_file_max_bytes: number;
    /** S08 — total bytes budget across all restored file snippets; lowest-ranked dropped if over. */
    restore_bytes_budget: number;
    /** S08 — escalation ladder multipliers applied to `keep_recent_tokens` at levels 1/2/3. */
    escalation_steps: [number, number, number];
    /** S08 — target cap for subagent result-brief output tokens. */
    subagent_brief_max_tokens: number;
  };

  // branch summary
  branch_summary: {
    reserve_tokens: number;
    skip_prompt: boolean;
  };

  // retry
  retry: {
    enabled: boolean;
    max_retries: number;
    base_delay_ms: number;
    max_delay_ms: number;
  };

  // message delivery
  steering_mode: "all" | "one-at-a-time";
  follow_up_mode: "all" | "one-at-a-time";
  hitl_mode: boolean;

  // terminal & images
  terminal: {
    show_images: boolean;
    clear_on_shrink: boolean;
  };
  images: {
    auto_resize: boolean;
    block_images: boolean;
  };

  // shell
  shell_path?: string;
  shell_command_prefix?: string;
  npm_command?: string[];

  // sessions
  session_dir?: string;

  // model cycling
  enabled_models?: string[];

  // markdown
  markdown: {
    code_block_indent: string;
  };

  // resources
  packages: Array<
    | string
    | {
        source: string;
        skills?: string[];
        extensions?: string[];
        prompts?: string[];
        themes?: string[];
      }
  >;
  extensions: string[];
  skills: string[];
  prompts: string[];
  themes: string[];
  enable_skill_commands: boolean;

  /**
   * S07 — structured Skills v2 config. Named `skill_settings` (not `skills`)
   * to avoid colliding with the existing `skills: string[]` package-style
   * references field. Additive; all defaults are safe.
   */
  skill_settings: {
    /** Max depth for Skill-tool recursion (per-turn). Defaults to 5. */
    max_invocation_depth: number;
    /** Embedding ranker flag — reserved; unimplemented in S07. */
    embedding_ranker: { enabled: boolean };
    /** Optional absolute path to a bundled-skills directory. Absent = none. */
    bundled_dir?: string;
  };

  // devtools
  devtools_enabled: boolean;
  devtools_port: number;

  // loop discipline (S01) — turn cap + divergence detector config
  loop: {
    max_turns_by_role: {
      root: number;
      subagent: number;
      coordinator: number;
    };
    dedup_window: number;
    read_only_tools: string[];
  };

  // S02 — tool-level classification + retry policy
  tools: {
    /** Max retries issued at the tool-executor level when a handler returns `class:"transient"`. */
    transient_retries: number;
    /**
     * Regex source strings. When a handler throws, the tool-executor matches
     * the exception message against every pattern; a match classifies the
     * error as `"unrecoverable"` (→ halt turn). No match → `"recoverable"`.
     */
    unrecoverable_error_patterns: string[];
  };

  // S02 — edit / rollback policy
  edit: {
    /** When both this and `test_command` are set, a failing test after a successful edit triggers rollback. */
    auto_rollback_on_test_fail: boolean;
    /** Command to run after every successful `edit_file`. Null = no verification. */
    test_command: string | null;
    /** Timeout for `test_command` in ms. */
    test_timeout_ms: number;
    /** cwd for the verification command. Null = `runtime.cwd`. */
    test_cwd: string | null;
    /** Per-file pre-image cap for the rollback ledger. Entries exceeding this are flagged `over_cap` and skipped at replay. */
    max_ledger_bytes_per_file: number;
    /**
     * How many turns of ledger to retain. `0` clears at the start of the next turn.
     * Values > 0 are reserved for a future "undo history" slice.
     */
    preserve_ledger_turns: number;
    // S03 — freshness + exact-match + verify
    /** Freshness guard mode for `edit_file`: `"strict"` rejects stale edits, `"warn"` emits an event and proceeds, `"off"` skips the guard. */
    freshness_mode: "strict" | "warn" | "off";
    /** TTL (ms) after which a freshness entry is treated as missing. `0` = never expires. */
    freshness_ttl_ms: number;
    /** Two-layer fuzzy opt-in — when `true`, per-call `allow_fuzzy: true` can fall back to normalized matching. Default `false`: exact match only. */
    allow_fuzzy: boolean;
    /** When `true`, post-write hash-compare mismatches classify as `"unrecoverable"` and halt the turn. Default `false` = `"recoverable"`. */
    verify_fatal: boolean;
    /** Files above this byte cap skip sha256 capture at freshness time; strict mode falls back to mtime-only for them. */
    max_freshness_file_bytes: number;
  };

  // S05 — permissions layer (rule engine, modes, sensitive patterns, audit).
  // Every tool dispatch is gated by `PermissionManager.evaluate` before
  // reaching its handler. `rules` is scope `"project"` (loaded from
  // `.oni/settings.json`); user/CLI/local rules are threaded in at
  // construction and not settable from settings.
  permissions: {
    /**
     * `"auto"` — rules decide; no match + non-sensitive → allow.
     * `"interactive"` (default) — rules decide; no match + non-sensitive → prompt.
     * `"plan"` — write-side tools deny; read-side allow.
     * `"deny"` — deny all except explicit allow rules.
     * `"allow"` — allow all except explicit deny rules (escape hatch).
     */
    mode: PermissionMode;
    /** Project-scoped rules (from `.oni/settings.json`). */
    rules: Rule[];
    /** Default 60_000. Fail-closed to deny on timeout. */
    prompt_timeout_ms: number;
    /** `"all"` = audit every allow+deny; `"deny_only"` = deny only; `"off"` = none. */
    audit: "all" | "deny_only" | "off";
    /** Tools denied when `roles:["subagent"]` context evaluates. Empty in S05; refined in S12. */
    subagent_restricted_tools: string[];
    /** Additional glob patterns appended to `BUILTIN_SENSITIVE_PATTERNS`. */
    sensitive_paths_extend: string[];
  };

  // S06 — hooks system. Subprocess lifecycle-event hooks registered per-event
  // in settings. See `hooks/types.ts` for the full shape; this is a mirror
  // so `Settings` stays the single source of truth for the type surface.
  hooks: {
    /** Default per-hook timeout (10 min — matches Claude Code). */
    default_timeout_ms: number;
    /** `"log"` (default) = record errors, continue. `"block"` = escalate errors to blockers. */
    fail_mode: "log" | "block";
    /**
     * Per-event hook lists. Key is a `HookEventName`; value is an array of
     * `HookSpec`. Missing or empty keys = no hooks for that event.
     */
    events: Record<string, Array<{
      name?: string;
      command: string;
      matcher?: { tool?: string | string[]; path?: string | string[] };
      onlyOnRoles?: AgentRoleLike[];
      timeout_ms?: number;
      env?: Record<string, string>;
      cwd?: string;
    }>>;
  };

  // S09 — intra-turn checkpoint emission (every tool-result boundary) +
  // interrupted-turn detection on runtime construction. All additive and
  // default-on; disable `detection_on_startup` for ephemeral CI stores.
  checkpoint: {
    /** When false, `emitCheckpoint` is a no-op; no `checkpoint` SessionEntries written. */
    enabled: boolean;
    /** Write a checkpoint every Nth tool result (1 = every). `0` disables; `>=1` honored. */
    every_n_tool_results: number;
    /** When true, runtime construction / `setThreadId` runs `detectInterruptedTurns` scoped to the thread. */
    detection_on_startup: boolean;
  };

  // S09 — per-thread durable queues for steer / follow_up. When disabled,
  // queues revert to pre-S09 in-memory-only behavior (escape hatch for tests).
  queue_durability: {
    enabled: boolean;
  };

  // S10 — plan-mode settings. Controls the two-phase plan→execute workflow:
  // EnterPlanMode locks writes, ExitPlanMode restores mode and (if approved)
  // anchors a checkpoint for rollback. Exempt paths (default `.oni/plan.md`)
  // are the only writable targets while plan mode is active.
  plan_mode: {
    /** When false, EnterPlanMode/ExitPlanMode tools are not registered. */
    enabled: boolean;
    /** Relative to cwd. Default `.oni/plan.md`. */
    plan_file_path: string;
    /** Glob patterns; when mode is "plan", write_file/edit_file targeting one of these is allowed. */
    writable_paths: string[];
    /** When true, ExitPlanMode({approved:true}) writes a `plan_execute_anchor` checkpoint SessionEntry. */
    auto_checkpoint_on_exit: boolean;
    /** When true, write-denial reasons guide the model to call ExitPlanMode. */
    require_explicit_exit: boolean;
  };

  // S11 — task tracking (TodoWrite/TaskCreate state machine). Additive;
  // when disabled, tools not registered and runtime methods throw.
  tasks: TasksSettings;

  // S12 — subagent foundation. Governs SpawnSubagent + related tools, the
  // subagent runtime surface, worktree execution, and lineage caps. When
  // `enabled: false`, subagent tools are not registered and
  // `runtime.spawnSubagent` throws. Multi-agent swarm work (S13+) layers on
  // top of this.
  subagent: SubagentSettings;

  // S13 — multi-topology swarm orchestration. Governs `Swarm` tool +
  // `runtime.runSwarm` + `run_swarm` RPC. Composes on top of the S12
  // subagent surface; when `settings.subagent.enabled` is false, swarm work
  // also falls back to "not wired" errors.
  swarm: SwarmSettings;

  // S14 — coordinator mode. Supervisor pattern on top of S13 swarm topologies
  // with declarative worker profiles, sibling-shared scratchpad, and auto-
  // background-worker defaults. Composes on top of S12+S13 surfaces.
  coordinator: CoordinatorSettings;

  // S15 — language-server-protocol client. Governs the `LspGotoDefinition` /
  // `LspFindReferences` / `LspHover` / `LspWorkspaceSymbols` tools and the
  // per-runtime `LspManager`. Seed `servers` map is opt-in by binary
  // availability: tools fail gracefully with `ELSP_SERVER_UNAVAILABLE` when a
  // configured server's binary is missing on `$PATH`.
  lsp: LspSettings;

  // S16 — web tools. Governs `WebFetch` / `WebSearch`. Disabled by default
  // (`enabled: false`); tools are not registered unless opted in.
  web: WebSettings;

  // S04 — bash hardening (safety parse, background tasks, kill escalation,
  // output temp-file spillover). All additive; `bash` tool behavior unchanged
  // when callers don't opt into new args.
  bash: {
    /**
     * S04 — safety parse mode. `"warn"` emits `bash_safety_warning` and
     * proceeds. `"deny"` refuses destructive / suspicious commands outright.
     * `"off"` skips the parse except for `"fatal"` detectors, which always
     * deny regardless of mode (fork bombs, curl-piped-to-shell).
     */
    safety_mode: "deny" | "warn" | "off";
    /**
     * S04 — user-supplied detectors, merged with built-ins at parse time.
     * `regex` is a serialized RegExp source (case-insensitive match, no flags
     * surface).
     */
    safety_custom_patterns: Array<{
      name: string;
      regex: string;
      severity: "fatal" | "destructive" | "suspicious";
    }>;
    /**
     * S04 — rolling in-memory output cap for foreground exec + background
     * task tail. Overflow spills to a temp file.
     */
    max_output_bytes: number;
    /**
     * S04 — grace period between SIGTERM and SIGKILL on timeout or explicit
     * kill. On Windows, between `taskkill /T` and `taskkill /T /F`.
     */
    kill_grace_ms: number;
    /**
     * S04 — how long a finished background task stays queryable in the
     * registry before being evicted (and its temp file unlinked).
     */
    finished_task_retention_sec: number;
    /**
     * S04 — when true, temp files produced by killed background tasks are
     * retained for forensic inspection. Default false (best-effort cleanup).
     */
    preserve_temp_on_kill: boolean;
  };
};

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export type SessionMeta = {
  id: string;
  name: string;
  cwd: string;
  model: string;
  message_count: number;
  created_at: number;
  updated_at: number;
};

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
  // S09 — durable queues + intra-turn checkpoints.
  | "queue_enqueue"
  | "queue_drain"
  | "checkpoint"
  // S10 — plan-mode lifecycle entries.
  | "plan_mode_start"
  | "plan_mode_end"
  | "plan_rollback"
  // S11 — task lifecycle entries. One `task_create` per task; one `task_update`
  // per mutation. Reconstruction walks the chain to rebuild the active-task Map
  // on `setThreadId`.
  | "task_create"
  | "task_update"
  // S12 — subagent foundation. `thread_create` links a new thread to its
  // parent and carries `agent_id`/`parent_agent_id`/`agent_role`; it is
  // appended to the parent thread at spawn time, not to the new thread.
  // `subagent_spawn` / `subagent_message` / `subagent_end` / `subagent_aborted`
  // record lifecycle; all live on the parent thread so a parent-thread scan
  // reconstructs the full subagent tree on crash-resume.
  | "thread_create"
  | "subagent_spawn"
  | "subagent_message"
  | "subagent_end"
  | "subagent_aborted";

// ---------------------------------------------------------------------------
// S10 — Plan mode
// ---------------------------------------------------------------------------

/**
 * S10 — plan-file frontmatter metadata. Written via `writePlanFile`, parsed
 * via `readPlanFile` (gray-matter). `status` mutates across the plan
 * lifecycle: drafting → approved | aborted → executed | rolled_back.
 */
export interface PlanMetadata {
  plan_id: string;
  agent_id: string;
  thread_id: string;
  cwd: string;
  created_at: string;
  status: "drafting" | "approved" | "aborted" | "executed" | "rolled_back";
}

/** S10 — summary returned by `list_plans`. */
export interface PlanSummary {
  plan_id: string;
  status: string;
  agent_id: string;
  created_at: number;
  approved_at?: number;
  rolled_back_at?: number;
  plan_file_path?: string;
}

/** S10 — result of `rollbackPlan`. */
export interface PlanRollbackResult {
  plan_id: string;
  reverted_entry_ids: string[];
  files_reverted: string[];
  unreverted_files?: string[];
  reason?: string;
  incomplete: boolean;
}

// ---------------------------------------------------------------------------
// S11 — Tasks (TodoWrite / TaskCreate surface)
// ---------------------------------------------------------------------------

/** S11 — lifecycle state of a tracked task. Terminal: completed|failed|cancelled. */
export type TaskStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "cancelled";

/** S11 — coarse priority label; descriptive only in S11 (no auto-scheduling). */
export type TaskPriority = "low" | "normal" | "high";

/**
 * S11 — full record for a tracked task. Source of truth is the append log of
 * `task_create` + `task_update` SessionEntries; runtime holds an in-memory
 * Map rebuilt on `setThreadId` via `reconstructTaskState`.
 */
export interface TaskRecord {
  task_id: string;
  title: string;
  description?: string;
  status: TaskStatus;
  priority: TaskPriority;
  creator_agent_id: string;
  assignee_agent_id: string;
  depends_on: string[];
  metadata: Record<string, unknown>;
  /** ISO-8601. */
  created_at: string;
  /** ISO-8601; updated on every mutation. */
  updated_at: string;
  /** ISO-8601; set on terminal transitions (completed|failed|cancelled). */
  completed_at?: string;
  thread_id: string;
}

/** S11 — per-thread counts, derived from the active-task Map. */
export interface TaskCounts {
  pending: number;
  in_progress: number;
  completed: number;
  failed: number;
  cancelled: number;
}

/** S11 — settings subtree. See `src/defaults.ts` for canonical values. */
export interface TasksSettings {
  /** When false, task tools are not registered and runtime methods throw. */
  enabled: boolean;
  /** Per-thread active-task cap; 201st TaskCreate returns ETASK_CAP. */
  max_active_tasks: number;
  /** Opt-in: on approved ExitPlanMode, parse plan `## Steps` and create tasks. */
  auto_complete_on_plan_execute: boolean;
  /** On parent runtime.abort(), cancel in_progress tasks assigned to non-self agents in the same thread. */
  cancel_subagent_tasks_on_parent_abort: boolean;
}

export type SessionEntry = {
  id: string;
  thread_id: string;
  parent_id: string | null;
  kind: SessionEntryKind;
  payload: Record<string, unknown>;
  created_at: number;
};

// ---------------------------------------------------------------------------
// S12 — Subagents (SpawnSubagent / SendMessage / lineage walk / worktree)
// ---------------------------------------------------------------------------

/**
 * S12 — observable lifecycle states for a spawned subagent. Terminal set:
 * completed | failed | aborted. `backgrounded` means a sync-mode spawn hit
 * its auto-background timer; the subagent continues running and its events
 * continue bubbling — only the parent tool call returned.
 * `waiting_for_message` is reserved for the SendMessage stall path.
 */
export type SubagentStatus =
  | "running"
  | "backgrounded"
  | "waiting_for_message"
  | "completed"
  | "failed"
  | "aborted";

/**
 * S12 — how the subagent runtime is executed relative to the parent turn.
 * `sync` blocks the parent turn (racing against `auto_background_after_ms`);
 * `async` returns immediately; `worktree` runs in a `git worktree` cwd so
 * file mutations are isolated from the parent's tree.
 */
export type SubagentExecutionMode = "sync" | "async" | "worktree";

/**
 * S12 — halt reason propagated from the subagent runtime's terminal event.
 * Mirrors the runtime's existing turn-halt vocabulary; listed as a narrow
 * string alias to stay forward-compatible with S13/S14 extensions.
 */
export type HaltReason = string;

/**
 * S12 — handle describing one subagent. Stored in-memory in
 * `runtime._subagents`; also reconstructable from SessionStore on
 * crash-resume by walking `subagent_spawn` / `subagent_end` entries on the
 * parent thread.
 */
export interface SubagentHandle {
  subagent_id: string;
  subagent_thread_id: string;
  agent_role: "subagent" | "coordinator";
  parent_agent_id: string;
  parent_thread_id: string;
  execution_mode: SubagentExecutionMode;
  worktree_path?: string;
  status: SubagentStatus;
  /** ISO-8601. */
  started_at: string;
  /** ISO-8601; updated on every bubbled event. */
  last_event_at?: string;
  halt_reason?: HaltReason;
  /** Populated on completion if the subagent produced a final assistant message. */
  summary?: string;
  task_id?: string;
  metadata: Record<string, unknown>;
  /** Set when reconstructed from SessionStore without a matching end entry. */
  needs_resume?: boolean;
}

/**
 * S12 — arguments accepted by `runtime.spawnSubagent` + the SpawnSubagent
 * tool + the `spawn_subagent` RPC. `prompt` is the initial user-level
 * message; the rest narrow scope or alter execution.
 */
export interface SpawnSubagentArgs {
  agent_role?: "subagent" | "coordinator";
  prompt: string;
  system_prompt?: string;
  model?: string;
  /**
   * Must be a subset of the parent's live tool set. Spawning with a tool the
   * parent does not have returns `EAGENT_TOOLS_ESCALATION`. The default
   * inherits the parent's set minus `settings.subagent.strip_tools_by_default`.
   */
  tool_allowlist?: string[];
  /**
   * Narrowing only. `allow < auto < interactive < plan < deny`; spawning with
   * a laxer mode than the parent returns `EPERMISSION_ESCALATION`.
   */
  permission_mode?: PermissionMode;
  /**
   * Appended to the parent's effective rules at source "spawn" precedence
   * (S05 rule-source ordering). Additive only.
   */
  permission_rules_patch?: Rule[];
  execution_mode?: SubagentExecutionMode;
  /** Relative to parent cwd; required when `execution_mode === "worktree"`. */
  worktree_path?: string;
  /** Overall cap; sync mode additionally caps at 900_000ms. */
  timeout_ms?: number;
  /**
   * Sync-mode auto-background timer. Null disables (sync blocks to
   * completion or hard timeout). Defaults to `settings.subagent.default_auto_background_ms`.
   */
  auto_background_after_ms?: number | null;
  metadata?: Record<string, unknown>;
  /** Optional link to an S11 TaskRecord. */
  task_id?: string;
}

/**
 * S12 — settings subtree. All additive; canonical values live in
 * `src/defaults.ts`. `strip_tools_by_default` is the default-narrowing set
 * applied to any spawn that does not supply an explicit `tool_allowlist`.
 * `inherit_hooks` and `inherit_permissions` control fork semantics on
 * `HooksEngine` / `PermissionManager`.
 */
export interface SubagentSettings {
  /** When false, subagent tools are not registered and runtime methods throw. */
  enabled: boolean;
  /** Per-parent cap; 6th concurrent direct spawn returns `ESUBAGENT_CAP`. */
  max_concurrent_direct: number;
  /** Depth of parent→sub chain (parent=1); deeper spawns return `ESUBAGENT_DEPTH`. */
  max_lineage_depth: number;
  default_timeout_ms: number;
  /** Sync-mode auto-background threshold in ms; CC-9 parity default 15_000. */
  default_auto_background_ms: number;
  /** Max wait when SendMessage is called with `wait: true`. */
  send_message_wait_ms: number;
  /** When true, `HooksEngine.fork()` is called with `inherit: true`. */
  inherit_hooks: boolean;
  /** When true, subagent permission manager inherits parent rules. */
  inherit_permissions: boolean;
  /**
   * Default-strip set applied when the caller omits `tool_allowlist`.
   * Default: `["SpawnSubagent", "EnterPlanMode", "ExitPlanMode"]` —
   * recursive spawn and plan-mode meta-tools require explicit opt-in.
   */
  strip_tools_by_default: string[];
  /** Relative to parent cwd; default `.oni/worktrees`. */
  worktree_base_path: string;
  /** Reserved for S13 merge-semantics slice; default false. */
  worktree_auto_prune_on_merge: boolean;
  /**
   * #19 — max number of terminal subagent handles kept in-memory after
   * they leave the live `_subagents` map. Beyond this cap, oldest entries
   * are evicted (insertion order). Bounds the memory footprint of a
   * long-running runtime that spawns many short-lived subagents while
   * preserving the `list_subagents` / `get_subagent` / `wait_subagent`
   * observable contract. Default 200.
   */
  completed_log_size: number;
}

// ---------------------------------------------------------------------------
// S13 — Swarm topologies (fan_out / sequential / race / debate)
// ---------------------------------------------------------------------------

/** S13 — declarative N-worker topology kind. */
export type SwarmTopology = "fan_out" | "sequential" | "race" | "debate";

/**
 * S13 — per-task spec inside a `SwarmArgs.tasks` array. Mirrors
 * `SpawnSubagentArgs` minus the few fields the swarm orchestrator owns
 * (parent thread bookkeeping). `execution_mode` defaults to `"async"` so
 * the orchestrator can race terminals via `waitSubagent`.
 */
export interface SwarmTaskSpec {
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
  execution_mode?: SubagentExecutionMode;
}

/**
 * S13 — args accepted by `runtime.runSwarm` + the `Swarm` tool +
 * `run_swarm` RPC.
 */
export interface SwarmArgs {
  topology: SwarmTopology;
  /** fan_out|race|debate require ≥2; sequential requires ≥1. */
  tasks: SwarmTaskSpec[];
  /** sequential only — when true, a non-completed task does NOT halt the chain. Default false. */
  continue_on_error?: boolean;
  /**
   * debate only — judge subagent spec. Prompt is synthesized from the
   * `prompt_template` (or settings default) + indexed contender summaries.
   */
  judge?: Omit<SwarmTaskSpec, "prompt"> & { prompt_template?: string };
  /** Overall cap; defaults to settings.swarm.default_timeout_ms. */
  swarm_timeout_ms?: number;
  /** Caller-supplied id; defaults to `swarm_<random>`. */
  swarm_id?: string;
}

/** S13 — per-task observed terminal entry inside a SwarmResult. */
export interface SwarmTaskResult {
  index: number;
  subagent_id: string;
  status: "completed" | "failed" | "aborted" | "cancelled";
  halt_reason?: string;
  summary?: string;
}

/** S13 — return shape from `runtime.runSwarm`. */
export interface SwarmResult {
  swarm_id: string;
  topology: SwarmTopology;
  status: "completed" | "failed" | "aborted" | "timed_out";
  tasks: SwarmTaskResult[];
  /** race + debate only. -1 on debate parse-failure. */
  winner_index?: number;
  /** sequential = last task's summary; debate = judge's summary. */
  final_summary?: string;
  duration_ms: number;
}

/**
 * S13 — settings subtree for swarm orchestration. All additive; canonical
 * values live in `src/defaults.ts`.
 */
export interface SwarmSettings {
  /** Overall cap when the caller omits `swarm_timeout_ms`. */
  default_timeout_ms: number;
  /** Best-effort grace period to await a loser's terminal after race winner. */
  race_loser_grace_ms: number;
  /** When false (default), `Swarm` is stripped from worker allowlists; opt-in opens nesting. */
  allow_nested: boolean;
  /** Default debate-judge prompt; `{N}` and `{ANSWERS}` are substituted. */
  debate_judge_prompt_template: string;
}

// ---------------------------------------------------------------------------
// S14 — Coordinator Mode (supervisor pattern + worker profiles + scratchpad)
// ---------------------------------------------------------------------------

/**
 * S14 — a reusable, named worker configuration referenced by
 * CoordinatorWorkerSpec.profile. Profiles are declared in
 * `settings.coordinator.worker_profiles` and can be overridden per call.
 */
export interface WorkerProfile {
  name: string;
  description?: string;
  /**
   * Explicit tool set. When omitted, the coordinator uses the parent's
   * live-tools set filtered through `tool_denylist`. Must be a subset of
   * the parent's live tools (enforced at spawn time).
   */
  tool_allowlist?: string[];
  /** Applied AFTER `tool_allowlist`. Removes even inherited tools. */
  tool_denylist?: string[];
  permission_mode?: PermissionMode;
  /** Narrow-only permission rule additions. Widening → EPERMISSION_ESCALATION. */
  permission_rules_patch?: Rule[];
  /** Appended to the worker's system prompt (per-profile addendum). */
  system_prompt_suffix?: string;
  model?: string;
  default_timeout_ms?: number;
  /** When set, overrides coordinator default auto-bg. `null` disables. */
  auto_background_after_ms?: number | null;
}

/**
 * S14 — coordinator settings subtree. All additive; canonical values in
 * `src/defaults.ts`. Seeded profiles: `researcher`, `implementer`, `reviewer`.
 */
export interface CoordinatorSettings {
  /** Profile map keyed by name. Built-ins seeded in defaults.ts. */
  worker_profiles: Record<string, WorkerProfile>;
  /** Default auto-background threshold for coordinator workers (ms). */
  default_auto_background_after_ms: number | null;
  /** Overall coordinator cap when caller omits `coordinator_timeout_ms`. */
  default_timeout_ms: number;
  /** Scratchpad size cap (bytes sum of values + keys). */
  scratchpad_max_bytes: number;
  /** Scratchpad key-count cap. */
  scratchpad_max_keys: number;
  /** When false, workers can read scratchpad but not write / append / delete. */
  allow_worker_scratchpad_write: boolean;
  /**
   * When false, workers cannot spawn nested coordinators. Profile tool_allowlist
   * containing `StartCoordinator` → validation error.
   */
  allow_nested_coordinators: boolean;
}

/**
 * S14 — per-worker spec inside a `CoordinatorArgs.workers` array.
 */
export interface CoordinatorWorkerSpec {
  profile: string;
  prompt: string;
  /** Optional display name (defaults to `<profile>_<index>`). */
  name?: string;
  /** Per-call override. `null` disables. */
  auto_background_after_ms?: number | null;
  worktree_path?: string;
  metadata?: Record<string, unknown>;
  /** Per-call tool_allowlist override. MUST be ⊆ profile's set (narrowing). */
  tool_allowlist?: string[];
  /** Per-call additive patch. Widening → EPERMISSION_ESCALATION. */
  permission_rules_patch?: Rule[];
  /** Per-call model override; wins over profile.model (S12 precedent). */
  model?: string;
}

/** S14 — args to `runtime.startCoordinator` / `StartCoordinator` tool / `start_coordinator` RPC. */
export interface CoordinatorArgs {
  /** Sets the `coordinator_brief` state channel + appended to every worker prompt. */
  brief: string;
  workers: CoordinatorWorkerSpec[];
  /** Default `fan_out`. Race/debate go through `Swarm` directly. */
  topology?: "fan_out" | "sequential";
  continue_on_error?: boolean;
  /** Keys seeded into the scratchpad before workers spawn. */
  scratchpad_init?: Record<string, string>;
  /** Defaults to `settings.coordinator.default_timeout_ms`. */
  coordinator_timeout_ms?: number;
  /** Auto-generated if absent. */
  coordinator_id?: string;
}

/** S14 — per-worker terminal record inside a CoordinatorResult. */
export interface CoordinatorWorkerResult {
  index: number;
  profile: string;
  subagent_id: string;
  status:
    | "completed"
    | "failed"
    | "aborted"
    | "backgrounded"
    | "cancelled";
  halt_reason?: string;
  summary?: string;
}

/** S14 — return from `runtime.startCoordinator`. */
export interface CoordinatorResult {
  coordinator_id: string;
  status: "completed" | "failed" | "aborted" | "timed_out";
  workers: CoordinatorWorkerResult[];
  scratchpad_final: Record<string, string>;
  duration_ms: number;
}

// ---------------------------------------------------------------------------
// S15 — Language Server Protocol client
// ---------------------------------------------------------------------------

/**
 * S15 — per-server config. Seed configs target system-installed binaries;
 * `spawn` at tool-call time surfaces `ELSP_SERVER_UNAVAILABLE` when the
 * binary is missing on `$PATH`.
 */
export interface LspServerConfig {
  name: string;
  command: string;
  args?: string[];
  /** Lowercased file extensions including leading dot, e.g. `[".ts", ".tsx"]`. */
  extensions: string[];
  /** Forwarded into the LSP `initialize` request. */
  initialization_options?: Record<string, unknown>;
  /** Forwarded into `workspace/configuration` responses when the server asks. */
  workspace_settings?: Record<string, unknown>;
  /** Handshake deadline. Falls back to `settings.lsp.default_spawn_timeout_ms`. */
  spawn_timeout_ms?: number;
}

/**
 * S15 — LspSettings subtree. Canonical values live in `src/defaults.ts`.
 * Most consumers tune only `servers` + `default_timeout_ms`.
 */
export interface LspSettings {
  /** Config map keyed by logical language name. */
  servers: Record<string, LspServerConfig>;
  /** Per-request deadline (ms). */
  default_timeout_ms: number;
  /** Fallback handshake deadline (ms). */
  default_spawn_timeout_ms: number;
  /** Ring-buffer cap for child stderr capture. */
  max_stderr_bytes: number;
  /** shutdown → exit → SIGKILL grace window (ms). */
  shutdown_grace_ms: number;
  /** LRU eviction cap for concurrent live servers. */
  max_concurrent_servers: number;
  /** Default cap on `LspWorkspaceSymbols` results. */
  workspace_symbols_limit: number;
}

/**
 * S15 — uniform location shape returned by the four tools. Line and column
 * are 1-based on the wire (tools normalize to/from LSP 0-based).
 */
export interface LspLocation {
  uri: string;
  range: {
    start: { line: number; column: number };
    end: { line: number; column: number };
  };
}

/**
 * S15 — LspWorkspaceSymbols result element. `kind` is the human-readable
 * SymbolKind name (e.g. "function", "class", "variable").
 */
export interface LspSymbol {
  name: string;
  kind: string;
  location: LspLocation;
  container_name?: string;
}

// ---------------------------------------------------------------------------
// S16 — Web Tools
// ---------------------------------------------------------------------------

/** S16 — supported built-in search providers. `"none"` disables the tool. */
export type WebSearchProviderKind = "brave" | "duckduckgo_html" | "none";

/** S16 — canonical shape returned by every WebSearchProvider + the tool. */
export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  published?: string;
  rank: number;
}

/** S16 — canonical shape returned by `fetchUrl` / the `WebFetch` tool. */
export interface WebFetchResult {
  content: string;
  status: number;
  final_url: string;
  content_type: string;
  truncated: boolean;
  bytes_read: number;
}

/**
 * S16 — `settings.web` subtree. Disabled by default. All tools gate on
 * `enabled === true`. Canonical values live in `src/defaults.ts`.
 */
export interface WebSettings {
  /** Gate — when false, WebFetch / WebSearch tools are not registered. */
  enabled: boolean;
  /** Per-request deadline (ms). Callers can override per-call up to hard cap. */
  default_fetch_timeout_ms: number;
  /** Hard ceiling — caller override cannot exceed this. */
  hard_fetch_timeout_ms: number;
  /** Default byte cap on converted body. */
  default_max_bytes: number;
  /** Hard ceiling on converted body; over → EWEB_TOO_LARGE. */
  hard_max_bytes: number;
  /** Schemes allowed by the cheap pre-sieve. Lowercase, no trailing colon. */
  allowed_schemes: string[];
  /** User-Agent header on every request. */
  user_agent: string;
  /** Search subtree. */
  search: {
    provider: WebSearchProviderKind;
    default_limit: number;
    hard_limit: number;
    brave_api_key?: string;
    duckduckgo_region?: string;
  };
}

// ---------------------------------------------------------------------------
// S09 — queue durability + interrupted-turn resume
// ---------------------------------------------------------------------------

/**
 * S09 — durable queued item (steering / follow-up). `id` is the item id used
 * for idempotent drain accounting; `text` is the user-facing payload;
 * `enqueued_at` is the wall-clock time at enqueue.
 */
export interface QueuedItem {
  id: string;
  text: string;
  enqueued_at?: number;
}

/**
 * S09 — report produced by `SessionStore.detectInterruptedTurns`. Describes
 * a single thread whose most recent turn has an orphan `tool_call` without a
 * matching `tool_result` and no terminating `turn_end` / `halt` entry.
 */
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
  /** True when multiple orphan tool_calls exist in the turn — caller must halt with EINTERRUPTED_MULTI_ORPHAN. */
  multi_orphan?: boolean;
}

/** S09 — `resume` RPC strategy. */
export type ResumeStrategy = "retry_tool" | "abandon_tool" | "inspect";

/** S09 — returned by `resume` RPC / `runtime.resume()`. */
export interface ResumeResult {
  strategy: ResumeStrategy;
  thread_id: string;
  turn_index: number;
  applied_entries: SessionEntry[];
  halt_reason?: string;
}

// ---------------------------------------------------------------------------
// Agent events (emitted in print-json + RPC + SDK modes)
// ---------------------------------------------------------------------------

export type AgentEvent =
  | { type: "agent_start"; session_id: string }
  | { type: "agent_end"; session_id: string }
  | { type: "turn_start"; turn_index: number }
  | { type: "turn_end"; turn_index: number; stop_reason: string }
  | { type: "message_start"; role: MessageRole }
  | { type: "message_update"; delta: string }
  | { type: "message_end"; role: MessageRole }
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "tool_start"; name: string; args: Record<string, unknown>; id: string }
  | { type: "tool_update"; name: string; chunk: string; id: string }
  | { type: "tool_end"; name: string; result: string; is_error: boolean; id: string }
  | {
      type: "queue_update";
      steering: Array<{ id: string; text: string }>;
      follow_up: Array<{ id: string; text: string }>;
    }
  | { type: "compaction_start"; reason: string }
  | { type: "compaction_end"; kept_tokens: number }
  | { type: "auto_retry_start"; attempt: number }
  | { type: "auto_retry_end"; attempt: number; succeeded: boolean }
  | { type: "extension_error"; extension: string; error: string }
  | { type: "state_change"; field: string; value: unknown };

// ---------------------------------------------------------------------------
// Extension API (v1 slice — types only; runtime lives in extensions/runner.ts)
// ---------------------------------------------------------------------------

export type ExtensionEventType =
  | "session_start"
  | "session_before_compact"
  | "session_compact"
  | "session_before_tree"
  | "session_tree"
  | "session_before_switch"
  | "session_before_fork"
  | "session_shutdown"
  | "before_agent_start"
  | "agent_start"
  | "agent_end"
  | "turn_start"
  | "turn_end"
  | "message_start"
  | "message_update"
  | "message_end"
  | "tool_call"
  | "tool_result"
  | "tool_execution_start"
  | "tool_execution_update"
  | "tool_execution_end";

export type ExtensionContext = {
  session_id: string;
  cwd: string;
};

export type ExtensionToolCallHandlerResult =
  | void
  | { block: true; reason: string }
  | { block?: false };

export type ExtensionToolResultHandlerResult =
  | void
  | { content?: string; is_error?: boolean };

export type ExtensionEventHandler = (
  event: unknown,
  ctx: ExtensionContext,
) => Promise<unknown> | unknown;

export interface ExtensionAPI {
  register_tool(tool: {
    name: string;
    description: string;
    parameters: ToolSchema["parameters"];
    execute: (args: Record<string, unknown>) => Promise<ToolResult>;
  }): void;

  register_command(command: {
    name: string;
    description: string;
    handler: (args: string[]) => Promise<void> | void;
  }): void;

  on(event: ExtensionEventType, handler: ExtensionEventHandler): void;
}

// ---------------------------------------------------------------------------
// Theme schema (46-color, PRP §15)
// ---------------------------------------------------------------------------

/** A color is a hex string, 256-color index 0..255, a ref to the `vars` map, or "" to inherit. */
export type ThemeColor = string;

/** 46 distinct keys across 6 groups. Names stay stable — they're the public API for themes. */
export type ThemeSchema = {
  name: string;
  description?: string;
  vars?: Record<string, string>;
  colors: {
    // Core UI (10)
    background: ThemeColor;
    foreground: ThemeColor;
    accent: ThemeColor;
    muted: ThemeColor;
    border: ThemeColor;
    warning: ThemeColor;
    error: ThemeColor;
    success: ThemeColor;
    info: ThemeColor;
    selection: ThemeColor;

    // Content backgrounds + labels (11)
    user_bg: ThemeColor;
    user_label: ThemeColor;
    assistant_bg: ThemeColor;
    assistant_label: ThemeColor;
    tool_bg: ThemeColor;
    tool_label: ThemeColor;
    system_bg: ThemeColor;
    system_label: ThemeColor;
    compaction_bg: ThemeColor;
    compaction_label: ThemeColor;
    thinking_bg: ThemeColor;

    // Markdown (10)
    md_heading: ThemeColor;
    md_strong: ThemeColor;
    md_emph: ThemeColor;
    md_link: ThemeColor;
    md_code: ThemeColor;
    md_code_bg: ThemeColor;
    md_blockquote: ThemeColor;
    md_list_marker: ThemeColor;
    md_hr: ThemeColor;
    md_table_border: ThemeColor;

    // Tool diffs (3)
    diff_added: ThemeColor;
    diff_removed: ThemeColor;
    diff_context: ThemeColor;

    // Syntax highlight (9)
    syntax_keyword: ThemeColor;
    syntax_string: ThemeColor;
    syntax_number: ThemeColor;
    syntax_comment: ThemeColor;
    syntax_function: ThemeColor;
    syntax_variable: ThemeColor;
    syntax_type: ThemeColor;
    syntax_operator: ThemeColor;
    syntax_punctuation: ThemeColor;

    // Thinking levels (6) + bash mode (1) = 7
    thinking_off: ThemeColor;
    thinking_minimal: ThemeColor;
    thinking_low: ThemeColor;
    thinking_medium: ThemeColor;
    thinking_high: ThemeColor;
    thinking_xhigh: ThemeColor;
    bash_mode: ThemeColor;
  };
};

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

/** Where a rule was loaded from. Evaluation walks these in the listed order. */
export type RuleSource = "cli" | "local" | "project" | "user" | "managed" | "builtin";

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
  | "task_update";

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

import type { Settings } from "./types.js";

/**
 * Baseline system prompt, used when no SYSTEM.md / --system-prompt / .oni/SYSTEM.md overrides.
 * Kept terse — detailed behavior guidance is layered in via §8 precedence chain.
 */
export const DEFAULT_SYSTEM_PROMPT = `You are oni, a coding assistant that runs in the user's terminal. You have access to a set of tools for reading, writing, searching, and running shell commands in the user's workspace.

Guidelines:
- Prefer precise, minimal edits. Read relevant code before changing it.
- When an edit fails or a command errors, surface the error and try a different approach.
- Keep tool output small — avoid dumping large files without reason.
- Respect the user's working directory; never operate outside it unless asked.
`;

/** Produce a fully-populated Settings object. Returned by value (safe to mutate). */
export function defaultSettings(): Settings {
  return {
    system_prompt: undefined,
    default_provider: undefined,
    default_model: undefined,
    default_thinking_level: "off",
    thinking_budgets: undefined,
    hide_thinking_block: false,

    theme: "dark",
    quiet_startup: false,
    collapse_changelog: true,
    double_escape_action: "tree",
    tree_filter_mode: "default",
    editor_padding_x: 1,
    autocomplete_max_visible: 10,
    show_hardware_cursor: false,

    compaction: {
      enabled: true,
      reserve_tokens: 4096,
      keep_recent_tokens: 16384,
      // S08 — new keys (additive; see PRP §Settings schema additions).
      max_summary_tokens: 800,
      // summary_model: undefined — opt-in; when set, routes summarization
      // through DispatchDriver.
      restore_files_top_k: 3,
      restore_file_max_bytes: 16384,
      restore_bytes_budget: 32768,
      escalation_steps: [1.0, 0.75, 0.5],
      subagent_brief_max_tokens: 300,
    },

    branch_summary: {
      reserve_tokens: 2048,
      skip_prompt: false,
    },

    retry: {
      enabled: true,
      max_retries: 3,
      base_delay_ms: 500,
      max_delay_ms: 8000,
    },

    steering_mode: "all",
    follow_up_mode: "all",
    hitl_mode: false,

    terminal: {
      show_images: true,
      clear_on_shrink: false,
    },
    images: {
      auto_resize: true,
      block_images: false,
    },

    shell_path: undefined,
    shell_command_prefix: undefined,
    npm_command: undefined,

    session_dir: undefined,

    enabled_models: undefined,

    markdown: {
      code_block_indent: "  ",
    },

    packages: [],
    extensions: [],
    skills: [],
    prompts: [],
    themes: [],
    enable_skill_commands: true,

    // S07 — Skills v2 structured config (additive; legacy `skills: string[]`
    // above is unchanged).
    skill_settings: {
      max_invocation_depth: 5,
      embedding_ranker: { enabled: false },
      bundled_dir: undefined,
    },

    devtools_enabled: false,
    devtools_port: 7823,

    loop: {
      max_turns_by_role: {
        root: 100,
        subagent: 40,
        coordinator: 20,
      },
      dedup_window: 6,
      // Tool names here MUST match the registered names in tools/index.ts
      // (registerBuiltinTools). PRP proposed a generic set; we resolve the
      // open question by using our real tool names so the exemption
      // actually triggers at runtime.
      read_only_tools: ["read_file", "grep_files", "find_files", "list_dir"],
    },

    // S02 — tool-level retry + error classification
    tools: {
      transient_retries: 3,
      // Conservative patterns: only genuinely-fatal conditions go to
      // "unrecoverable". Anything ambiguous defaults to "recoverable" so
      // the model sees the error text and decides next action.
      unrecoverable_error_patterns: [
        "^EACCES:.*directory",
        "^EMFILE:",
        "^ENFILE:",
        "^spawn ENOENT",
      ],
    },

    // S02 — edit + auto-rollback policy
    edit: {
      auto_rollback_on_test_fail: false,
      test_command: null,
      test_timeout_ms: 60000,
      test_cwd: null,
      max_ledger_bytes_per_file: 10 * 1024 * 1024,
      preserve_ledger_turns: 0,
      // S03 — strict-by-default freshness; fuzzy off; verify fatal off.
      freshness_mode: "strict",
      freshness_ttl_ms: 0,
      allow_fuzzy: false,
      verify_fatal: false,
      max_freshness_file_bytes: 50 * 1024 * 1024,
    },

    // S05 — permissions layer defaults
    permissions: {
      mode: "interactive",
      rules: [],
      prompt_timeout_ms: 60000,
      audit: "deny_only",
      subagent_restricted_tools: [],
      sensitive_paths_extend: [],
    },

    // S06 — hooks system defaults. Empty `events` map = no hooks configured.
    hooks: {
      default_timeout_ms: 600_000,
      fail_mode: "log",
      events: {},
    },

    // S09 — checkpoint + queue durability defaults. All on by default;
    // checkpoint-per-tool-result and startup detection match the PRP spec.
    checkpoint: {
      enabled: true,
      every_n_tool_results: 1,
      detection_on_startup: true,
    },
    queue_durability: {
      enabled: true,
    },

    // S10 — plan-mode defaults. `writable_paths` globs are tested against the
    // path arg extracted from edit_file/write_file; both literal relative
    // forms and absolute `**/.oni/plan.md` match. Also accept the same path
    // as a bare tail so agents passing either form land correctly.
    plan_mode: {
      enabled: true,
      plan_file_path: ".oni/plan.md",
      writable_paths: [".oni/plan.md", "**/.oni/plan.md"],
      auto_checkpoint_on_exit: true,
      require_explicit_exit: true,
    },

    // S11 — task tracking defaults. enabled by default; plan-mode bridge
    // opt-in; parent-abort cancellation on by default (matches PRP OQ-8).
    tasks: {
      enabled: true,
      max_active_tasks: 200,
      auto_complete_on_plan_execute: false,
      cancel_subagent_tasks_on_parent_abort: true,
    },

    // S12 — subagent foundation defaults. Enabled by default; caps match
    // PRP OQ-5 (depth 3) and PRP §settings (5 concurrent). Sync-mode auto-
    // background timer matches CC-9 (15_000ms). Default-strip set prevents
    // recursive spawn + plan-mode meta-tools from leaking into subagents
    // unless the caller opts back in via tool_allowlist.
    subagent: {
      enabled: true,
      max_concurrent_direct: 5,
      max_lineage_depth: 3,
      default_timeout_ms: 600_000,
      default_auto_background_ms: 15_000,
      send_message_wait_ms: 120_000,
      inherit_hooks: true,
      inherit_permissions: true,
      strip_tools_by_default: [
        "SpawnSubagent",
        "SendMessage",
        "ListSubagents",
        "PruneSubagent",
        "Swarm",
        "StartCoordinator",
        "EnterPlanMode",
        "ExitPlanMode",
      ],
      worktree_base_path: ".oni/worktrees",
      worktree_auto_prune_on_merge: false,
      completed_log_size: 200,
    },

    // S13 — multi-topology swarm defaults. `default_timeout_ms` matches
    // settings.subagent.default_timeout_ms so a swarm cannot quietly
    // outlive its constituent workers. `race_loser_grace_ms` mirrors
    // CC-style cancel grace. `allow_nested: false` strips `Swarm` from the
    // default per-worker allowlist; opt-in opens nesting.
    swarm: {
      default_timeout_ms: 600_000,
      race_loser_grace_ms: 5_000,
      allow_nested: false,
      debate_judge_prompt_template:
        "Given these {N} candidate answers, pick the best and explain why. " +
        "Reply with a line `winner: <index>` (0-indexed) followed by your reasoning.\n\nAnswers:\n{ANSWERS}",
    },

    // S14 — coordinator mode defaults. Seeds three built-in worker profiles
    // (researcher / implementer / reviewer) with restricted tool sets. All
    // seed profiles strip coordinator / swarm / spawn / plan-mode tools so
    // workers cannot recurse. `default_auto_background_after_ms` = 30s
    // matches the PRP §Scope-In beat 3 ("auto-background is the default").
    coordinator: {
      worker_profiles: {
        researcher: {
          name: "researcher",
          description:
            "Read-only researcher. Can read, grep, list, find, and use the scratchpad. No edits, no bash, no spawn.",
          tool_allowlist: [
            "read_file",
            "grep_files",
            "find_files",
            "list_dir",
            "ScratchpadRead",
            "ScratchpadWrite",
            "ScratchpadAppend",
          ],
        },
        implementer: {
          name: "implementer",
          description:
            "Read + edit + bash + scratchpad + tasks. No spawn, swarm, or coordinator.",
          tool_allowlist: [
            "read_file",
            "grep_files",
            "find_files",
            "list_dir",
            "write_file",
            "edit_file",
            "bash",
            "TaskCreate",
            "TaskUpdate",
            "TaskList",
            "TaskGet",
            "TaskStop",
            "ScratchpadRead",
            "ScratchpadWrite",
            "ScratchpadAppend",
            "ScratchpadDelete",
          ],
        },
        reviewer: {
          name: "reviewer",
          description:
            "Read-only reviewer. Can read code + task surface + scratchpad to produce review notes.",
          tool_allowlist: [
            "read_file",
            "grep_files",
            "find_files",
            "list_dir",
            "TaskUpdate",
            "TaskList",
            "TaskGet",
            "ScratchpadRead",
            "ScratchpadWrite",
            "ScratchpadAppend",
          ],
        },
      },
      default_auto_background_after_ms: 30_000,
      default_timeout_ms: 900_000,
      scratchpad_max_bytes: 256 * 1024,
      scratchpad_max_keys: 128,
      allow_worker_scratchpad_write: true,
      allow_nested_coordinators: false,
    },

    // S15 — language-server-protocol client defaults. Seed `servers` targets
    // common system binaries. Tools lazy-spawn on first reference; missing
    // binary surfaces as `ELSP_SERVER_UNAVAILABLE` at call time, so we can
    // ship broad defaults without making the agent unusable when no language
    // server is installed. `max_concurrent_servers` caps memory pressure; LRU
    // eviction fires when the (N+1)th distinct language is touched.
    lsp: {
      servers: {
        typescript: {
          name: "typescript",
          command: "npx",
          args: ["-y", "typescript-language-server", "--stdio"],
          extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
        },
        python: {
          name: "python",
          command: "pyright-langserver",
          args: ["--stdio"],
          extensions: [".py"],
        },
        rust: {
          name: "rust",
          command: "rust-analyzer",
          args: [],
          extensions: [".rs"],
        },
        go: {
          name: "go",
          command: "gopls",
          args: [],
          extensions: [".go"],
        },
      },
      default_timeout_ms: 10_000,
      default_spawn_timeout_ms: 15_000,
      max_stderr_bytes: 32 * 1024,
      shutdown_grace_ms: 3_000,
      max_concurrent_servers: 4,
      workspace_symbols_limit: 50,
    },

    // S16 — web tools defaults. Disabled by default (opt-in). Users enable
    // via project/global settings; `search.provider` additionally must be
    // configured to a non-"none" value before WebSearch becomes usable.
    web: {
      enabled: false,
      default_fetch_timeout_ms: 20_000,
      hard_fetch_timeout_ms: 60_000,
      default_max_bytes: 256 * 1024,
      hard_max_bytes: 2 * 1024 * 1024,
      allowed_schemes: ["https", "http"],
      user_agent: "oni-coding-agent/0.1",
      search: {
        provider: "none",
        default_limit: 10,
        hard_limit: 50,
      },
    },

    // S04 — bash hardening defaults
    bash: {
      safety_mode: "warn",
      safety_custom_patterns: [],
      max_output_bytes: 256 * 1024,
      kill_grace_ms: 2000,
      finished_task_retention_sec: 600,
      preserve_temp_on_kill: false,
    },
  };
}

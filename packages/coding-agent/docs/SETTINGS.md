# Settings reference — `@oni.bot/coding-agent`

Complete reference for the `Settings` type consumed by the live-turn path. Every field listed here has an entry in `src/defaults.ts` (or an explicit `?:` / `undefined` default) and at least one consumer in `src/**`. Canonical type: `src/types.ts::Settings`.

> **Source of truth.** This doc is hand-maintained. A hardening test at `test/settings-docs.test.ts` asserts that every top-level key in `DEFAULT_SETTINGS` has a section below, so new fields added without documenting them here fail CI.

## How settings resolve

A live turn layers settings in this order, highest-precedence first:

1. **CLI flags** (e.g. `--system-prompt`, `--thinking off`). See `src/cli-args.ts`.
2. **Project settings** from `<configRoot>/.oni/settings.json`.
3. **Global settings** from `<home>/.oni/settings.json`.
4. **Built-in defaults** — `defaultSettings()` in `src/defaults.ts`.

Merge happens in `SettingsManager.load()`. Typed access is via `ctx.settings` where `ctx = { settings, skills }` is the bootstrap-session's sessionCtx.

---

## Top-level scalars

| Field | Type | Default | Consumer | Notes |
|---|---|---|---|---|
| `default_thinking_level` | `ThinkingLevel` (`"off" \| "low" \| "medium" \| "high"`) | `"off"` | `bootstrap-session.ts::bootstrapSession` → graph compile | Overridable via CLI `--thinking`. RPC `set_thinking_level` mutates at runtime via ctx thunk. |
| `default_provider` | `string?` | `undefined` | `bootstrap-session.ts::resolveForStartup` | Provider name (`anthropic`, `openai`, `openrouter`, `codex`, `claude-code`, or a user-registered one). |
| `default_model` | `string?` | `undefined` | `bootstrap-session.ts::resolveInitialModel` | Model id (may be bare `gpt-4o` or `provider/id`). |
| `thinking_budgets` | `Record<string, number>?` | `undefined` | `nodes/llm-call.ts` | Per-model thinking token budgets; optional. |
| `hide_thinking_block` | `boolean` | `false` | `modes/interactive/App.tsx`, output formatters | Whether to render thinking blocks in the TUI. |
| `theme` | `string` | `"dark"` | `themes/load.ts`, `modes/interactive/App.tsx` | Name of the theme in `~/.oni/agent/themes/`. |
| `quiet_startup` | `boolean` | `false` | `cli.ts` | Suppress the version-check notice on startup. |
| `collapse_changelog` | `boolean` | `true` | `modes/interactive` | Auto-collapse changelog-style tool outputs. |
| `double_escape_action` | `"tree" \| "fork" \| "none"` | `"tree"` | `modes/interactive/App.tsx` | Action when the user double-taps Esc. |
| `tree_filter_mode` | `"default" \| "no-tools" \| "user-only" \| "labeled-only" \| "all"` | `"default"` | `modes/interactive` | Session-tree filter. |
| `editor_padding_x` | `number` | `1` | TUI editor component | Horizontal padding in cells. |
| `autocomplete_max_visible` | `number` | `10` | TUI autocomplete | Max rows visible. |
| `show_hardware_cursor` | `boolean` | `false` | TUI | Render the platform cursor instead of a software block. |
| `steering_mode` | `"all" \| "one-at-a-time"` | `"all"` | `runtime.ts` (queue semantics) | How queued steering messages drain into a turn. |
| `follow_up_mode` | `"all" \| "one-at-a-time"` | `"all"` | `runtime.ts` | How queued follow-up messages drain. |
| `hitl_mode` | `boolean` | `false` | `runtime.ts`, permissions | Enable human-in-the-loop prompts for every tool. |
| `shell_path` | `string?` | `undefined` | `tools/bash.ts` | Override `/bin/sh` or `cmd.exe`. Deferred; not consumed end-to-end yet. |
| `shell_command_prefix` | `string?` | `undefined` | `tools/bash.ts` | Reserved. Deferred. |
| `npm_command` | `string[]?` | `undefined` | subcommands/install path | Reserved. Deferred. |
| `session_dir` | `string?` | `undefined` | `session-store.ts` | Override the default SQLite location. Deferred; current path is `<configRoot>/sessions.db`. |
| `enabled_models` | `string[]?` | `undefined` | Model-picker UI | Reserved. Deferred. |
| `devtools_enabled` | `boolean` | `false` | `cli.ts` | Reserved for a future devtools surface. Deferred. |
| `devtools_port` | `number` | `7823` | Reserved. |
| `packages` | `Array<string \| {...}>` | `[]` | Resource loader | Declarative extension / skill / prompt / theme bundles. |
| `extensions` | `string[]` | `[]` | `extensions/runner.ts` | Extension names to auto-load at startup. |
| `skills` | `string[]` | `[]` | `skills.ts` | Skills loaded by directory glob. |
| `prompts` | `string[]` | `[]` | Slash-commands | Named slash-prompt files to load. |
| `themes` | `string[]` | `[]` | `themes/load.ts` | Custom theme file paths. |
| `enable_skill_commands` | `boolean` | `true` | `slash-commands/index.ts` | Whether `/skill:*` commands are registered. |

---

## `system_prompt` — prompt override / append

| Field | Type | Default | Consumer |
|---|---|---|---|
| `system_prompt.override` | `string?` | `undefined` | `buildSystemPrompt` (`nodes/system-prompt-builder.ts`) — replaces the default base prompt (equivalent to CLI `--system-prompt`). |
| `system_prompt.append` | `string?` | `undefined` | `buildSystemPrompt` — appended after the file-based APPEND_SYSTEM chain; trumped by `--append-system-prompt`. |

---

## `providers` — credential hardening (Opt-8 Item #18)

| Field | Type | Default | Consumer |
|---|---|---|---|
| `providers.allow_shell_credentials` | `boolean?` | `undefined` (= `false`) | `drivers/dispatch.ts::makeDefaultKeyResolver` via `providers/shell-credential.ts`. When `false` or omitted, `!shell-cmd` values in provider `apiKey` fields are refused with `EPROVIDERS_SHELL_DISABLED`. Opt in explicitly for `!pass show ...` / `!1password ...` workflows. See ADR-0006 context and `providers/shell-credential.ts` for cache semantics. |

---

## `compaction` — auto-compaction policy (S08)

All fields active.

| Field | Type | Default | Consumer notes |
|---|---|---|---|
| `compaction.enabled` | `boolean` | `true` | `nodes/compaction.ts` — disables automatic threshold-based compaction; manual `compact` RPC still works. |
| `compaction.reserve_tokens` | `number` | `4096` | Budget kept for the response. |
| `compaction.keep_recent_tokens` | `number` | `16384` | Recent-history retention before summarization. |
| `compaction.max_summary_tokens` | `number` | `800` | Cap for summary output; retry-with-stricter-prompt if exceeded (max 2 attempts). |
| `compaction.summary_model` | `string?` | `undefined` | When set and a DispatchDriver is active, routes summarization through a cheaper model. |
| `compaction.restore_files_top_k` | `number` | `3` | Top-K most-recently-touched files restored as synthetic tool messages post-compaction. |
| `compaction.restore_file_max_bytes` | `number` | `16384` | Per-file snippet byte cap (head-slice). |
| `compaction.restore_bytes_budget` | `number` | `32768` | Total bytes across all restored snippets. |
| `compaction.escalation_steps` | `[number, number, number]` | `[1.0, 0.75, 0.5]` | `keep_recent_tokens` multipliers at escalation levels 1/2/3 (overflow-after-compact ladder). |
| `compaction.subagent_brief_max_tokens` | `number` | `300` | Cap for subagent result-brief output. |

---

## `branch_summary`

| Field | Type | Default | Consumer |
|---|---|---|---|
| `branch_summary.reserve_tokens` | `number` | `2048` | `session-store.ts` branch summary routine. |
| `branch_summary.skip_prompt` | `boolean` | `false` | When true, skip the summary LLM call and use a stub. |

---

## `retry` — driver-level auto-retry (exponential backoff)

| Field | Type | Default | Consumer |
|---|---|---|---|
| `retry.enabled` | `boolean` | `true` | `retry.ts::withRetry` |
| `retry.max_retries` | `number` | `3` | Max retry attempts per driver call. |
| `retry.base_delay_ms` | `number` | `500` | Initial backoff delay. |
| `retry.max_delay_ms` | `number` | `8000` | Upper cap on backoff delay. |

RPC `set_auto_retry` toggles retries mid-session via a live `shouldRetry` thunk reading `ctx.autoRetry`.

---

## `terminal` + `images`

| Field | Type | Default | Consumer |
|---|---|---|---|
| `terminal.show_images` | `boolean` | `true` | TUI image rendering. |
| `terminal.clear_on_shrink` | `boolean` | `false` | Clear buffer when terminal shrinks. |
| `images.auto_resize` | `boolean` | `true` | Auto-downscale large images. |
| `images.block_images` | `boolean` | `false` | Refuse all image inputs (see ADR-0004 for the baseline refusal policy). |

---

## `markdown`

| Field | Type | Default | Consumer |
|---|---|---|---|
| `markdown.code_block_indent` | `string` | `"  "` | Markdown renderer — indent applied inside code fences. |

---

## `skill_settings` — Skills v2 (S07)

| Field | Type | Default | Consumer |
|---|---|---|---|
| `skill_settings.max_invocation_depth` | `number` | `5` | Per-turn Skill-tool recursion limit. |
| `skill_settings.embedding_ranker.enabled` | `boolean` | `false` | Reserved. Deferred to a later slice. |
| `skill_settings.bundled_dir` | `string?` | `undefined` | Absolute path to a bundled-skills directory. |

---

## `loop` — turn cap + divergence (S01)

| Field | Type | Default | Consumer |
|---|---|---|---|
| `loop.max_turns_by_role.root` | `number` | `100` | `runtime.ts` halt guard. |
| `loop.max_turns_by_role.subagent` | `number` | `40` | Enforced in subagent runtimes. |
| `loop.max_turns_by_role.coordinator` | `number` | `20` | Coordinators delegate, don't iterate. |
| `loop.dedup_window` | `number` | `6` | Loop-detector window size (tool-call hash). |
| `loop.read_only_tools` | `string[]` | `["read_file", "grep_files", "find_files", "list_dir"]` | Tools exempt from divergence counting. |

---

## `tools` — tool-level classification + retry (S02)

| Field | Type | Default | Consumer |
|---|---|---|---|
| `tools.transient_retries` | `number` | `3` | Retries for `class: "transient"` tool results. |
| `tools.unrecoverable_error_patterns` | `string[]` | `["^EACCES:.*directory", "^EMFILE:", "^ENFILE:", "^spawn ENOENT"]` | Regex sources; match → classify as `"unrecoverable"`. |

---

## `edit` — edit tool hardening (S02+S03)

| Field | Type | Default | Consumer notes |
|---|---|---|---|
| `edit.auto_rollback_on_test_fail` | `boolean` | `false` | When combined with `test_command`, failing tests after a successful edit revert via the rollback ledger. |
| `edit.test_command` | `string \| null` | `null` | Command to run post-edit for verification. |
| `edit.test_timeout_ms` | `number` | `60000` | Timeout for `test_command`. |
| `edit.test_cwd` | `string \| null` | `null` | cwd for the verification command. Null = runtime cwd. |
| `edit.max_ledger_bytes_per_file` | `number` | `10_485_760` (10 MiB) | Ledger pre-image cap per file. |
| `edit.preserve_ledger_turns` | `number` | `0` | Retention across turns. `0` = clear at next turn start. |
| `edit.freshness_mode` | `"strict" \| "warn" \| "off"` | `"strict"` | Read-before-write guard (S03). |
| `edit.freshness_ttl_ms` | `number` | `0` | `0` = never expires. |
| `edit.allow_fuzzy` | `boolean` | `false` | Two-layer fuzzy opt-in. Default exact-match only (beats pi's fuzzy-default footgun). |
| `edit.verify_fatal` | `boolean` | `false` | Post-write hash-compare mismatch → `"unrecoverable"`. |
| `edit.max_freshness_file_bytes` | `number` | `52_428_800` (50 MiB) | Above this, skip sha256; fall back to mtime-only. |

---

## `permissions` — rule engine (S05)

| Field | Type | Default | Consumer notes |
|---|---|---|---|
| `permissions.mode` | `PermissionMode` | `"interactive"` | `"auto"` / `"interactive"` / `"plan"` / `"deny"` / `"allow"`. |
| `permissions.rules` | `Rule[]` | `[]` | Project-scoped rules (from `.oni/settings.json`). |
| `permissions.prompt_timeout_ms` | `number` | `60000` | Fail-closed to deny on timeout. |
| `permissions.audit` | `"all" \| "deny_only" \| "off"` | `"deny_only"` | SessionStore audit scope. |
| `permissions.subagent_restricted_tools` | `string[]` | `[]` | Tools denied when `roles: ["subagent"]` matches. |
| `permissions.sensitive_paths_extend` | `string[]` | `[]` | Appended to `BUILTIN_SENSITIVE_PATTERNS`. |

---

## `hooks` — subprocess lifecycle hooks (S06)

| Field | Type | Default | Consumer |
|---|---|---|---|
| `hooks.default_timeout_ms` | `number` | `600_000` (10 min) | Matches Claude Code's per-hook default. |
| `hooks.fail_mode` | `"log" \| "block"` | `"log"` | Error handling for failing hooks. |
| `hooks.events` | `Record<HookEventName, HookSpec[]>` | `{}` | Per-event hook lists. Empty/missing → no hooks for that event. See `src/hooks/types.ts`. |

---

## `checkpoint` + `queue_durability` (S09)

| Field | Type | Default | Consumer |
|---|---|---|---|
| `checkpoint.enabled` | `boolean` | `true` | `runtime.ts::emitCheckpoint`. |
| `checkpoint.every_n_tool_results` | `number` | `1` | Write a checkpoint every N tool results. `0` disables. |
| `checkpoint.detection_on_startup` | `boolean` | `true` | Runtime construction runs `detectInterruptedTurns` per thread. Disable for ephemeral CI stores. |
| `queue_durability.enabled` | `boolean` | `true` | Per-thread durable steer / follow-up queues. Disable for pre-S09 in-memory behaviour. |

---

## `plan_mode` (S10)

| Field | Type | Default | Consumer |
|---|---|---|---|
| `plan_mode.enabled` | `boolean` | `true` | Registers `EnterPlanMode` / `ExitPlanMode` tools. |
| `plan_mode.plan_file_path` | `string` | `".oni/plan.md"` | Relative to cwd. |
| `plan_mode.writable_paths` | `string[]` | `[".oni/plan.md", "**/.oni/plan.md"]` | Globs allowed while plan mode is active. |
| `plan_mode.auto_checkpoint_on_exit` | `boolean` | `true` | Approved exit writes a `plan_execute_anchor` SessionEntry. |
| `plan_mode.require_explicit_exit` | `boolean` | `true` | Write-denial reasons guide the model to call `ExitPlanMode`. |

---

## `tasks` — TaskCreate / TaskUpdate state machine (S11)

See `TasksSettings` in `src/types.ts`.

| Field | Type | Default | Consumer |
|---|---|---|---|
| `tasks.enabled` | `boolean` | `true` | Registers Task tools; `runtime.taskCreate` etc. |
| `tasks.max_active_tasks` | `number` | `200` | Cap on concurrent pending+in-progress tasks. |
| `tasks.auto_complete_on_plan_execute` | `boolean` | `false` | Plan-mode bridge. |
| `tasks.cancel_subagent_tasks_on_parent_abort` | `boolean` | `true` | Parent abort cascades to subagent task queues. |

---

## `subagent` (S12)

See `SubagentSettings` in `src/types.ts`.

| Field | Type | Default | Consumer |
|---|---|---|---|
| `subagent.enabled` | `boolean` | `true` | `SpawnSubagent` / related tools; `runtime.spawnSubagent`. |
| `subagent.max_concurrent_direct` | `number` | `5` | Cap on direct children per parent. |
| `subagent.max_lineage_depth` | `number` | `3` | Root counts as depth 1. |
| `subagent.default_timeout_ms` | `number` | `600_000` | Per-subagent timeout. |
| `subagent.default_auto_background_ms` | `number` | `15_000` | Sync-mode auto-background after N ms. |
| `subagent.send_message_wait_ms` | `number` | `120_000` | `SendMessage` default wait. |
| `subagent.inherit_hooks` | `boolean` | `true` | Children inherit parent's hook registry. |
| `subagent.inherit_permissions` | `boolean` | `true` | Children inherit scope-narrowed permission rules. |
| `subagent.strip_tools_by_default` | `string[]` | `["SpawnSubagent", "SendMessage", "ListSubagents", "PruneSubagent", "Swarm", "StartCoordinator", "EnterPlanMode", "ExitPlanMode"]` | Tools removed from children unless the caller opts in via `tool_allowlist`. |
| `subagent.worktree_base_path` | `string` | `".oni/worktrees"` | Isolation mode base path. |
| `subagent.worktree_auto_prune_on_merge` | `boolean` | `false` | Reserved. |
| `subagent.completed_log_size` | `number` | `200` | Opt #19 — max terminal subagent handles retained after they leave the live `_subagents` map. Preserves `list_subagents`/`wait_subagent` reads for terminal ids. Oldest evicted first; `0` disables retention. |

---

## `swarm` (S13)

| Field | Type | Default | Consumer |
|---|---|---|---|
| `swarm.default_timeout_ms` | `number` | `600_000` | Matches subagent timeout; swarm cannot outlive its workers. |
| `swarm.race_loser_grace_ms` | `number` | `5_000` | Grace period for losing branches after a race winner returns. |
| `swarm.allow_nested` | `boolean` | `false` | Strips `Swarm` from worker allowlist. |
| `swarm.debate_judge_prompt_template` | `string` | See `defaults.ts` | `{N}` + `{ANSWERS}` template for the judge turn. |

---

## `coordinator` (S14)

See `CoordinatorSettings` in `src/types.ts`. Defaults seed three worker profiles: `researcher` (read-only + scratchpad), `implementer` (read + edit + bash + tasks + scratchpad), `reviewer` (read-only + scratchpad). `default_auto_background_after_ms` = 30_000 (workers auto-background at 30 s; matches PRP intent "auto-background is the default").

---

## `lsp` (S15)

See `LspSettings` in `src/types.ts`. Servers seeded opt-in by binary availability; tools fail gracefully with `ELSP_SERVER_UNAVAILABLE` when a configured server's binary isn't on `$PATH`.

---

## `web` (S16)

See `WebSettings` in `src/types.ts`. Web tools (`WebFetch` / `WebSearch`) disabled by default; not registered unless explicitly opted in.

---

## `bash` — safety + background tasks (S04)

| Field | Type | Default | Consumer |
|---|---|---|---|
| `bash.safety_mode` | `"deny" \| "warn" \| "off"` | `"warn"` in shipped defaults; see `defaults.ts` | `"fatal"` detectors always deny regardless. |
| `bash.safety_custom_patterns` | `Array<{name, regex, severity}>` | `[]` | User-supplied detectors merged with built-ins. |
| `bash.max_output_bytes` | `number` | `262_144` (256 KiB) | Rolling in-memory tail cap. |
| `bash.kill_grace_ms` | `number` | `2_000` | SIGTERM→SIGKILL grace (or `taskkill /T`→`/T /F` on Windows). |
| `bash.finished_task_retention_sec` | `number` | `600` | Evict finished background tasks after this. |
| `bash.preserve_temp_on_kill` | `boolean` | `false` | Retain temp files from killed background tasks for forensics. |

---

## Cross-references

- ADRs at `docs/adr/` — design decisions. ADR-0005 (v0.1.1 hardening pass) and ADR-0006 (runtime-internals pattern) give context for how settings are threaded through the runtime.
- Optimizer log at `docs/prompts/oni-coding-agent-v0.2-optimizer-log.md` — recent backlog items that touched settings include #18 (`providers.allow_shell_credentials`), #1a (`system_prompt.*`), and #8 (`ONI_TIMING` — env-only, not a Settings field).
- Architecture map at `docs/ARCHITECTURE.md` — transport / pipeline context.

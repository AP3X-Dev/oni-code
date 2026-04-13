import { DynamicToolRegistry } from "@oni.bot/core/registry";
import { readFile } from "./read.js";
import { writeFile } from "./write.js";
import { listDir } from "./ls.js";
import { editFile } from "./edit.js";
import { grepFiles } from "./grep.js";
import { findFiles } from "./find.js";
import { BashController, spawnDetachedBash, sanitizeShellOutput } from "./bash.js";
import { ToolHost } from "../tool-host.js";
import type { RollbackLedger } from "../rollback-ledger.js";
import type { BackgroundBashRegistry } from "./background-bash-registry.js";
import { parseBashSafety, type CustomPattern, type SafetyMode } from "./bash-safety.js";
import { makeSkillTool, type SkillToolDeps } from "./skill.js";
import {
  makeEnterPlanModeTool,
  makeExitPlanModeTool,
  ENTER_PLAN_MODE_PARAMETERS,
  EXIT_PLAN_MODE_PARAMETERS,
} from "./plan-mode.js";
import {
  makeTaskCreateTool,
  makeTaskUpdateTool,
  makeTaskListTool,
  makeTaskGetTool,
  makeTaskStopTool,
  TASK_CREATE_PARAMETERS,
  TASK_UPDATE_PARAMETERS,
  TASK_LIST_PARAMETERS,
  TASK_GET_PARAMETERS,
  TASK_STOP_PARAMETERS,
} from "./tasks.js";
import {
  makeSpawnSubagentTool,
  makeAbortSubagentTool,
  makeSendMessageTool,
  makeListSubagentsTool,
  makePruneSubagentTool,
  SPAWN_SUBAGENT_PARAMETERS,
  ABORT_SUBAGENT_PARAMETERS,
  SEND_MESSAGE_PARAMETERS,
  LIST_SUBAGENTS_PARAMETERS,
  PRUNE_SUBAGENT_PARAMETERS,
} from "./subagent.js";
import { makeSwarmTool, SWARM_PARAMETERS } from "./swarm.js";
import {
  makeStartCoordinatorTool,
  START_COORDINATOR_PARAMETERS,
} from "./coordinator.js";
import {
  makeScratchpadReadTool,
  makeScratchpadWriteTool,
  makeScratchpadAppendTool,
  makeScratchpadDeleteTool,
  SCRATCHPAD_READ_PARAMETERS,
  SCRATCHPAD_WRITE_PARAMETERS,
  SCRATCHPAD_APPEND_PARAMETERS,
  SCRATCHPAD_DELETE_PARAMETERS,
} from "./scratchpad.js";
import {
  makeLspGotoDefinitionTool,
  makeLspFindReferencesTool,
  makeLspHoverTool,
  makeLspWorkspaceSymbolsTool,
  LSP_GOTO_DEFINITION_PARAMETERS,
  LSP_FIND_REFERENCES_PARAMETERS,
  LSP_HOVER_PARAMETERS,
  LSP_WORKSPACE_SYMBOLS_PARAMETERS,
  type LspToolDeps,
} from "./lsp.js";
import {
  makeWebFetchTool,
  makeWebSearchTool,
  WEB_FETCH_PARAMETERS,
  WEB_SEARCH_PARAMETERS,
  type WebToolDeps,
} from "./web.js";
import {
  makeMonitorTool,
  makeBackgroundBashListTool,
  makeBackgroundBashKillTool,
  MONITOR_PARAMETERS,
  BACKGROUND_BASH_LIST_PARAMETERS,
  BACKGROUND_BASH_KILL_PARAMETERS,
  type BackgroundTasksToolDeps,
} from "./background-tasks.js";
import {
  makeToolSearchTool,
  TOOL_SEARCH_PARAMETERS,
  type ToolSearchDeps,
} from "./tool-search.js";
import type { AgentRuntime } from "../runtime.js";
import type { SkillRegistry } from "../skills/registry.js";
import { getStreamWriter } from "@oni.bot/core";
import { randomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";
import { join as pathJoin } from "node:path";
import type { CoreToolResult } from "./read.js";

const READ_PARAMETERS = {
  type: "object",
  properties: {
    path: { type: "string", description: "File path, absolute or relative to cwd" },
    offset: { type: "integer", description: "1-indexed starting line", minimum: 1 },
    limit: { type: "integer", description: "Max number of lines to return (default 2000)", minimum: 1 },
  },
  required: ["path"],
  additionalProperties: false,
};

const WRITE_PARAMETERS = {
  type: "object",
  properties: {
    path: { type: "string", description: "File path to write (parent dirs created as needed)" },
    content: { type: "string", description: "UTF-8 file content" },
  },
  required: ["path", "content"],
  additionalProperties: false,
};

const LS_PARAMETERS = {
  type: "object",
  properties: {
    path: { type: "string", description: "Directory to list (default: cwd)" },
    limit: { type: "integer", description: "Max entries returned (default 500)", minimum: 1 },
  },
  additionalProperties: false,
};

const EDIT_PARAMETERS = {
  type: "object",
  properties: {
    path: { type: "string", description: "File to edit" },
    edits: {
      type: "array",
      items: {
        type: "object",
        properties: {
          old_text: { type: "string" },
          new_text: { type: "string" },
        },
        required: ["old_text", "new_text"],
        additionalProperties: false,
      },
      minItems: 1,
    },
    allow_fuzzy: {
      type: "boolean",
      description:
        "Per-call opt-in for unicode/whitespace normalization fallback. Requires settings.edit.allow_fuzzy also true. Normalizations applied are listed in the tool result and announced via an edit_fuzzy_applied event.",
    },
  },
  required: ["path", "edits"],
  additionalProperties: false,
};

const GREP_PARAMETERS = {
  type: "object",
  properties: {
    pattern: { type: "string", description: "Regex (or literal if literal=true) to match" },
    path: { type: "string", description: "Root path (default cwd)" },
    glob: { type: "string", description: "Glob filter, e.g. *.ts" },
    ignore_case: { type: "boolean" },
    literal: { type: "boolean", description: "Treat pattern as a literal string" },
    context: { type: "integer", description: "Lines of context before/after", minimum: 0 },
    limit: { type: "integer", description: "Max matching lines (default 100)", minimum: 1 },
  },
  required: ["pattern"],
  additionalProperties: false,
};

const FIND_PARAMETERS = {
  type: "object",
  properties: {
    pattern: { type: "string", description: "Glob pattern (minimatch) to match file paths" },
    path: { type: "string", description: "Root path (default cwd)" },
    limit: { type: "integer", description: "Max results (default 1000)", minimum: 1 },
  },
  required: ["pattern"],
  additionalProperties: false,
};

const BASH_PARAMETERS = {
  type: "object",
  properties: {
    command: { type: "string", description: "Shell command to execute" },
    timeout_ms: { type: "integer", description: "Timeout in milliseconds (default 10000)", minimum: 1 },
    cwd: { type: "string", description: "S04 — optional per-call working directory (overrides session default)" },
    run_in_background: {
      type: "boolean",
      description:
        "S04 — when true, spawn the command detached and return a task_id immediately. Subsequent output streams via bash_output_chunk events; completion via bash_task_finished. Query / kill via RPC commands bash_task_list / bash_task_get / bash_task_kill.",
    },
    description: { type: "string", description: "S04 — optional human-readable label carried on task-started events" },
  },
  required: ["command"],
  additionalProperties: false,
};

export type ToolRegistrationContext = {
  cwd: string;
  /** Optional shell path for the bash tool. */
  shellPath?: string;
  /** Optional string prepended to every bash command (e.g. `shopt -s expand_aliases`). */
  shellCommandPrefix?: string;
  /**
   * S02 — optional rollback ledger. When provided, `edit_file` and
   * `write_file` snapshot pre-images into this ledger keyed by the state's
   * `agent_id` and `turn_count`. The tool-executor + RPC `rollback_turn`
   * call `replay()` to restore.
   */
  rollbackLedger?: RollbackLedger;
  /**
   * S04 — optional per-runtime background-bash registry. When provided, the
   * `bash` tool supports `run_in_background: true`, which spawns detached
   * and registers the task for live-tail observation + RPC query/kill.
   * When omitted, background mode is not available (bash stays synchronous).
   */
  bashRegistry?: BackgroundBashRegistry;
  /**
   * S07 — skill registry + settings thunk + direct emitter. When provided,
   * registers the `Skill` built-in tool. When omitted, the tool is NOT
   * registered (legacy path / tests that don't exercise skills).
   */
  skillRegistry?: SkillRegistry;
  skillsGetSettings?: SkillToolDeps["getSettings"];
  skillsEmitDirect?: SkillToolDeps["emitDirect"];
  /**
   * S10 — late-bound runtime accessor. When provided along with a plan_mode
   * -enabled settings snapshot, the plan-mode tools are registered. Tools
   * register before the runtime is constructed; the accessor is invoked at
   * tool-call time so the runtime reference is always fresh.
   */
  planModeRuntime?: () => AgentRuntime | null;
  /**
   * S10 — settings thunk used at registration time to decide whether to
   * register plan-mode tools. When absent or `plan_mode.enabled === false`,
   * the tools are not registered.
   */
  planModeGetSettings?: () => import("../types.js").Settings;
  /**
   * S11 — late-bound runtime accessor for task tools. When provided with a
   * tasks-enabled settings snapshot, five task tools are registered.
   */
  tasksRuntime?: () => AgentRuntime | null;
  /**
   * S11 — settings thunk used at registration time to decide whether to
   * register task tools. When absent or `tasks.enabled === false`, the tools
   * are not registered.
   */
  tasksGetSettings?: () => import("../types.js").Settings;
  /**
   * S12-minimal — late-bound runtime accessor for subagent tools. When
   * provided with a `settings.subagent.enabled` snapshot, SpawnSubagent +
   * AbortSubagent are registered. The deferred subagent tools
   * (SendMessage / WaitSubagent / ListSubagents / PruneSubagent /
   * GetSubagent) are NOT registered in S12-minimal.
   */
  subagentRuntime?: () => AgentRuntime | null;
  subagentGetSettings?: () => import("../types.js").Settings;
  /**
   * S14 — scratchpad tool dependency bundle. When provided, the four
   * Scratchpad* tools are registered on this host. `resolveCoordinatorId`
   * is a thunk read at tool-call time (for a worker host: reads the
   * worker's metadata.coordinator_id; for a parent host: the currently
   * running coordinator's id, if any).
   */
  scratchpadDeps?: import("./scratchpad.js").ScratchpadToolDeps;
  /**
   * S15 — LSP tool deps. When provided, registers LspGotoDefinition /
   * LspFindReferences / LspHover / LspWorkspaceSymbols.
   */
  lspDeps?: LspToolDeps;
  /** Default `limit` for LspWorkspaceSymbols when the caller omits it. Defaults to 50. */
  lspWorkspaceSymbolsLimit?: number;
  /**
   * S16 — Web tool deps. When provided, registers WebFetch + WebSearch.
   * Individual tool activation gates on `settings.web.enabled` at call time.
   */
  webDeps?: WebToolDeps;
  /**
   * S17 — Background-tasks deps. When provided, registers Monitor +
   * BackgroundBashList + BackgroundBashKill.
   */
  backgroundTasksDeps?: BackgroundTasksToolDeps;
  /**
   * S18 — ToolSearch deps. When provided, registers the ToolSearch tool.
   * Promotion target is a `DynamicToolRegistry`/`ToolHost` accessor; in
   * practice `() => registry` (self-reference) is the typical wiring.
   */
  toolSearchDeps?: ToolSearchDeps;
};

export type RegisteredTools = {
  /** Reference to the session's BashController — callers can `abortCurrent()` it (Item #4a). */
  bashController: BashController;
};

/**
 * Register all v1 built-in tools on `registry` (DynamicToolRegistry or
 * ToolHost), binding them to a `cwd` so relative paths resolve consistently
 * per session. ToolHost also retains a handler map for the tool_executor
 * node; plain DynamicToolRegistry gets only the core registration.
 *
 * Returns a handle to the session's `BashController` so callers (runtime /
 * RPC abort_bash) can cancel in-flight shell commands.
 */
export function registerBuiltinTools(
  registry: DynamicToolRegistry | ToolHost,
  ctx: ToolRegistrationContext,
): RegisteredTools {
  registry.register(
    "read_file",
    async (args, state) => {
      const stateObj = (state ?? {}) as {
        agent_id?: unknown;
        settings?: { edit?: { max_freshness_file_bytes?: unknown } };
      };
      const readCtx: Parameters<typeof readFile>[1] = {};
      if (typeof stateObj.agent_id === "string") readCtx.agent_id = stateObj.agent_id;
      const maxBytes = stateObj.settings?.edit?.max_freshness_file_bytes;
      if (typeof maxBytes === "number") readCtx.max_freshness_file_bytes = maxBytes;
      return readFile(
        { ...(args as Record<string, unknown>), cwd: ctx.cwd } as Parameters<typeof readFile>[0],
        readCtx,
      );
    },
    { description: "Read a file and return its contents with 1-indexed line numbers", parameters: READ_PARAMETERS },
  );

  registry.register(
    "write_file",
    async (args, state) => {
      const stateObj = (state ?? {}) as {
        agent_id?: unknown;
        turn_count?: unknown;
        settings?: { edit?: { max_freshness_file_bytes?: unknown; verify_fatal?: unknown } };
      };
      const writeCtx: Parameters<typeof writeFile>[1] = {};
      if (ctx.rollbackLedger) writeCtx.rollbackLedger = ctx.rollbackLedger;
      if (typeof stateObj.agent_id === "string") writeCtx.agent_id = stateObj.agent_id;
      if (typeof stateObj.turn_count === "number") writeCtx.turn_index = stateObj.turn_count;
      const maxBytes = stateObj.settings?.edit?.max_freshness_file_bytes;
      if (typeof maxBytes === "number") writeCtx.max_freshness_file_bytes = maxBytes;
      if (stateObj.settings?.edit?.verify_fatal === true) writeCtx.verify_fatal = true;
      return writeFile(
        { ...(args as Record<string, unknown>), cwd: ctx.cwd } as Parameters<typeof writeFile>[0],
        writeCtx,
      );
    },
    { description: "Write content to a file (creates parent dirs; overwrites existing)", parameters: WRITE_PARAMETERS },
  );

  registry.register(
    "list_dir",
    async (args) =>
      listDir({ ...(args as Record<string, unknown>), cwd: ctx.cwd } as Parameters<typeof listDir>[0]),
    { description: "List the entries in a directory, directories suffixed with /", parameters: LS_PARAMETERS },
  );

  registry.register(
    "edit_file",
    async (args, state) => {
      const stateObj = (state ?? {}) as {
        agent_id?: unknown;
        turn_count?: unknown;
        file_freshness?: unknown;
        settings?: {
          edit?: {
            freshness_mode?: unknown;
            freshness_ttl_ms?: unknown;
            allow_fuzzy?: unknown;
            verify_fatal?: unknown;
            max_freshness_file_bytes?: unknown;
          };
        };
      };
      const editCtx: Parameters<typeof editFile>[1] = {};
      if (ctx.rollbackLedger) editCtx.rollbackLedger = ctx.rollbackLedger;
      if (typeof stateObj.agent_id === "string") editCtx.agent_id = stateObj.agent_id;
      if (typeof stateObj.turn_count === "number") editCtx.turn_index = stateObj.turn_count;
      if (stateObj.file_freshness && typeof stateObj.file_freshness === "object") {
        editCtx.file_freshness = stateObj.file_freshness as Record<string, never>;
      }
      const editSettings = stateObj.settings?.edit;
      if (editSettings) {
        const mode = editSettings.freshness_mode;
        if (mode === "strict" || mode === "warn" || mode === "off") editCtx.freshness_mode = mode;
        if (typeof editSettings.freshness_ttl_ms === "number") editCtx.freshness_ttl_ms = editSettings.freshness_ttl_ms;
        if (editSettings.allow_fuzzy === true) editCtx.allow_fuzzy = true;
        if (editSettings.verify_fatal === true) editCtx.verify_fatal = true;
        if (typeof editSettings.max_freshness_file_bytes === "number") {
          editCtx.max_freshness_file_bytes = editSettings.max_freshness_file_bytes;
        }
      }
      return editFile(
        { ...(args as Record<string, unknown>), cwd: ctx.cwd } as Parameters<typeof editFile>[0],
        editCtx,
      );
    },
    {
      description: "Apply one or more text replacements to a file (exact-match only; freshness-guarded; post-write verified)",
      parameters: EDIT_PARAMETERS,
    },
  );

  registry.register(
    "grep_files",
    async (args) =>
      grepFiles({ ...(args as Record<string, unknown>), cwd: ctx.cwd } as Parameters<typeof grepFiles>[0]),
    { description: "Search file contents with ripgrep", parameters: GREP_PARAMETERS },
  );

  registry.register(
    "find_files",
    async (args) =>
      findFiles({ ...(args as Record<string, unknown>), cwd: ctx.cwd } as Parameters<typeof findFiles>[0]),
    { description: "Find files matching a glob pattern", parameters: FIND_PARAMETERS },
  );

  // One BashController per session — state (cwd/env) is held across calls
  // even though the v1 shell spawns per-call (full persistent-shell with
  // alias carry-over is scheduled for G10a).
  const bashController = new BashController({
    cwd: ctx.cwd,
    ...(ctx.shellPath !== undefined ? { shellPath: ctx.shellPath } : {}),
    ...(ctx.shellCommandPrefix !== undefined ? { shellCommandPrefix: ctx.shellCommandPrefix } : {}),
  });

  registry.register(
    "bash",
    async (args, state) => {
      const stateObj = (state ?? {}) as {
        agent_id?: unknown;
        settings?: {
          bash?: {
            safety_mode?: SafetyMode;
            safety_custom_patterns?: CustomPattern[];
            max_output_bytes?: number;
          };
        };
      };
      const agentId = typeof stateObj.agent_id === "string" ? stateObj.agent_id : "";
      const bashSettings = stateObj.settings?.bash;
      const safetyMode: SafetyMode = bashSettings?.safety_mode ?? "warn";
      const customPatterns: CustomPattern[] = bashSettings?.safety_custom_patterns ?? [];

      const rawArgs = args as Record<string, unknown>;
      const command = typeof rawArgs.command === "string" ? rawArgs.command : "";
      const cwd = typeof rawArgs.cwd === "string" && rawArgs.cwd.length > 0 ? rawArgs.cwd : ctx.cwd;
      const runInBackground = rawArgs.run_in_background === true;
      const description = typeof rawArgs.description === "string" ? rawArgs.description : undefined;
      const timeout_ms = typeof rawArgs.timeout_ms === "number" ? rawArgs.timeout_ms : undefined;

      // Project-root heuristic for `rm -rf *` detector.
      let hasGit = false;
      let hasPackageManifest = false;
      try {
        await fsp.stat(pathJoin(cwd, ".git"));
        hasGit = true;
      } catch {
        /* */
      }
      if (!hasGit) {
        for (const manifest of ["package.json", "Cargo.toml", "pyproject.toml", "go.mod"]) {
          try {
            await fsp.stat(pathJoin(cwd, manifest));
            hasPackageManifest = true;
            break;
          } catch {
            /* */
          }
        }
      }

      const safety = parseBashSafety(command, safetyMode, customPatterns, {
        cwd,
        hasGit,
        hasPackageManifest,
      });

      // Emit telemetry before acting on the decision so observers see the
      // hits either way.
      let writer: { emit?: (type: string, payload: unknown) => void } | undefined;
      try {
        writer = getStreamWriter() ?? undefined;
      } catch {
        writer = undefined;
      }

      if (safety.decision === "deny") {
        const names = safety.hits.map((h) => h.name).join(", ");
        writer?.emit?.("bash_safety_warning", {
          cmd: command,
          agent_id: agentId,
          hits: safety.hits,
          decision: "deny",
        });
        const result: CoreToolResult = {
          tool_name: "bash",
          success: false,
          output: `EUNSAFE_CMD: ${names}`,
          error: `EUNSAFE_CMD: ${names}`,
          class: "recoverable",
        };
        return result;
      }
      if (safety.decision === "warn") {
        writer?.emit?.("bash_safety_warning", {
          cmd: command,
          agent_id: agentId,
          hits: safety.hits,
          decision: "warn",
        });
      }

      // S04 — background dispatch.
      if (runInBackground) {
        if (!ctx.bashRegistry) {
          const result: CoreToolResult = {
            tool_name: "bash",
            success: false,
            output: "",
            error: "background mode unavailable (no registry configured)",
            class: "recoverable",
          };
          return result;
        }
        const task_id = randomUUID();
        const child = spawnDetachedBash({
          command,
          cwd,
          ...(ctx.shellPath !== undefined ? { shellPath: ctx.shellPath } : {}),
          ...(ctx.shellCommandPrefix !== undefined ? { shellCommandPrefix: ctx.shellCommandPrefix } : {}),
        });
        const task = ctx.bashRegistry.register({
          task_id,
          agent_id: agentId,
          cmd: command,
          cwd,
          child,
        });
        const result: CoreToolResult = {
          tool_name: "bash",
          success: true,
          output: JSON.stringify({
            background_task_id: task_id,
            started_at: task.started_at,
            pid: task.pid,
            description: description ?? null,
            message: `Started background task ${task_id}`,
          }),
          class: "ok",
        };
        return result;
      }

      // Foreground — call BashController.exec with onUpdate hooked into
      // live-tail event emission. Uses a synthetic task_id stable within
      // this exec so downstream consumers can associate chunks.
      const fgTaskId = `fg-${agentId || "anon"}-${Date.now()}`;
      let seq = 0;
      const execArgs: Parameters<typeof bashController.exec>[0] = {
        command,
        cwd,
      };
      if (typeof timeout_ms === "number") execArgs.timeout_ms = timeout_ms;
      execArgs.onUpdate = (chunk: string) => {
        // `chunk` is already sanitized by BashController.
        seq += 1;
        try {
          writer?.emit?.("bash_output_chunk", {
            task_id: fgTaskId,
            agent_id: agentId,
            // Stream is unknown at the onUpdate boundary (existing controller
            // collapses stdout+stderr through the same hook); tag as
            // "combined" so consumers know this is foreground-live-tail.
            stream: "combined",
            chunk,
            seq,
          });
        } catch {
          /* */
        }
      };
      return bashController.exec(execArgs);
    },
    { description: "Run a shell command with streaming, ANSI-stripped output", parameters: BASH_PARAMETERS },
  );

  // S07 — register Skill tool when registry + deps are provided.
  if (ctx.skillRegistry && ctx.skillsGetSettings && ctx.skillsEmitDirect) {
    const spec = makeSkillTool({
      registry: ctx.skillRegistry,
      getSettings: ctx.skillsGetSettings,
      emitDirect: ctx.skillsEmitDirect,
    });
    registry.register(spec.name, spec.handler, {
      description: spec.description,
      parameters: spec.parameters,
    });
  }

  // S10 — register plan-mode tools when enabled + runtime accessor wired.
  if (ctx.planModeRuntime && ctx.planModeGetSettings) {
    const planSettings = ctx.planModeGetSettings().plan_mode;
    if (planSettings?.enabled !== false) {
      const enterHandler = makeEnterPlanModeTool({ runtime: ctx.planModeRuntime });
      const exitHandler = makeExitPlanModeTool({ runtime: ctx.planModeRuntime });
      registry.register(
        "EnterPlanMode",
        async (args) => enterHandler((args ?? {}) as Record<string, unknown>),
        {
          description:
            "Enter plan mode. Locks write-side tools to the plan file; agent drafts a plan; call ExitPlanMode to proceed or abandon.",
          parameters: ENTER_PLAN_MODE_PARAMETERS,
        },
      );
      registry.register(
        "ExitPlanMode",
        async (args) => exitHandler((args ?? {}) as Record<string, unknown>),
        {
          description:
            "Exit plan mode. approved:true restores prior mode + anchors a checkpoint for rollback; approved:false abandons the plan.",
          parameters: EXIT_PLAN_MODE_PARAMETERS,
        },
      );
    }
  }

  // S11 — register task tools when enabled + runtime accessor wired.
  if (ctx.tasksRuntime && ctx.tasksGetSettings) {
    const tasksSettings = ctx.tasksGetSettings().tasks;
    if (tasksSettings?.enabled !== false) {
      const createHandler = makeTaskCreateTool({ runtime: ctx.tasksRuntime });
      const updateHandler = makeTaskUpdateTool({ runtime: ctx.tasksRuntime });
      const listHandler = makeTaskListTool({ runtime: ctx.tasksRuntime });
      const getHandler = makeTaskGetTool({ runtime: ctx.tasksRuntime });
      const stopHandler = makeTaskStopTool({ runtime: ctx.tasksRuntime });
      registry.register(
        "TaskCreate",
        async (args, state) => createHandler((args ?? {}) as Record<string, unknown>, state),
        {
          description:
            "Create a task to track multi-step work. Required: title. Optional: description, priority, depends_on, assignee_agent_id, metadata.",
          parameters: TASK_CREATE_PARAMETERS,
        },
      );
      registry.register(
        "TaskUpdate",
        async (args, state) => updateHandler((args ?? {}) as Record<string, unknown>, state),
        {
          description:
            "Update a task's status or fields. Valid transitions: pending→in_progress|cancelled; in_progress→completed|failed|cancelled|pending. Terminal statuses (completed/failed/cancelled) cannot be changed.",
          parameters: TASK_UPDATE_PARAMETERS,
        },
      );
      registry.register(
        "TaskList",
        async (args, state) => listHandler((args ?? {}) as Record<string, unknown>, state),
        {
          description:
            "List tasks. Default scope filters by current agent_id; scope 'all' returns every task in the thread. include_terminal default false.",
          parameters: TASK_LIST_PARAMETERS,
        },
      );
      registry.register(
        "TaskGet",
        async (args) => getHandler((args ?? {}) as Record<string, unknown>),
        {
          description: "Fetch a single task by task_id.",
          parameters: TASK_GET_PARAMETERS,
        },
      );
      registry.register(
        "TaskStop",
        async (args, state) => stopHandler((args ?? {}) as Record<string, unknown>, state),
        {
          description:
            "Cancel a task. Shortcut for TaskUpdate({status: 'cancelled'}). Optional reason is stored on metadata.cancel_reason.",
          parameters: TASK_STOP_PARAMETERS,
        },
      );
    }
  }

  // S12-minimal — register SpawnSubagent + AbortSubagent when enabled. The
  // deferred subagent tools (SendMessage, WaitSubagent, ListSubagents,
  // PruneSubagent, GetSubagent) are NOT registered in S12-minimal.
  if (ctx.subagentRuntime && ctx.subagentGetSettings) {
    const sub = ctx.subagentGetSettings().subagent;
    if (sub?.enabled !== false) {
      const spawnHandler = makeSpawnSubagentTool({ runtime: ctx.subagentRuntime });
      const abortHandler = makeAbortSubagentTool({ runtime: ctx.subagentRuntime });
      registry.register(
        "SpawnSubagent",
        async (args) => spawnHandler((args ?? {}) as Record<string, unknown>),
        {
          description:
            "Spawn a subagent (sync mode) with a narrowed permission mode + tool allowlist. Blocks the parent turn until the subagent reaches a terminal state.",
          parameters: SPAWN_SUBAGENT_PARAMETERS,
        },
      );
      registry.register(
        "AbortSubagent",
        async (args) => abortHandler((args ?? {}) as Record<string, unknown>),
        {
          description:
            "Cancel a direct-child subagent by id. Propagates via the runtime's lineage walk.",
          parameters: ABORT_SUBAGENT_PARAMETERS,
        },
      );

      // S12-extended — SendMessage / ListSubagents / PruneSubagent tools.
      const sendMessageHandler = makeSendMessageTool({ runtime: ctx.subagentRuntime });
      const listSubagentsHandler = makeListSubagentsTool({ runtime: ctx.subagentRuntime });
      const pruneSubagentHandler = makePruneSubagentTool({ runtime: ctx.subagentRuntime });
      registry.register(
        "SendMessage",
        async (args) => sendMessageHandler((args ?? {}) as Record<string, unknown>),
        {
          description:
            "Send a user-level follow-up message into a running subagent's queue. Parent receives subagent_message_sent event.",
          parameters: SEND_MESSAGE_PARAMETERS,
        },
      );
      registry.register(
        "ListSubagents",
        async (args) => listSubagentsHandler((args ?? {}) as Record<string, unknown>),
        {
          description:
            "List direct children or the full lineage of subagents (scope: 'direct' | 'lineage'). Defaults to 'direct'.",
          parameters: LIST_SUBAGENTS_PARAMETERS,
        },
      );
      registry.register(
        "PruneSubagent",
        async (args) => pruneSubagentHandler((args ?? {}) as Record<string, unknown>),
        {
          description:
            "Drop a terminal subagent's handle from the in-memory map. remove_worktree: true additionally runs `git worktree remove --force` when the handle was spawned with execution_mode: 'worktree'.",
          parameters: PRUNE_SUBAGENT_PARAMETERS,
        },
      );

      // S13 — Swarm tool. Registers when subagent surface is enabled
      // (subagent foundation is a prereq).
      const swarmHandler = makeSwarmTool({
        runtime: ctx.subagentRuntime,
        getSettings: ctx.subagentGetSettings,
      });
      registry.register(
        "Swarm",
        async (args) => swarmHandler((args ?? {}) as Record<string, unknown>),
        {
          description:
            "Run a multi-topology swarm of subagents (fan_out, sequential, race, debate). Composes on top of SpawnSubagent + WaitSubagent. Returns aggregated SwarmResult; lifecycle events bubble through the parent's event stream.",
          parameters: SWARM_PARAMETERS,
        },
      );

      // S14 — StartCoordinator tool. Composes on top of SpawnSubagent via
      // the runtime's coordinator module; worker profiles live in settings.
      const coordinatorHandler = makeStartCoordinatorTool({
        runtime: ctx.subagentRuntime,
      });
      registry.register(
        "StartCoordinator",
        async (args) => coordinatorHandler((args ?? {}) as Record<string, unknown>),
        {
          description:
            "Supervisor-pattern coordinator over named worker profiles with a sibling-shared scratchpad. brief is shared across workers; each worker resolves a profile from settings.coordinator.worker_profiles. topology: fan_out | sequential. Returns CoordinatorResult; lifecycle events bubble through parent's event stream.",
          parameters: START_COORDINATOR_PARAMETERS,
        },
      );
    }
  }
  // --- Scratchpad tools (parent + worker surface) ---------------------------
  // The scratchpad tool set is registered unconditionally when the subagent
  // surface is enabled; parent-side `resolveCoordinatorId` is a thunk read at
  // tool-call time (parent calls from an active coordinator context). Workers
  // get their own scratchpad tool instances wired via the subagent factory
  // (see factory.ts) — those bind to the worker's metadata.coordinator_id.
  if (ctx.scratchpadDeps) {
    const readHandler = makeScratchpadReadTool(ctx.scratchpadDeps);
    const writeHandler = makeScratchpadWriteTool(ctx.scratchpadDeps);
    const appendHandler = makeScratchpadAppendTool(ctx.scratchpadDeps);
    const deleteHandler = makeScratchpadDeleteTool(ctx.scratchpadDeps);
    registry.register(
      "ScratchpadRead",
      async (args) => readHandler((args ?? {}) as Record<string, unknown>),
      { description: "Read scratchpad — key returns a single value; omit for full snapshot.", parameters: SCRATCHPAD_READ_PARAMETERS },
    );
    registry.register(
      "ScratchpadWrite",
      async (args) => writeHandler((args ?? {}) as Record<string, unknown>),
      { description: "Overwrite scratchpad key. Gated by settings.coordinator.allow_worker_scratchpad_write.", parameters: SCRATCHPAD_WRITE_PARAMETERS },
    );
    registry.register(
      "ScratchpadAppend",
      async (args) => appendHandler((args ?? {}) as Record<string, unknown>),
      { description: "Append to scratchpad key. Creates if absent.", parameters: SCRATCHPAD_APPEND_PARAMETERS },
    );
    registry.register(
      "ScratchpadDelete",
      async (args) => deleteHandler((args ?? {}) as Record<string, unknown>),
      { description: "Delete a scratchpad key. Returns silently if absent.", parameters: SCRATCHPAD_DELETE_PARAMETERS },
    );
  }

  // S15 — LSP tools. Registered when `lspDeps` is wired; individual calls
  // fail recoverable with `ELSP_NOT_STARTED` when the resolver returns null,
  // so the tool list is always complete and enablement is call-time.
  if (ctx.lspDeps) {
    const defaultLimit = ctx.lspWorkspaceSymbolsLimit ?? 50;
    const lspDeps = ctx.lspDeps;
    const gotoDef = makeLspGotoDefinitionTool(lspDeps);
    const findRefs = makeLspFindReferencesTool(lspDeps);
    const hover = makeLspHoverTool(lspDeps);
    const workspaceSymbols = makeLspWorkspaceSymbolsTool(lspDeps, defaultLimit);
    registry.register(
      "LspGotoDefinition",
      async (args) => gotoDef((args ?? {}) as Record<string, unknown>),
      {
        description:
          "Jump to the definition(s) of a symbol at (file, line, column). 1-based position. Returns normalized Location list.",
        parameters: LSP_GOTO_DEFINITION_PARAMETERS,
      },
    );
    registry.register(
      "LspFindReferences",
      async (args) => findRefs((args ?? {}) as Record<string, unknown>),
      {
        description:
          "Find all references to the symbol at (file, line, column). `include_declaration` toggles declaration inclusion.",
        parameters: LSP_FIND_REFERENCES_PARAMETERS,
      },
    );
    registry.register(
      "LspHover",
      async (args) => hover((args ?? {}) as Record<string, unknown>),
      {
        description: "Return hover contents (signature/doc) for a symbol at (file, line, column).",
        parameters: LSP_HOVER_PARAMETERS,
      },
    );
    registry.register(
      "LspWorkspaceSymbols",
      async (args) => workspaceSymbols((args ?? {}) as Record<string, unknown>),
      {
        description: "Search workspace symbols matching `query`. Optional `limit` (default 50, max 500).",
        parameters: LSP_WORKSPACE_SYMBOLS_PARAMETERS,
      },
    );
  }

  // S16 — Web tools. Registration always succeeds; the enabled flag is
  // checked at call-time so toggling `settings.web.enabled` doesn't require
  // re-registering tools.
  if (ctx.webDeps) {
    const webDeps = ctx.webDeps;
    const fetchHandler = makeWebFetchTool(webDeps);
    const searchHandler = makeWebSearchTool(webDeps);
    registry.register(
      "WebFetch",
      async (args) => fetchHandler((args ?? {}) as Record<string, unknown>),
      {
        description:
          "Fetch a URL; HTML auto-converted to markdown, JSON pretty-printed, binaries refused. Disabled by default via settings.web.enabled.",
        parameters: WEB_FETCH_PARAMETERS,
      },
    );
    registry.register(
      "WebSearch",
      async (args) => searchHandler((args ?? {}) as Record<string, unknown>),
      {
        description:
          "Search the web via the configured provider (Brave / DuckDuckGo HTML / etc). Disabled by default via settings.web.enabled.",
        parameters: WEB_SEARCH_PARAMETERS,
      },
    );
  }

  // S17 — background-tasks tools (Monitor + list + kill).
  if (ctx.backgroundTasksDeps) {
    const bgDeps = ctx.backgroundTasksDeps;
    const monitor = makeMonitorTool(bgDeps);
    const listBg = makeBackgroundBashListTool(bgDeps);
    const killBg = makeBackgroundBashKillTool(bgDeps);
    registry.register(
      "Monitor",
      async (args) => monitor((args ?? {}) as Record<string, unknown>),
      {
        description:
          "Cursor-based tail of a background bash task. Pass prior next_cursor to drain incremental output; follow:true blocks up to timeout_ms.",
        parameters: MONITOR_PARAMETERS,
      },
    );
    registry.register(
      "BackgroundBashList",
      async (args, state) => listBg((args ?? {}) as Record<string, unknown>, state),
      {
        description:
          "List background bash tasks. scope:'mine' (default) filters to caller agent_id; scope:'all' returns every task. Optional state filter.",
        parameters: BACKGROUND_BASH_LIST_PARAMETERS,
      },
    );
    registry.register(
      "BackgroundBashKill",
      async (args) => killBg((args ?? {}) as Record<string, unknown>),
      {
        description:
          "Kill a background bash task by task_id. SIGTERM default with kill-ladder escalation; signal:'SIGKILL' skips grace.",
        parameters: BACKGROUND_BASH_KILL_PARAMETERS,
      },
    );
  }

  // S18 — ToolSearch. Promotes deferred tools onto the active registry when
  // matched. Free text / select:A,B / +required token forms.
  if (ctx.toolSearchDeps) {
    const tsDeps = ctx.toolSearchDeps;
    const toolSearch = makeToolSearchTool(tsDeps);
    registry.register(
      "ToolSearch",
      async (args) => toolSearch((args ?? {}) as Record<string, unknown>),
      {
        description:
          "Search deferred tools and surface their schemas (matches become callable). Forms: 'select:A,B' (exact names), free text (token-overlap rank), '+token' (required).",
        parameters: TOOL_SEARCH_PARAMETERS,
      },
    );
  }

  return { bashController };
}

// Export a helper for callers who want to sanitize chunks externally.
export { sanitizeShellOutput };

export { readFile, writeFile, listDir, editFile, grepFiles, findFiles, BashController };

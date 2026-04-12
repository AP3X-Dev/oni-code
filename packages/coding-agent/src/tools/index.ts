import { DynamicToolRegistry } from "@oni.bot/core/registry";
import { readFile } from "./read.js";
import { writeFile } from "./write.js";
import { listDir } from "./ls.js";
import { editFile } from "./edit.js";
import { grepFiles } from "./grep.js";
import { findFiles } from "./find.js";
import { BashController } from "./bash.js";
import { ToolHost } from "../tool-host.js";
import type { RollbackLedger } from "../rollback-ledger.js";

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
    async (args) => bashController.exec(args as Parameters<typeof bashController.exec>[0]),
    { description: "Run a shell command with streaming, ANSI-stripped output", parameters: BASH_PARAMETERS },
  );

  return { bashController };
}

export { readFile, writeFile, listDir, editFile, grepFiles, findFiles, BashController };

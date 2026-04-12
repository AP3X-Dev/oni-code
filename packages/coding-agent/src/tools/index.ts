import { DynamicToolRegistry } from "@oni.bot/core/registry";
import { readFile } from "./read.js";
import { writeFile } from "./write.js";
import { listDir } from "./ls.js";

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

export type ToolRegistrationContext = {
  cwd: string;
};

/**
 * Register all v1 built-in tools on `registry`, binding them to a `cwd` so
 * relative paths resolve consistently per session.
 */
export function registerBuiltinTools(
  registry: DynamicToolRegistry,
  ctx: ToolRegistrationContext,
): DynamicToolRegistry {
  registry.register(
    "read_file",
    async (args) => readFile({ ...(args as Record<string, unknown>), cwd: ctx.cwd } as Parameters<typeof readFile>[0]),
    { description: "Read a file and return its contents with 1-indexed line numbers", parameters: READ_PARAMETERS },
  );

  registry.register(
    "write_file",
    async (args) =>
      writeFile({ ...(args as Record<string, unknown>), cwd: ctx.cwd } as Parameters<typeof writeFile>[0]),
    { description: "Write content to a file (creates parent dirs; overwrites existing)", parameters: WRITE_PARAMETERS },
  );

  registry.register(
    "list_dir",
    async (args) =>
      listDir({ ...(args as Record<string, unknown>), cwd: ctx.cwd } as Parameters<typeof listDir>[0]),
    { description: "List the entries in a directory, directories suffixed with /", parameters: LS_PARAMETERS },
  );

  return registry;
}

export { readFile, writeFile, listDir };

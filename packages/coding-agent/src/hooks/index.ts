/**
 * S06 — hooks barrel. Named exports only.
 */

export type {
  HookEventName,
  HookSpec,
  HookPayload,
  HookPayloadBase,
  HookDispatchResult,
  HookFailMode,
  HooksSettings,
  ParsedHookResponse,
  RunShellCommandOpts,
  RunShellCommandResult,
} from "./types.js";
export { filterHooksForContext } from "./filter.js";
export type { FilterContext } from "./filter.js";
export { parseHookResponse } from "./response.js";
export { createHooksEngine } from "./engine.js";
export type { HooksEngine, HooksEngineOpts } from "./engine.js";
export { runShellCommand, HOOK_OUTPUT_CAP_BYTES } from "./run-shell-command.js";

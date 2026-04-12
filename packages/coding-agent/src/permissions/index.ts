/**
 * S05 — permissions layer barrel. Named exports only.
 */

export { globMatch, globToRegex, matchesRule, extractPathArg } from "./rules.js";
export { BUILTIN_SENSITIVE_PATTERNS, detectSensitive } from "./sensitive.js";
export { createPermissionStorage } from "./storage.js";
export type { PermissionStorage } from "./storage.js";
export { createPermissionManager } from "./manager.js";
export type { PermissionManager, PermissionManagerOpts } from "./manager.js";

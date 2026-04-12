/**
 * Barrel re-export: keep ExtensionAPI accessible from a single subpath so
 * extension authors don't need to reach into `../types.js` for type defs.
 */
export type { ExtensionAPI, ExtensionEventType, ExtensionEventHandler, ExtensionContext } from "../types.js";
export { ExtensionHost } from "./runner.js";
export type { ToolCallBlock } from "./runner.js";
export { loadExtensionFile, watchExtensionDirs, extensionNameFromPath } from "./loader.js";
export type { ExtensionWatcher, ExtensionModule } from "./loader.js";

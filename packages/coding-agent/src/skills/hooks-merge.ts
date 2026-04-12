/**
 * S07 — settings-merge layer for skill-declared hooks.
 *
 * HooksEngine reads hook specs from `settings.hooks.events` via a
 * `getSettings` thunk. Rather than mutate the engine, we produce a shallow
 * copy of settings with `hooks.events[eventName] = [...userSpecs,
 * ...activeSkillSpecs]` per event name. Wired in main.ts by passing the
 * thunk `() => mergeHooksWithSkills(baseSettings, registry, ctx)`.
 *
 * Pure function — does NOT mutate the passed settings.
 */

import type { Settings } from "../types.js";
import type { HookEventName, HookSpec } from "../hooks/index.js";
import type { SkillRegistry } from "./registry.js";

export function mergeHooksWithSkills(
  baseSettings: Settings,
  registry: SkillRegistry,
  ctx: { cwd: string; agent_role: string },
): Settings {
  const skillSpec = registry.activeHooksSpec(ctx);
  const baseEvents = (baseSettings.hooks?.events ?? {}) as Record<string, HookSpec[]>;

  // Union of event names — base + skills.
  const allEvents = new Set<string>([
    ...Object.keys(baseEvents),
    ...Object.keys(skillSpec),
  ]);

  const mergedEvents: Record<string, HookSpec[]> = {};
  for (const eventName of allEvents) {
    const baseList = baseEvents[eventName] ?? [];
    const skillList = (skillSpec[eventName as HookEventName] ?? []) as HookSpec[];
    if (baseList.length === 0 && skillList.length === 0) continue;
    mergedEvents[eventName] = [...baseList, ...skillList];
  }

  return {
    ...baseSettings,
    hooks: {
      ...baseSettings.hooks,
      events: mergedEvents,
    },
  };
}

import { describe, expect, it } from "vitest";
import { defaultSettings } from "../src/defaults.js";
import { deepMergeSettings } from "../src/settings.js";
import type { Settings } from "../src/types.js";

describe("settings.loop deep-merge (S01)", () => {
  it("partial override of loop.max_turns_by_role.root leaves siblings intact", () => {
    const base = defaultSettings();
    const override: Partial<Settings> = {
      loop: {
        max_turns_by_role: { root: 5 },
      },
    } as unknown as Partial<Settings>;

    const merged = deepMergeSettings(base, override);

    expect(merged.loop.max_turns_by_role.root).toBe(5);
    expect(merged.loop.max_turns_by_role.subagent).toBe(40);
    expect(merged.loop.max_turns_by_role.coordinator).toBe(20);
    expect(merged.loop.dedup_window).toBe(6);
    expect(merged.loop.read_only_tools).toEqual(["read_file", "grep_files", "find_files", "list_dir"]);
  });
});

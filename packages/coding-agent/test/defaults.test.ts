import { describe, expect, it } from "vitest";
import { DEFAULT_SYSTEM_PROMPT, defaultSettings } from "../src/defaults.js";

describe("defaultSettings", () => {
  const s = defaultSettings();

  it("returns a fresh object each call", () => {
    const a = defaultSettings();
    const b = defaultSettings();
    expect(a).not.toBe(b);
    a.theme = "mutated";
    expect(b.theme).not.toBe("mutated");
  });

  it("has sane defaults for thinking + UI", () => {
    expect(s.default_thinking_level).toBe("off");
    expect(s.theme).toBe("dark");
    expect(s.double_escape_action).toBe("tree");
    expect(s.tree_filter_mode).toBe("default");
    expect(s.autocomplete_max_visible).toBeGreaterThan(0);
    expect(s.hide_thinking_block).toBe(false);
  });

  it("populates all nested subobjects with expected shapes", () => {
    expect(s.compaction).toMatchObject({
      enabled: expect.any(Boolean),
      reserve_tokens: expect.any(Number),
      keep_recent_tokens: expect.any(Number),
    });
    expect(s.branch_summary).toMatchObject({
      reserve_tokens: expect.any(Number),
      skip_prompt: expect.any(Boolean),
    });
    expect(s.retry).toMatchObject({
      enabled: expect.any(Boolean),
      max_retries: expect.any(Number),
      base_delay_ms: expect.any(Number),
      max_delay_ms: expect.any(Number),
    });
    expect(s.terminal).toMatchObject({
      show_images: expect.any(Boolean),
      clear_on_shrink: expect.any(Boolean),
    });
    expect(s.images).toMatchObject({
      auto_resize: expect.any(Boolean),
      block_images: expect.any(Boolean),
    });
    expect(s.markdown).toMatchObject({
      code_block_indent: expect.any(String),
    });
  });

  it("has array collections empty by default", () => {
    expect(s.packages).toEqual([]);
    expect(s.extensions).toEqual([]);
    expect(s.skills).toEqual([]);
    expect(s.prompts).toEqual([]);
    expect(s.themes).toEqual([]);
  });

  it("devtools settings are disabled by default + port 7823", () => {
    expect(s.devtools_enabled).toBe(false);
    expect(s.devtools_port).toBe(7823);
  });

  it("enables skill commands by default", () => {
    expect(s.enable_skill_commands).toBe(true);
  });

  it("has all ~40 required Settings keys", () => {
    const expected = [
      "default_provider",
      "default_model",
      "default_thinking_level",
      "thinking_budgets",
      "hide_thinking_block",
      "theme",
      "quiet_startup",
      "collapse_changelog",
      "double_escape_action",
      "tree_filter_mode",
      "editor_padding_x",
      "autocomplete_max_visible",
      "show_hardware_cursor",
      "compaction",
      "branch_summary",
      "retry",
      "steering_mode",
      "follow_up_mode",
      "hitl_mode",
      "terminal",
      "images",
      "shell_path",
      "shell_command_prefix",
      "npm_command",
      "session_dir",
      "enabled_models",
      "markdown",
      "packages",
      "extensions",
      "skills",
      "prompts",
      "themes",
      "enable_skill_commands",
      "devtools_enabled",
      "devtools_port",
    ];
    for (const key of expected) {
      expect(s).toHaveProperty(key);
    }
  });
});

describe("DEFAULT_SYSTEM_PROMPT", () => {
  it("is a non-empty string", () => {
    expect(typeof DEFAULT_SYSTEM_PROMPT).toBe("string");
    expect(DEFAULT_SYSTEM_PROMPT.length).toBeGreaterThan(20);
  });
});

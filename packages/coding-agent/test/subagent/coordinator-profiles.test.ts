/**
 * S14 T1 — WorkerProfile validation + seed profiles in defaults.
 */
import { describe, expect, it } from "vitest";
import { defaultSettings } from "../../src/defaults.js";
import { validateWorkerProfile } from "../../src/subagent/coordinator-profiles.js";

describe("S14 T1 — worker profiles + defaults", () => {
  it("seeds researcher / implementer / reviewer in defaultSettings().coordinator", () => {
    const s = defaultSettings();
    expect(s.coordinator).toBeDefined();
    expect(s.coordinator.worker_profiles.researcher).toBeDefined();
    expect(s.coordinator.worker_profiles.implementer).toBeDefined();
    expect(s.coordinator.worker_profiles.reviewer).toBeDefined();
    expect(s.coordinator.default_auto_background_after_ms).toBe(30_000);
    expect(s.coordinator.scratchpad_max_bytes).toBeGreaterThan(0);
    expect(s.coordinator.allow_nested_coordinators).toBe(false);
    // Researcher is read-only: must not include write_file / bash.
    const rAllow = s.coordinator.worker_profiles.researcher.tool_allowlist ?? [];
    expect(rAllow).not.toContain("write_file");
    expect(rAllow).not.toContain("bash");
    expect(rAllow).toContain("read_file");
  });

  it("validateWorkerProfile passes on well-formed profile", () => {
    const known = ["read_file", "grep_files", "ScratchpadRead", "ScratchpadWrite"];
    expect(() =>
      validateWorkerProfile(
        {
          name: "tester",
          tool_allowlist: ["read_file", "ScratchpadRead"],
        },
        known,
      ),
    ).not.toThrow();
  });

  it("validateWorkerProfile throws on unknown tool in allowlist", () => {
    const known = ["read_file"];
    expect(() =>
      validateWorkerProfile(
        { name: "broken", tool_allowlist: ["read_file", "nonexistent_tool"] },
        known,
      ),
    ).toThrow(/ECOORDINATOR_PROFILE_INVALID/);
  });

  it("validateWorkerProfile throws on empty name", () => {
    expect(() => validateWorkerProfile({ name: "" }, ["read_file"]))
      .toThrow(/ECOORDINATOR_PROFILE_INVALID/);
  });
});

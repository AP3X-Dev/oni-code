import { describe, expect, it } from "vitest";
import {
  SpawnValidationError,
  buildHandleMeta,
  buildSubagentSettings,
  computeDefaultAllowlist,
  newSpawnIds,
  validateCaps,
  validateExecutionMode,
  validatePermissionNarrowing,
  validateToolAllowlist,
} from "../../src/subagent/spawn.js";
import { defaultSettings } from "../../src/defaults.js";

/**
 * S12-minimal T4m — pure validation + construction helpers for the subagent
 * spawn pipeline. These are the atoms the full `spawnSubagent` pipeline
 * composes; unit-testing them here so the integration tests (T10m) focus on
 * end-to-end behavior.
 */

describe("subagent spawn validation (S12-minimal T4m)", () => {
  it("validatePermissionNarrowing: allow < auto < interactive < plan < deny", () => {
    // Parent interactive → child allow is widening.
    expect(() => validatePermissionNarrowing("interactive", "allow")).toThrowError(
      /EPERMISSION_ESCALATION/,
    );
    // Parent interactive → child plan is narrowing, OK.
    expect(() => validatePermissionNarrowing("interactive", "plan")).not.toThrow();
    // Parent interactive → same mode, OK.
    expect(() => validatePermissionNarrowing("interactive", "interactive")).not.toThrow();
    // Undefined request = inherit parent's mode, always OK.
    expect(() => validatePermissionNarrowing("deny", undefined)).not.toThrow();
    // Parent deny → child anything-else is widening.
    expect(() => validatePermissionNarrowing("deny", "plan")).toThrowError(
      /EPERMISSION_ESCALATION/,
    );
  });

  it("validateToolAllowlist: requested must be subset of parent", () => {
    const parentTools = ["read_file", "grep_files", "bash"];
    // Subset OK.
    expect(() =>
      validateToolAllowlist(parentTools, ["read_file", "grep_files"]),
    ).not.toThrow();
    // Equal set OK.
    expect(() => validateToolAllowlist(parentTools, parentTools)).not.toThrow();
    // Escalation: parent lacks write_file.
    expect(() =>
      validateToolAllowlist(parentTools, ["read_file", "write_file"]),
    ).toThrowError(/EAGENT_TOOLS_ESCALATION/);
    // No allowlist → no-op.
    expect(() => validateToolAllowlist(parentTools, undefined)).not.toThrow();
  });

  it("computeDefaultAllowlist: parent minus strip set", () => {
    const parent = ["read_file", "bash", "SpawnSubagent", "EnterPlanMode", "ExitPlanMode"];
    const strip = ["SpawnSubagent", "EnterPlanMode", "ExitPlanMode"];
    expect(computeDefaultAllowlist(parent, strip)).toEqual(["read_file", "bash"]);
    // Empty strip → unchanged.
    expect(computeDefaultAllowlist(parent, [])).toEqual(parent);
  });

  it("validateCaps: ESUBAGENT_CAP on concurrent children; ESUBAGENT_DEPTH on lineage", () => {
    // At cap → reject.
    expect(() =>
      validateCaps({
        currentDirectChildren: 5,
        maxConcurrentDirect: 5,
        currentLineageDepth: 0,
        maxLineageDepth: 3,
      }),
    ).toThrowError(/ESUBAGENT_CAP/);
    // Under cap → OK.
    expect(() =>
      validateCaps({
        currentDirectChildren: 4,
        maxConcurrentDirect: 5,
        currentLineageDepth: 0,
        maxLineageDepth: 3,
      }),
    ).not.toThrow();
    // Depth at cap — spawning adds +1 which blows past.
    expect(() =>
      validateCaps({
        currentDirectChildren: 0,
        maxConcurrentDirect: 5,
        currentLineageDepth: 3,
        maxLineageDepth: 3,
      }),
    ).toThrowError(/ESUBAGENT_DEPTH/);
  });

  it("validateExecutionMode: sync + async + worktree all supported in S12b", () => {
    expect(validateExecutionMode("sync")).toBe("sync");
    expect(validateExecutionMode("async")).toBe("async");
    expect(validateExecutionMode("worktree")).toBe("worktree");
    expect(validateExecutionMode(undefined)).toBe("sync");
    expect(() =>
      validateExecutionMode("bogus" as unknown as "sync"),
    ).toThrowError(/EINVALID_EXECUTION_MODE/);
  });

  it("SpawnValidationError carries a stable code", () => {
    try {
      validateExecutionMode("bogus" as unknown as "sync");
      expect.fail("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(SpawnValidationError);
      expect((e as SpawnValidationError).code).toBe("EINVALID_EXECUTION_MODE");
    }
  });

  it("buildSubagentSettings: narrows permission mode and preserves everything else", () => {
    const parent = defaultSettings();
    parent.permissions.mode = "interactive";
    const child = buildSubagentSettings(parent, {
      prompt: "go",
      permission_mode: "plan",
    });
    expect(child.permissions.mode).toBe("plan");
    // Other subtrees untouched (same object references or deep-equal).
    expect(child.subagent).toEqual(parent.subagent);
    expect(child.edit).toEqual(parent.edit);
  });

  it("buildSubagentSettings: inherits parent mode when no override", () => {
    const parent = defaultSettings();
    parent.permissions.mode = "auto";
    const child = buildSubagentSettings(parent, { prompt: "go" });
    expect(child.permissions.mode).toBe("auto");
  });

  it("buildHandleMeta: status defaults to 'running'; preserves metadata + task_id", () => {
    const meta = buildHandleMeta({
      subagent_id: "sa-1",
      subagent_thread_id: "thread-sa-1",
      parent_agent_id: "parent-a",
      parent_thread_id: "thread-parent",
      agent_role: "subagent",
      execution_mode: "sync",
      metadata: { foo: "bar" },
      task_id: "t-42",
    });
    expect(meta.subagent_id).toBe("sa-1");
    expect(meta.status).toBe("running");
    expect(meta.agent_role).toBe("subagent");
    expect(meta.metadata).toEqual({ foo: "bar" });
    expect(meta.task_id).toBe("t-42");
    expect(typeof meta.started_at).toBe("string");
  });

  it("newSpawnIds: provides fresh UUIDs when none supplied; honors injected", () => {
    const ids = newSpawnIds();
    expect(ids.subagent_id).toMatch(/[0-9a-f-]{36}/);
    expect(ids.subagent_thread_id).toMatch(/[0-9a-f-]{36}/);
    const custom = newSpawnIds({ subagent_id: "s", subagent_thread_id: "t" });
    expect(custom).toEqual({ subagent_id: "s", subagent_thread_id: "t" });
  });
});

import { describe, expect, it } from "vitest";
import { createPermissionManager } from "../../src/permissions/manager.js";
import type { Rule, Settings } from "../../src/types.js";
import { defaultSettings } from "../../src/defaults.js";

/**
 * S12a T3s — PermissionManager.fork(patch). Returns a new instance bound to
 * child settings; appends `rules_patch` at source "spawn" precedence;
 * optionally applies `mode_override`. Narrowing only — widening throws
 * `EPERMISSION_ESCALATION`.
 */

function settingsWithMode(mode: Settings["permissions"]["mode"]): Settings {
  const s = defaultSettings();
  s.permissions = { ...s.permissions, mode };
  return s;
}

function makeParent(opts?: { mode?: Settings["permissions"]["mode"]; rules?: Rule[] }) {
  const s = settingsWithMode(opts?.mode ?? "interactive");
  if (opts?.rules) s.permissions.rules = opts.rules;
  return createPermissionManager({
    getSettings: () => s,
    writeLocalRule: async () => {},
    removeLocalRule: async () => true,
    readLocalRules: () => [],
    emit: () => {},
  });
}

describe("PermissionManager.fork (S12a T3s)", () => {
  it("fork returns a new instance with rules_patch at source 'spawn'", () => {
    const parent = makeParent({ mode: "interactive" });
    const patch: Omit<Rule, "id" | "source">[] = [
      { tool: "write_file", effect: "deny", reason: "subagent-narrow" },
    ];
    const child = parent.fork({
      settings: settingsWithMode("interactive"),
      rules_patch: patch.map((r, i) => ({ ...r, id: `r${i}`, source: "spawn" as const })),
    });
    expect(child).not.toBe(parent);
    const spawnRules = child.listRules("spawn");
    expect(spawnRules).toHaveLength(1);
    expect(spawnRules[0]!.source).toBe("spawn");
    expect(spawnRules[0]!.effect).toBe("deny");
  });

  it("fork with narrowing mode_override is permitted", () => {
    const parent = makeParent({ mode: "interactive" });
    const child = parent.fork({
      settings: settingsWithMode("plan"),
      mode_override: "plan",
    });
    expect(child.getMode()).toBe("plan");
    expect(parent.getMode()).toBe("interactive");
  });

  it("fork with widening mode_override throws EPERMISSION_ESCALATION", () => {
    const parent = makeParent({ mode: "interactive" });
    expect(() =>
      parent.fork({
        settings: settingsWithMode("allow"),
        mode_override: "allow",
      }),
    ).toThrowError(/EPERMISSION_ESCALATION/);
  });

  it("fork does not share mutable state with parent", async () => {
    const parent = makeParent({ mode: "interactive" });
    const child = parent.fork({ settings: settingsWithMode("interactive") });
    await child.addRule(
      { tool: "edit_file", effect: "deny" } as Omit<Rule, "id" | "source">,
      "local",
    );
    expect(child.listRules("local")).toHaveLength(1);
    expect(parent.listRules("local")).toHaveLength(0);
  });

  it("fork with deny parent rejects any widen", () => {
    const parent = makeParent({ mode: "deny" });
    expect(() =>
      parent.fork({
        settings: settingsWithMode("interactive"),
        mode_override: "interactive",
      }),
    ).toThrowError(/EPERMISSION_ESCALATION/);
  });
});

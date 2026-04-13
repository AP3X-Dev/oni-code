/**
 * S05 — PermissionManager. Closure factory over rule buckets, mode, and
 * sensitive-pattern detection.
 *
 * Evaluation algorithm:
 *   1. Walk rules in source order (CLI → local → project → user → managed →
 *      builtin). First match wins.
 *   2. If no rule matched AND ctx.agent_role === "subagent" AND
 *      ctx.parent_agent_id is set: re-evaluate with a synthetic root context;
 *      if that yields `allow` but the tool is in `subagent_restricted_tools`,
 *      override to `deny`. Otherwise return that decision directly.
 *   3. If no match still: apply mode default (auto→allow, interactive→prompt,
 *      plan→by-class, deny→deny, allow→allow).
 *   4. Sensitive-pattern + bash-safety check runs AFTER rule matching; it
 *      bumps a non-deny decision to `prompt` UNLESS an explicit allow rule
 *      already matched (which is the intentional escape hatch).
 */

import { randomUUID } from "node:crypto";
import type {
  EvaluationContext,
  PermissionDecision,
  PermissionMode,
  Rule,
  RuleSource,
  Settings,
} from "../types.js";
import type { SafetyResult, CustomPattern, SafetyMode } from "../tools/bash-safety.js";
import type { SessionStore } from "../session-store.js";
import { matchesRule, globMatch, extractPathArg } from "./rules.js";
import { detectSensitive } from "./sensitive.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PermissionManagerOpts {
  getSettings: () => Settings;
  sessionStore?: SessionStore;
  writeLocalRule: (rule: Rule) => Promise<void>;
  removeLocalRule: (ruleId: string) => Promise<boolean>;
  readLocalRules?: () => Rule[];
  emit?: (event: string, payload: Record<string, unknown>) => void;
  /**
   * Tool-executor uses this to await a user decision on a prompt. Manager
   * stores the reference but does NOT call it itself — evaluate returns
   * `prompt`; the executor generates the prompt_id, emits the event, and
   * awaits via runtime.awaitPrompt. Kept in deps so tests can swap.
   */
  registerPendingPrompt?: (
    promptId: string,
    ctx: EvaluationContext,
    timeoutMs: number,
  ) => Promise<PermissionDecision>;
  /**
   * Optional bash-safety callback. Called for the `bash` tool only. Result
   * is fed into `detectSensitive`. Kept as a callback so the manager doesn't
   * take a hard dependency on the safety parser module.
   */
  bashSafety?: (cmd: string, mode: SafetyMode, custom: CustomPattern[]) => SafetyResult;
  /**
   * Pre-loaded built-in rules. Used by consumers to seed a fixed deny-list
   * or test harnesses that want to exercise source precedence. Optional.
   */
  seedBuiltinRules?: Rule[];
}

export interface PermissionManager {
  evaluate(tool: string, args: unknown, ctx: EvaluationContext): Promise<PermissionDecision>;
  addRule(
    rule: Omit<Rule, "id" | "source"> & { id?: string },
    scope: "local",
  ): Promise<{ rule_id: string }>;
  deleteRule(ruleId: string, scope: "local"): Promise<{ deleted: boolean }>;
  listRules(scope?: RuleSource): Rule[];
  setMode(mode: PermissionMode): { previous_mode: PermissionMode; mode: PermissionMode };
  getMode(): PermissionMode;
  snapshot(): { mode: PermissionMode; rules: Rule[] };
  /**
   * S12a — produce a new PermissionManager scoped for a subagent. The returned
   * manager shares no mutable state with `this`:
   *   - `patch.settings` becomes the child's getSettings source.
   *   - `patch.rules_patch` (if any) is installed in a fresh `spawn` bucket.
   *   - Parent's snapshot of `cli` / `spawn` / `managed` / `builtin` rules is
   *     deep-copied so the child inherits ambient authority rules; its
   *     mutations do not bleed back.
   *   - `patch.mode_override` becomes the child's starting mode and must be
   *     equal-or-stricter than the parent's current mode under the strictness
   *     order `allow < auto < interactive < plan < deny`. Widening throws
   *     `Error("EPERMISSION_ESCALATION: ...")`.
   */
  fork(patch: {
    settings: Settings;
    mode_override?: PermissionMode;
    rules_patch?: Rule[];
  }): PermissionManager;
}

/** Strictness rank; larger = stricter. Used by `fork` for narrowing check. */
const MODE_RANK: Record<PermissionMode, number> = {
  allow: 0,
  auto: 1,
  interactive: 2,
  plan: 3,
  deny: 4,
};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SOURCE_ORDER: RuleSource[] = [
  "cli",
  "spawn",
  "local",
  "project",
  "user",
  "managed",
  "builtin",
];

// Plan-mode tool classification.
const PLAN_READ_TOOLS = new Set([
  "read_file",
  "grep_files",
  "find_files",
  "list_dir",
]);
const PLAN_WRITE_TOOLS = new Set(["bash", "edit_file", "write_file"]);

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createPermissionManager(opts: PermissionManagerOpts): PermissionManager {
  // Per-source buckets. Mutable only for `local`; others are frozen at construction.
  const buckets: Record<RuleSource, Rule[]> = {
    cli: [],
    spawn: [],
    local: [],
    project: [],
    user: [],
    managed: [],
    builtin: [],
  };

  // Seed from settings.permissions.rules (project scope) — snapshot at
  // construction; hot-reload not implemented in S05 (risk is bounded).
  const initialSettings = opts.getSettings();
  if (Array.isArray(initialSettings.permissions?.rules)) {
    for (const r of initialSettings.permissions.rules) {
      buckets.project.push({ ...r, source: "project", id: r.id ?? randomUUID() });
    }
  }
  if (opts.readLocalRules) {
    for (const r of opts.readLocalRules()) {
      buckets.local.push({ ...r, source: "local", id: r.id ?? randomUUID() });
    }
  }
  if (opts.seedBuiltinRules) {
    for (const r of opts.seedBuiltinRules) {
      buckets[r.source].push({ ...r });
    }
  }

  // Mode is mutable via setMode; initialized from settings.
  let mode: PermissionMode = initialSettings.permissions?.mode ?? "interactive";

  function settings(): Settings {
    return opts.getSettings();
  }

  function firstMatchingRule(ctx: EvaluationContext): Rule | undefined {
    for (const src of SOURCE_ORDER) {
      for (const r of buckets[src]) {
        if (matchesRule(r, ctx)) return r;
      }
    }
    return undefined;
  }

  function modeDefault(m: PermissionMode, tool: string): "allow" | "deny" | "prompt" {
    switch (m) {
      case "auto":
        return "allow";
      case "interactive":
        return "prompt";
      case "deny":
        return "deny";
      case "allow":
        return "allow";
      case "plan":
        if (PLAN_READ_TOOLS.has(tool)) return "allow";
        if (PLAN_WRITE_TOOLS.has(tool)) return "deny";
        return "prompt";
    }
  }

  function computeBashSafety(tool: string, args: unknown): SafetyResult | undefined {
    if (tool !== "bash" || !opts.bashSafety) return undefined;
    const cmd =
      typeof args === "object" && args !== null
        ? String((args as Record<string, unknown>).command ?? "")
        : "";
    if (!cmd) return undefined;
    const s = settings();
    const safetyMode: SafetyMode = s.bash?.safety_mode ?? "warn";
    const custom: CustomPattern[] = s.bash?.safety_custom_patterns ?? [];
    try {
      return opts.bashSafety(cmd, safetyMode, custom);
    } catch {
      return undefined;
    }
  }

  async function evaluateRaw(
    ctx: EvaluationContext,
    // Flag so inheritance re-entry knows it shouldn't re-apply inheritance / sensitive.
    opts2: { skipInheritance?: boolean } = {},
  ): Promise<PermissionDecision> {
    const m = mode;

    // S10 — plan-mode control tools are read-side by classification and never
    // blocked. They carry their own idempotency / EPLAN_NOT_ACTIVE semantics
    // and must not be gated by the S05 mode default (interactive → prompt).
    if (ctx.tool === "EnterPlanMode" || ctx.tool === "ExitPlanMode") {
      return {
        effect: "allow",
        reason: "plan_mode_control_tool",
        source: "mode_default",
      };
    }
    // S11 — task-tracking tools are read-side by classification. Task
    // management is a planning surface; users expect to manipulate tasks
    // even in plan mode. Same trade-off as the plan-mode control tools
    // above — a generic `read_side: true` ToolSpec flag is a backlog item.
    if (
      ctx.tool === "TaskCreate" ||
      ctx.tool === "TaskUpdate" ||
      ctx.tool === "TaskList" ||
      ctx.tool === "TaskGet" ||
      ctx.tool === "TaskStop"
    ) {
      return {
        effect: "allow",
        reason: "task_control_tool",
        source: "mode_default",
      };
    }
    const matched = firstMatchingRule(ctx);

    // Pre-compute sensitive hits once; used by rule and mode-default paths.
    const s = settings();
    const extend = s.permissions?.sensitive_paths_extend ?? [];
    const bashSafety = computeBashSafety(ctx.tool, ctx.args);
    const sensitive = detectSensitive(ctx.tool, ctx.args, extend, bashSafety);

    if (matched) {
      // Subagent restriction dominates: an allow (even explicit) for a
      // restricted tool is downgraded to deny when the context is a subagent.
      if (
        !opts2.skipInheritance &&
        matched.effect === "allow" &&
        ctx.agent_role === "subagent"
      ) {
        const restricted = new Set(s.permissions?.subagent_restricted_tools ?? []);
        if (restricted.has(ctx.tool)) {
          return {
            effect: "deny",
            reason: `subagent_restricted: ${ctx.tool}`,
            source: "mode_default",
            ...(sensitive.length > 0 ? { sensitive_hits: sensitive } : {}),
          };
        }
      }
      const base: PermissionDecision = {
        effect: matched.effect,
        reason:
          matched.reason ??
          `rule_match: ${matched.source}:${matched.id}`,
        matched_rule: matched.id,
        source: matched.source,
        ...(sensitive.length > 0 ? { sensitive_hits: sensitive } : {}),
      };
      // Sensitive is additive: if matched rule is `allow` and there are
      // sensitive hits, the explicit allow still wins (intentional escape).
      // For `deny`/`prompt` the effect is already at-least-prompt.
      return base;
    }

    // Subagent inheritance walk. Only done when NOT already inside an
    // inheritance re-entry, and when ctx carries a parent.
    if (
      !opts2.skipInheritance &&
      ctx.agent_role === "subagent" &&
      ctx.parent_agent_id !== null &&
      ctx.parent_agent_id !== undefined
    ) {
      const restricted = new Set(s.permissions?.subagent_restricted_tools ?? []);
      const synthetic: EvaluationContext = { ...ctx, agent_role: "root" };
      const inherited = await evaluateRaw(synthetic, { skipInheritance: true });
      if (inherited.effect === "allow" && restricted.has(ctx.tool)) {
        return {
          effect: "deny",
          reason: `subagent_restricted: ${ctx.tool}`,
          source: "mode_default",
          ...(sensitive.length > 0 ? { sensitive_hits: sensitive } : {}),
        };
      }
      // If inheritance produced a terminal decision (allow/deny/prompt),
      // honor it — sensitive bump may still apply below.
      if (inherited.effect === "allow" && sensitive.length > 0) {
        return {
          effect: "prompt",
          reason: inherited.reason + " (sensitive_bump)",
          source: "sensitive",
          sensitive_hits: sensitive,
        };
      }
      return inherited;
    }

    // No rule matched → mode default.
    let defaultEffect = modeDefault(m, ctx.tool);
    let reason = `mode_default: ${m}`;
    let source: PermissionDecision["source"] = "mode_default";
    // S10 — plan-mode writable-path exemption. When mode is plan AND the tool
    // is `edit_file` or `write_file` (NOT bash — path-agnostic deny stands),
    // check `settings.plan_mode.writable_paths` globs against the target path
    // argument. A match flips deny→allow; otherwise the denial reason gains
    // guidance text nudging the model to exit plan mode.
    let planWritableAllow = false;
    if (m === "plan" && (ctx.tool === "edit_file" || ctx.tool === "write_file")) {
      const planMode = s.plan_mode;
      const path = extractPathArg(ctx.args);
      const writablePaths = planMode?.writable_paths ?? [];
      if (
        path !== undefined &&
        writablePaths.some((pat) => globMatch(pat, path))
      ) {
        defaultEffect = "allow";
        reason = `plan_mode_writable: ${path}`;
        source = "mode_default";
        planWritableAllow = true;
      } else if (defaultEffect === "deny" && planMode?.require_explicit_exit !== false) {
        reason =
          "Write denied: currently in plan mode. Call ExitPlanMode with approved: true to unlock writes.";
      }
    }
    let effect: "allow" | "deny" | "prompt" = defaultEffect;
    // Sensitive-bump is suppressed for the plan-mode writable-path allow — the
    // exempt path list is an explicit opt-in, equivalent to an explicit allow
    // rule (which S05 already treats as an escape hatch over sensitive hits).
    if (sensitive.length > 0 && effect !== "deny" && !planWritableAllow) {
      effect = "prompt";
      reason = `sensitive_hit: ${sensitive[0]}`;
      source = "sensitive";
    }
    return {
      effect,
      reason,
      source,
      ...(sensitive.length > 0 ? { sensitive_hits: sensitive } : {}),
    };
  }

  return {
    async evaluate(
      tool: string,
      args: unknown,
      ctx: EvaluationContext,
    ): Promise<PermissionDecision> {
      // Ensure the context's tool/args match the pair we were passed (tool
      // executor passes both explicitly — we accept both for clarity).
      const effectiveCtx: EvaluationContext = { ...ctx, tool, args };
      return evaluateRaw(effectiveCtx);
    },
    async addRule(rule, scope) {
      if (scope !== "local") throw new Error(`addRule: only "local" scope supported in S05`);
      const id = rule.id ?? randomUUID();
      const newRule: Rule = { ...rule, id, source: "local" };
      buckets.local.push(newRule);
      await opts.writeLocalRule(newRule);
      return { rule_id: id };
    },
    async deleteRule(ruleId, scope) {
      if (scope !== "local") throw new Error(`deleteRule: only "local" scope supported in S05`);
      const before = buckets.local.length;
      buckets.local = buckets.local.filter((r) => r.id !== ruleId);
      const removed = buckets.local.length !== before;
      // Always attempt storage delete; the storage layer reports its own result.
      const storageDeleted = await opts.removeLocalRule(ruleId);
      return { deleted: removed || storageDeleted };
    },
    listRules(scope?: RuleSource): Rule[] {
      if (scope) return [...buckets[scope]];
      const out: Rule[] = [];
      for (const s of SOURCE_ORDER) out.push(...buckets[s]);
      return out;
    },
    setMode(next: PermissionMode): { previous_mode: PermissionMode; mode: PermissionMode } {
      const prev = mode;
      mode = next;
      return { previous_mode: prev, mode: next };
    },
    getMode(): PermissionMode {
      return mode;
    },
    snapshot(): { mode: PermissionMode; rules: Rule[] } {
      const rules: Rule[] = [];
      for (const s of SOURCE_ORDER) rules.push(...buckets[s]);
      return { mode, rules };
    },
    fork(patch: {
      settings: Settings;
      mode_override?: PermissionMode;
      rules_patch?: Rule[];
    }): PermissionManager {
      const parentMode = mode;
      const targetMode: PermissionMode =
        patch.mode_override ?? patch.settings.permissions?.mode ?? parentMode;
      // Narrowing-only check. allow < auto < interactive < plan < deny.
      if (MODE_RANK[targetMode] < MODE_RANK[parentMode]) {
        throw new Error(
          `EPERMISSION_ESCALATION: subagent mode "${targetMode}" widens parent "${parentMode}"`,
        );
      }
      // Freeze ambient bucket snapshots so child can't mutate parent state.
      const inheritedBuiltin: Rule[] = buckets.builtin.map((r) => ({ ...r }));
      const inheritedManaged: Rule[] = buckets.managed.map((r) => ({ ...r }));
      const inheritedCli: Rule[] = buckets.cli.map((r) => ({ ...r }));
      const inheritedSpawn: Rule[] = buckets.spawn.map((r) => ({ ...r }));
      const inheritedProject: Rule[] = buckets.project.map((r) => ({ ...r }));
      const inheritedUser: Rule[] = buckets.user.map((r) => ({ ...r }));

      // Child settings snapshot — child uses own getSettings, so we only
      // need a starter. We do NOT want the child's settings.permissions.rules
      // to re-seed project bucket (it would double with inheritedProject).
      // Build a local child settings shim that strips permissions.rules.
      const childSettingsShim: Settings = {
        ...patch.settings,
        permissions: {
          ...(patch.settings.permissions ?? {}),
          mode: targetMode,
          rules: [],
        },
      };

      const childRulesPatch = (patch.rules_patch ?? []).map((r) => ({
        ...r,
        source: "spawn" as const,
        id: r.id ?? randomUUID(),
      }));

      const child = createPermissionManager({
        getSettings: () => childSettingsShim,
        writeLocalRule: opts.writeLocalRule,
        removeLocalRule: opts.removeLocalRule,
        readLocalRules: () => [],
        ...(opts.emit ? { emit: opts.emit } : {}),
        ...(opts.registerPendingPrompt
          ? { registerPendingPrompt: opts.registerPendingPrompt }
          : {}),
        ...(opts.bashSafety ? { bashSafety: opts.bashSafety } : {}),
        // Seed the union of inherited ambient authority + the spawn patch.
        seedBuiltinRules: [
          ...inheritedCli,
          ...inheritedSpawn,
          ...childRulesPatch,
          ...inheritedProject,
          ...inheritedUser,
          ...inheritedManaged,
          ...inheritedBuiltin,
        ],
      });
      child.setMode(targetMode);
      return child;
    },
  };
}

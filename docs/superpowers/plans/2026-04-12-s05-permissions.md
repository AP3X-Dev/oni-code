# S05 Implementation Plan

_PRP: `clean-room/parity/s05-prp.md`. Spec: `docs/superpowers/specs/2026-04-12-s05-permissions.md`. Slice branch: `feat/parity-v0.2-s05-permissions`._

## Task Ordering

### T1 — Types + settings

**Files:** `src/types.ts`, `src/defaults.ts`
**Work:**
- Add `Rule`, `RuleSource`, `EvaluationContext`, `PermissionDecision`, `PermissionMode` types.
- Extend `Settings.permissions = {mode, rules, prompt_timeout_ms, audit, subagent_restricted_tools, sensitive_paths_extend}`.
- Add `"permission_decision"` to SessionStore entry-kind union.
**Acceptance:** typecheck green; existing tests pass.

### T2 — Rules matcher unit tests (TDD)

**Files:** `test/permissions/rules.test.ts` (new, ~10 cases)
**Work:** tests for `globMatch` (simple globs including **, *, ?) and `matchesRule` (tool/path/args_match/roles combos; empty-matcher semantics).

### T3 — Rules matcher implementation

**Files:** `src/permissions/rules.ts` (new)
**Work:** Inline `globMatch`. Implement `matchesRule`. Path extraction: scan args keys `path`, `file_path`, `file`, `target`, first string wins.
**Acceptance:** T2 passes.

### T4 — Sensitive detector unit tests (TDD)

**Files:** `test/permissions/sensitive.test.ts` (new, ~10 cases)
**Work:** tests for `detectSensitive` against built-in patterns; positive + negative cases; bash-safety integration (scripted SafetyResult).

### T5 — Sensitive detector implementation

**Files:** `src/permissions/sensitive.ts` (new)
**Work:** Export `BUILTIN_SENSITIVE_PATTERNS` (9 globs per spec). Implement `detectSensitive(tool, args, extras, bashSafety) → string[]`.
**Acceptance:** T4 passes.

### T6 — Storage unit tests (TDD)

**Files:** `test/permissions/storage.test.ts` (new, ~5 cases)
**Work:** tests for `createPermissionStorage`: `load` on empty path; `append` + `load` roundtrip; atomic rewrite; `remove` by id.

### T7 — Storage implementation

**Files:** `src/permissions/storage.ts` (new)
**Work:** `.oni/permissions.json` reader/writer. `fs.promises`. Schema `{version:1, rules:Rule[]}`. Atomic write via temp + rename.
**Acceptance:** T6 passes.

### T8 — Manager unit tests (TDD)

**Files:** `test/permissions/manager.test.ts` (new, ~10 cases)
**Work:** tests for `createPermissionManager`: setMode/getMode; addRule/deleteRule/listRules; `evaluate` with first-match-wins precedence; `evaluate` subagent-inheritance walk; mode-default fallback; sensitive bump.

### T9 — Manager implementation

**Files:** `src/permissions/manager.ts` (new)
**Work:**
- Closure factory `createPermissionManager(opts)`.
- Internal rulesBySource map.
- `evaluate(tool, args, ctx)`:
  - Walk sources (cli → local → project → user → managed → builtin) — first matching rule wins.
  - If subagent: recurse with synthetic `root` ctx, filter by `subagent_restricted_tools`.
  - No match → mode default (auto→allow; interactive→prompt; plan→by-class; deny→deny; allow→allow).
  - Bash tool: if `opts.bashSafety`, compute hits; sensitive bump to prompt (unless matched allow rule already).
  - Non-bash: `detectSensitive` check on path args; sensitive bump to prompt (unless matched allow rule).
- `addRule`: append to local bucket, persist via `opts.writeLocalRule`, return `{rule_id}` (uuid if absent).
- `deleteRule`: remove from bucket, persist.
- `listRules(scope?)`: flat list or per-scope.
- `setMode`: mutate state, no persistence (mode is settings-driven; CLI flag overrides for the process lifetime).
**Acceptance:** T8 passes.

### T10 — Runtime prompt registry (TDD)

**Files:** `test/integration/slice-05-permissions.test.ts` (new — 3 cases for prompt flow), then `src/runtime.ts`
**Work:** Integration tests first: prompt emit → RPC decide → resume; timeout → deny; abort during prompt → deny for the aborting agent only (N=2 — subagent's unrelated prompts unaffected).

Implement in runtime:
- `_prompts: Map<string, PendingPrompt>`.
- `awaitPrompt(promptId, ctx, timeoutMs): Promise<PermissionDecision>`.
- `resolvePrompt(promptId, effect, reason): boolean`.
- `abort()`: reject pending prompts for `this.agentId` with `deny`.
- `destroy()`: reject all pending prompts.
**Acceptance:** 3 prompt-flow integration cases pass.

### T11 — Tool-executor permission gate (TDD)

**Files:** extend integration test (4 cases), then `src/nodes/tool-executor.ts`
**Work:** tests: auto-mode allow, auto-mode deny via rule, interactive-mode prompt allow, interactive-mode prompt deny.

Implement:
- Build EvaluationContext from state + deps.cwd.
- Call `deps.permissionManager.evaluate`.
- On `allow`: existing dispatch path; emit `permission_granted` if audit=all; audit-entry if audit=all.
- On `deny`: emit `permission_denied`; audit-entry (always for deny); return `ToolResult{class:"policy_blocked", ...}`. Do NOT enter existing ledger/rollback path (S02).
- On `prompt`: generate promptId; emit `permission_prompt`; await `runtime.awaitPrompt`; on resolved deny → permission_denied + policy_blocked; on resolved always_allow → persist sticky rule via manager.addRule; on allow → proceed to handler.
**Acceptance:** 4 cases pass.

### T12 — Mode variations (TDD)

**Files:** extend integration test (4 cases)
**Work:** tests: `deny` mode rejects non-whitelisted; `allow` mode permits except deny rule; `plan` mode denies writes + allows reads; mode transitions via `set_permission_mode` affect subsequent calls.

Implement: mode logic in manager's `evaluate` fallback. Plan-mode class mapping: write-side tools (bash, edit_file, write_file) → deny; read-side (read_file, grep_files, find_files, list_dir) → allow; unknown → prompt.
**Acceptance:** 4 cases pass.

### T13 — Persistence + sticky rules (TDD)

**Files:** extend integration test (2 cases)
**Work:** tests: `permission_decide:always_allow` persists rule to .oni/permissions.json; subsequent identical call short-circuits to allow without prompt.

Implement: storage wiring from T7 + T9. Manager seed from `opts.readLocalRules`. Write on every addRule.
**Acceptance:** 2 cases pass.

### T14 — Sensitive + bash integration (TDD)

**Files:** extend integration test (2 cases)
**Work:** tests: reading a `.ssh/id_rsa` path in auto mode → prompt with sensitive_hits; `bash({cmd:"rm -rf /"})` → prompt with sensitive_hits including safety parser detector.

Implement: sensitive integration already in T9; verify tool-executor passes safety parser reference. Bash safety in eval: manager's `evaluate` calls `opts.bashSafety(cmd, settings.bash.safety_mode, settings.bash.safety_custom_patterns)` for `bash` tool and merges hits.
**Acceptance:** 2 cases pass.

### T15 — Role scope + inheritance (TDD)

**Files:** extend integration test (2 cases)
**Work:** tests: rule with `roles:["subagent"]` fires for subagent context only; subagent inherits parent's rules minus `subagent_restricted_tools` — scripted by synthesizing a subagent context (no real subagent yet).

Implement: roles filter already in T3; inheritance walk in T9.
**Acceptance:** 2 cases pass.

### T16 — RPC commands (TDD)

**Files:** extend integration test (2 cases), then `src/modes/rpc.ts`
**Work:** tests: end-to-end via JSONL RPC — `set_permission_mode` → `set_permission_rule` → `list_permission_rules` → a tool call exercises the rule → `delete_permission_rule`.

Implement: 5 new command handlers delegating to manager / runtime.
**Acceptance:** 2 cases pass.

### T17 — Audit modes (TDD)

**Files:** extend integration test (2 cases)
**Work:** tests: `audit:"deny_only"` writes entries for deny only; `audit:"all"` writes for allow+deny; `audit:"off"` writes none.

Implement: gating around the audit append in tool-executor per T11.
**Acceptance:** 2 cases pass.

### T18 — main.ts wiring

**Files:** `src/main.ts`
**Work:**
- Construct `PermissionStorage(path.join(configRoot, "permissions.json"))` or similar.
- Construct `PermissionManager({getSettings: () => settings, sessionStore, writeLocalRule: storage.append, readLocalRules: () => loadedRules, emit: streamWriter, registerPendingPrompt: runtime.awaitPrompt.bind(runtime), bashSafety: parseBashSafety})`.
- Pass manager into tool-executor deps; runtime into manager for prompt registry.
- Applies to both print + RPC modes.
**Acceptance:** typecheck green; existing main smoke works.

### T19 — Full verification + smoke

**Work:**
```
npm run typecheck
npm run lint
npm test
npm run build
node dist/cli.js -p "respond PONG" --model openai/gpt-4o-mini
```
All green. ~695+1 tests (658+1 before + ~37 new: 10 rules + 10 sensitive + 5 storage + 10 manager + ~17 integration).
**Acceptance:** all green.

## Execution notes

- Order strict. Typecheck between tasks.
- TDD on T2, T4, T6, T8, T10, T11, T12, T13, T14, T15, T16, T17.
- No scope creep. Log to `clean-room/parity/NOTES.md` with `[S05-adjacent]`.
- NO push / PR / master / force-add of summary.
- PRP OQs resolved with defaults; document any overrides.

## Post-implementation

1. All tests green.
2. Write `clean-room/parity/s05-summary.md` on disk (NOT tracked).
3. `git checkout feat/coding-agent-parity-v0.2 && git merge --no-ff feat/parity-v0.2-s05-permissions`.
4. Delete slice branch.

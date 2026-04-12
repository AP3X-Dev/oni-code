# `@oni.bot/coding-agent` Optimizer — Progress Log

## Status

- **Branch:** `opt/oni-coding-agent-hardening`
- **Base commit:** `4d82962 chore: implementation complete`
- **Total backlog items:** 13 (5 correctness + 3 wiring + 1 perf + 1 API-surface triage + 2 cleanup/docs + 1 split follow-up #1a)
- **Completed:** 1 (Item #1 — skills wired into live turn via SDK + AgentRuntime)
- **Discovered during optimization:** 1 (#1a — `buildSystemPrompt` accepts `settings` but never reads it; settings-to-prompt wiring blocked until the builder actually consumes settings fields)
- **Next item:** **#1a — Make `buildSystemPrompt` consume `Settings` fields (e.g., settings.systemPrompt.append / settings.appendSystemPromptPath), then assert propagation via a live-path test**
- **Baseline:** 487/487 tests passing (+2 from new integration tests) · `tsc --noEmit` clean · 13 ESLint warnings · 0 errors

## Backlog Items (quick reference; full spec in optimizer prompt)

| # | Block | Title | Priority | Status |
|---|-------|-------|----------|--------|
| 1 | 0 Correctness | Per-session runtime context → graph state every turn (**skills**) | **Critical** | DONE (session 1) |
| 1a | 0 Correctness | `buildSystemPrompt` consumes `Settings` fields (settings-path wiring) | High | Pending |
| 2 | 0 Correctness | Session entry tree populated with correct parent chain | **Critical** | Pending |
| 3 | 0 Correctness | RPC `set_model`/`set_thinking_level`/`set_auto_retry` affect execution | **Critical** | Pending |
| 4 | 0 Correctness | AbortSignal threaded; `withRetry()` wired; `abort_bash` wired | **Critical** | Partially blocked by #3 |
| 5 | 0 Correctness | CLI provider/auth flow works without test-deps injection | **Critical** | Pending |
| 6 | 1 Wiring | Wire `watchThemes()` into TUI App | Medium | Pending |
| 7 | 1 Wiring | Wire `maybeCheckVersion()` into `cli.ts` | Medium | Pending |
| 8 | 1 Wiring | Wire `makeTimer()` / `ONI_TIMING` | Medium | Pending |
| 9 | 2 Perf | Cache system-prompt inputs with watcher invalidation | Medium | Best after #1 |
| 10 | 3 API triage | Remove/hide unfinished public surfaces | Medium | After #1–#5 |
| 11 | 4 Cleanup | Resolve 5 ESLint unused-var warnings | Low | Pending |
| 12 | 4 Docs | ADRs for 5 `[!]` intentional divergences | Low | Pending |

## Completed Items

| # | Item | Date | Session | Commit | Notes |
|---|------|------|---------|--------|-------|
| 1 | Wire skills into live turn via SDK + AgentRuntime + main.ts | 2026-04-12 | 1 | _pending_ | Scoped to skills-path only; settings-path split out as #1a |

## Discovered Items (appended during Mode B)

| # | Item | Discovered While | Priority | Added As |
|---|------|------------------|----------|----------|
| 1a | `buildSystemPrompt` accepts `settings: Settings` but never reads any field. Settings-to-prompt wiring requires making the builder consume settings (e.g., settings.systemPrompt.append) before we can assert the live path. | Session 1, while writing the settings-propagation integration test — the test was tautological because the consumer is empty. | High | Backlog Block 0 as #1a (blocks completing original Item #1 acceptance criterion). |

## Session History

### Session 1 — 2026-04-12
- **Commit:** _pending (this session)_ opt(1): wire skills into live-turn graph state
- **Backlog item:** #1 — Per-session runtime context → graph state every turn — **COMPLETED (skills-only scope)**
- **Mode B discoveries:** 1 — `buildSystemPrompt` receives `settings` but never reads any field; settings-to-prompt wiring is blocked until the builder consumes settings. Added as #1a to Backlog (Block 0).
- **Discovery fixes:** 0 inline (the discovered gap is too big for an inline fix; it becomes the next session's Mode A item).
- **New backlog items:** 1 added (#1a).
- **Test results:** 487/487 pass (+2 new integration tests) · typecheck clean · build clean · lint 13 warnings (baseline unchanged)
- **Observations:**
  - Added `packages/coding-agent/test/integration/` directory with `session-context.test.ts` containing 2 asserts: skills loaded from `.oni/skills/` on disk reach the driver's system prompt; skills supplied directly via `createAgentSession({ skills: [...] })` reach the driver's system prompt.
  - Modified `src/runtime.ts` `AgentRuntime` to accept optional `settings` + `skills` deps and inject them into the per-turn graph input alongside `messages`.
  - Modified `src/sdk.ts` `createAgentSession` to stop discarding `settings`, to auto-load skills via `loadSkills(defaultSkillDirs(cwd))` when caller omits the option (pass `[]` to opt out), and to thread both into `promptStream()`.
  - Modified `src/main.ts` `runPrintTurn` and `runRpcTurn` to load settings + skills via a shared `loadSessionContext(cwd, io)` helper and pass them to `AgentRuntime` deps.
  - Skill warnings surface via `io.stderr.write` in CLI; silently swallowed in SDK (callers own their logging).
  - Initially wrote a second integration test asserting settings propagation via `settings.systemPrompt.append`. That field doesn't exist on the `Settings` type, and `buildSystemPrompt` doesn't consume any Settings field regardless — replaced with a skills-object direct-supply test and deferred the real settings-path assertion to #1a.
- **Next session starts at:** Item #1a — make `buildSystemPrompt` consume `Settings` fields (pick real field(s) like `systemPrompt.append` or `appendSystemPromptPath`; add them to the Settings type in `defaults.ts`; consume in `buildSystemPrompt`; add a live-path integration test that asserts a caller-provided setting appears in the captured driver request).

---

### Session Entry Template (copy/paste at start of each session)

```
### Session N — YYYY-MM-DD
- **Commit:** `<short sha>` opt(N): <message>
- **Backlog item:** #X — <title> — COMPLETED | IN PROGRESS | SKIPPED (<reason>)
- **Mode B discoveries:** <count> (<brief descriptions>)
- **Discovery fixes:** <count> fixed inline
- **New backlog items:** <count> added (#Y, #Z)
- **Test results:** N/N pass · typecheck clean · lint M warnings
- **Observations:** <anything notable for future sessions>
- **Next session starts at:** Item #X+1 | Continue #X | Mode B only
```

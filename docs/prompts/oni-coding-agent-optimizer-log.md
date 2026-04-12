# `@oni.bot/coding-agent` Optimizer — Progress Log

## Status

- **Branch:** `opt/oni-coding-agent-hardening`
- **Base commit:** `4d82962 chore: implementation complete`
- **Total backlog items:** 12 (5 correctness + 3 wiring + 1 perf + 1 API-surface triage + 2 cleanup/docs)
- **Completed:** 0
- **Discovered during optimization:** 0
- **Next item:** **#1 — Per-session runtime context (settings/skills/extensions/auth/model/thinking) injected into graph state on every turn**
- **Baseline:** 485/485 tests passing · `tsc --noEmit` clean · 13 ESLint warnings · 0 errors

## Backlog Items (quick reference; full spec in optimizer prompt)

| # | Block | Title | Priority | Status |
|---|-------|-------|----------|--------|
| 1 | 0 Correctness | Per-session runtime context → graph state every turn | **Critical** | Pending |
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
| — | — | — | — | — | — |

## Discovered Items (appended during Mode B)

| # | Item | Discovered While | Priority | Added As |
|---|------|------------------|----------|----------|
| — | — | — | — | — |

## Session History

<!-- Each session appends one entry below. Template at the bottom. -->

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

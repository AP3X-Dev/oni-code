# AG3NT + Codex Local Dogfood Protocol

This directory holds the protocol, scenario list, and per-session report
template for live dogfood runs of the local agent stack — `oni serve` plus
the bundled AG3NT browser frontend plus a real ChatGPT/Codex subscription
through `codex exec`.

Automated harnesses (Vitest + Playwright + the R1 crucible) prove the UI
contracts and the static gates. Dogfood runs prove the things automation
cannot: how the live model picks routes, how long real builds take, how the
local Codex login behaves under abort, whether the merge-policy events read
right under real load. **A scenario is not "passed" until a real human has
driven it end to end.**

## When to run

- Before promoting the branch from R1 to R2.
- After any change to `oni serve`, the `CodexExecDriver`, AG3NT route
  selection, or the phase-worker orchestrator.
- After every npm/Codex CLI upgrade.
- At least once per week while the productionization branch is open.

## Pre-flight

1. `git status` is clean (or all in-progress edits are committed elsewhere).
2. `npm ci` completed since the last lockfile change.
3. `npm run crucible:r1` passes (R1 gates green; this is the floor).
4. `codex login status` reports an authenticated ChatGPT subscription.
5. Two terminals available:
   - **Server**: `node packages/coding-agent/dist/cli.js serve --host 127.0.0.1 --port 8787 --provider codex --model codex/default`
   - **Static**: `cd "AG3NT UI" && python -m http.server 8788 --bind 127.0.0.1`
6. Browser open to `http://127.0.0.1:8788/AG3NT%20UI.html`. Settings paste the
   `oni serve` connection output (URL + generated `x-api-key`).

## Scenarios

Run all six. Each scenario row lists the prompt, the route the agent should
choose, observable signals to watch for, and the oracle the operator uses
to mark pass/fail.

| ID | Title | Prompt to send | Expected route | Observable signals | Oracle (pass criteria) |
|---|---|---|---|---|---|
| L01 | Open existing calculator | "open the calculator" | `open_project` | Project list fetched; preview shows the calculator fixture; Code tab lists project files. | Preview iframe loads `calculator-fixture/index.html` without console errors; Settings still reachable; route badge reads `open_project`. |
| L02 | Polish existing app UI | (open L01 first) "polish the spacing and use a dark accent" | `update_project` | Streaming events fire; file diff appears under Code tab; preview updates without losing project id. | Generated CSS or HTML changes are present and visible in the preview after refresh; agent did not start a new project; merge policy did not block. |
| L03 | Build simple new app directly | "build a one-page Pomodoro timer with start/stop and a 25-minute default" | `create_direct` | Single Oni session; preview moves through `streaming` → `ready`; new project id appears in `AG3NT UI/projects/`. | Resulting `index.html` opens, the timer runs in the iframe, and the agent did not gate on a planning stage. |
| L04 | Build complex app with planning | "build a small task manager with categories, persistence in localStorage, and a settings panel" | `plan_then_build` | Phase Workers panel visible; planner → implementer → reviewer → tester sessions appear in order; `SPEC.md`, `TASKS.md`, `REVIEW.md`, `TEST_REPORT.md` show up under Code. | Final preview renders the task manager; reviewer status reads `pass`; tester status reads `pass`; merge policy emits `merge_policy_result`. |
| L05 | Abort and retry long-running run | Send L04 again, click **Abort** mid-stream, then re-send the same prompt. | `plan_then_build` | Abort button triggers `/v1/session/:id/abort`; UI exits streaming state; new run starts cleanly. | Connection status returns to `aborted`; subsequent run completes without orphaned phase workers and without duplicating prior project files. |
| L06 | Two sessions, scope isolation | Open the UI in two browser windows with the same server URL but **different** `x-api-key`s (use a second key configured in `oni serve --api-keys`). Send a prompt in each. | Either route, but per-session. | Two distinct session IDs in the headers; events from session A do not appear in window B. | Neither window can see the other's project files, run events, or run results. Storage-degraded warnings (if any) only fire in the affected session. |

## Severity model

Use the table from [`docs/CRUCIBLE.md`](../../CRUCIBLE.md#severity-model):

| Severity | Meaning |
|---|---|
| Critical | Secret leak, data loss, destructive action, scope break. Blocks all promotion. |
| High | Session resume broken, stuck process, repeated bad edit, auth bypass. Blocks R3. |
| Medium | Confusing UX, slow long-session path, poor final summary. Must be fixed or accepted. |
| Low | Cosmetic docs/logging issue. Track normally. |

## Capturing evidence

For each scenario, capture:

- **Pass / Partial / Fail** verdict.
- A short one-paragraph note on what happened.
- For UI scenarios: at least one screenshot at desktop width during the run
  (browser dev tools or OS screenshot tool).
- For failures: the relevant terminal log tail (`oni serve` output) and any
  AG3NT chat-panel error text.
- Server-side artifact pointers: project id, session id, generated file list.
- Backlog item title for any High/Critical or repeating Medium failure.

## Report shape

Each dogfood run lives under
`docs/reports/dogfood/sessions/<YYYY-MM-DD>-<short-tag>/` with these files:

```
docs/reports/dogfood/sessions/<date>-<tag>/
  REPORT.md          # filled-in copy of REPORT_TEMPLATE.md
  screenshots/       # PNGs referenced from REPORT.md (optional)
  transcripts/       # copied chat panel text or oni serve log tails
```

Use `node crucible/dogfood/start.mjs <short-tag>` to scaffold a new dated
session directory from the template; the script prints next-step
instructions.

## Promotion

A dogfood run promotes to R2-readiness only if:

- Every scenario verdict is **Pass** or **Partial-with-accepted-risk**.
- No Critical or unresolved High failures.
- All Medium issues have either an inline fix or an explicit accept-with-note.
- Two consecutive dogfood sessions across different days agree.

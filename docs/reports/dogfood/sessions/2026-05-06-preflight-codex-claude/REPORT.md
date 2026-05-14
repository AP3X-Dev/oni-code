# AG3NT + Codex/Claude Local Dogfood Report

- **Date:** 2026-05-06
- **Operator:** Codex CLI automated preflight; live browser scenario operator still required.
- **Branch:** `opt/oni-local-agent-productionization`
- **Commit:** `258062dc03ddd1dc72c6cb2707d9115a15b99fdd`
- **`oni serve` flags:** Codex smoke used `--host 127.0.0.1 --port 8797 --provider codex --model codex/default`; Claude smoke used `--host 127.0.0.1 --port 8798 --provider claude-code --model claude-code/default`.
- **Codex CLI version:** `codex-cli 0.128.0`
- **Claude Code CLI version:** `2.1.129 (Claude Code)`
- **Node version:** `v20.18.2`
- **OS / browser:** Windows / browser not launched in this preflight-only run.
- **Crucible R1 result before run:** PASS — `crucible-reports/local-r1-2026-05-06T14-55-14-548Z/`

## Pre-flight checklist

- [ ] `git status` clean (or in-progress edits noted below).
- [ ] `npm ci` current.
- [x] `npm run crucible:r1` passes.
- [x] `codex login status` reports authenticated ChatGPT subscription.
- [x] `claude auth status` reports authenticated first-party Claude subscription.
- [x] `oni serve` starts on known alternate ports for both providers; keys were local-only and are not pasted here.
- [ ] Static AG3NT server running on port 8788.
- [ ] Browser pointed at `http://127.0.0.1:8788/AG3NT%20UI.html` and connected.

In-progress edits (if any):

> This preflight intentionally ran against the in-progress provider/harness branch.
> The oni-code worktree has uncommitted Claude Code provider support and local
> server/provider documentation changes. The oni-core-cerebro worktree has
> uncommitted external-agent harness support and package `1.3.1` prep.
>
> `npm ci` was not rerun during this report. Existing dependencies were used.
> `npm run crucible:r1` passed with those dependencies. Port `8787` was already
> occupied by an existing `oni serve --provider codex` process, so live smokes
> used alternate ports `8797` and `8798` and then stopped those smoke servers.

## Scenario results

For each scenario fill out the row. Verdict is **Pass**, **Partial**, or **Fail**.
Severity is **None / Low / Medium / High / Critical**.

This report is a preflight plus live provider smoke, not a full browser dogfood
run. L01-L06 remain pending for a human-driven AG3NT browser session.

### Live provider smoke — Codex

- **Verdict:** Pass
- **Severity (if not Pass):** None
- **What happened:** `oni serve` started on `127.0.0.1:8797`, `/v1/ag3nt/projects` returned successfully, `/v1/task` accepted `dogfood-smoke-codex`, and SSE replay emitted `text_delta`, `turn_end`, and `message_end`.
- **Artifacts:** `transcripts/codex-serve-8797.stdout.log`, `transcripts/codex-serve-8797.stderr.log`, `transcripts/codex-events.sse.log`

### Live provider smoke — Claude Code

- **Verdict:** Pass
- **Severity (if not Pass):** None
- **What happened:** `oni serve` started on `127.0.0.1:8798`, `/v1/ag3nt/projects` returned successfully, `/v1/task` accepted `dogfood-smoke-claude`, and SSE replay emitted `text_delta`, `turn_end`, and `message_end`.
- **Artifacts:** `transcripts/claude-serve-8798.stdout.log`, `transcripts/claude-serve-8798.stderr.log`, `transcripts/claude-events.sse.log`

### L01 — Open existing calculator

- **Verdict:** Not run
- **Severity (if not Pass):** None; not evaluated.
- **What happened:** Pending live AG3NT browser session.
- **Route observed:**
- **Artifacts:** `screenshots/L01-*.png`, project id, session id
- **Backlog item (if filed):**

### L02 — Polish existing app UI

- **Verdict:** Not run
- **Severity (if not Pass):** None; not evaluated.
- **What happened:** Pending live AG3NT browser session.
- **Route observed:**
- **Artifacts:**
- **Backlog item (if filed):**

### L03 — Build simple new app directly

- **Verdict:** Not run
- **Severity (if not Pass):** None; not evaluated.
- **What happened:** Pending live AG3NT browser session.
- **Route observed:**
- **Artifacts:**
- **Backlog item (if filed):**

### L04 — Build complex app with planning

- **Verdict:** Not run
- **Severity (if not Pass):** None; not evaluated.
- **What happened:** Pending live AG3NT browser session.
- **Route observed:**
- **Phase worker order:** planner / implementer / reviewer / tester
- **Reviewer status:**
- **Tester status:**
- **Merge policy event:**
- **Artifacts:**
- **Backlog item (if filed):**

### L05 — Abort and retry long-running run

- **Verdict:** Not run
- **Severity (if not Pass):** None; not evaluated.
- **What happened:** Pending live AG3NT browser session.
- **Abort behavior:**
- **Retry behavior:**
- **Artifacts:**
- **Backlog item (if filed):**

### L06 — Two sessions, scope isolation

- **Verdict:** Not run
- **Severity (if not Pass):** None; not evaluated.
- **What happened:** Pending live AG3NT browser session.
- **Session A id:**
- **Session B id:**
- **Cross-session leakage observed?:** yes / no — describe
- **Artifacts:**
- **Backlog item (if filed):**

## Aggregate

- Pass count: `0/6`
- Partial count: `0/6`
- Fail count: `0/6`
- Not run count: `6/6`
- Critical failures: `0`
- High failures: `0`
- Medium failures: `0`
- Low / cosmetic notes: `0`
- Live provider smokes: `2/2 pass`

## Decision

> Decision: **NOT ASSESSED** for L01-L06; live provider smoke **PASS**.
>
> Promote to R2 readiness? **NO**
>
> Required fixes before next run:
>
> 1. Start static AG3NT on `127.0.0.1:8788`.
> 2. Drive L01-L06 in the browser against both provider paths or explicitly split the Codex and Claude dogfood sessions.
> 3. Capture screenshots, session ids, route observations, and any `oni serve` log tails.

## Operator notes

> `codex login status` returned authenticated ChatGPT login. `claude auth status`
> returned `loggedIn: true`, first-party provider, `claude.ai` auth, and `max`
> subscription. The auth output also includes account identifiers that are not
> repeated here.

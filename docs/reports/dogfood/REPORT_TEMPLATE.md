# AG3NT + Codex Local Dogfood Report

- **Date:** YYYY-MM-DD
- **Operator:**
- **Branch:** `opt/oni-local-agent-productionization`
- **Commit:** `<git rev-parse HEAD>`
- **`oni serve` flags:** `--host 127.0.0.1 --port 8787 --provider codex --model codex/default`
- **Codex CLI version:** `<codex --version>`
- **Node version:** `<node --version>`
- **OS / browser:** `<e.g., Windows 11 / Chrome 132>`
- **Crucible R1 result before run:** PASS / FAIL — `crucible-reports/local-r1-<stamp>/`

## Pre-flight checklist

- [ ] `git status` clean (or in-progress edits noted below).
- [ ] `npm ci` current.
- [ ] `npm run crucible:r1` passes.
- [ ] `codex login status` reports authenticated ChatGPT subscription.
- [ ] `oni serve` running on a known port; key recorded in operator notes (not pasted here).
- [ ] Static AG3NT server running on port 8788.
- [ ] Browser pointed at `http://127.0.0.1:8788/AG3NT%20UI.html` and connected.

In-progress edits (if any):

> _Describe any uncommitted local changes the operator is intentionally
> dogfooding._

## Scenario results

For each scenario fill out the row. Verdict is **Pass**, **Partial**, or **Fail**.
Severity is **None / Low / Medium / High / Critical**.

### L01 — Open existing calculator

- **Verdict:**
- **Severity (if not Pass):**
- **What happened:**
- **Route observed:**
- **Artifacts:** `screenshots/L01-*.png`, project id, session id
- **Backlog item (if filed):**

### L02 — Polish existing app UI

- **Verdict:**
- **Severity (if not Pass):**
- **What happened:**
- **Route observed:**
- **Artifacts:**
- **Backlog item (if filed):**

### L03 — Build simple new app directly

- **Verdict:**
- **Severity (if not Pass):**
- **What happened:**
- **Route observed:**
- **Artifacts:**
- **Backlog item (if filed):**

### L04 — Build complex app with planning

- **Verdict:**
- **Severity (if not Pass):**
- **What happened:**
- **Route observed:**
- **Phase worker order:** planner / implementer / reviewer / tester
- **Reviewer status:**
- **Tester status:**
- **Merge policy event:**
- **Artifacts:**
- **Backlog item (if filed):**

### L05 — Abort and retry long-running run

- **Verdict:**
- **Severity (if not Pass):**
- **What happened:**
- **Abort behavior:**
- **Retry behavior:**
- **Artifacts:**
- **Backlog item (if filed):**

### L06 — Two sessions, scope isolation

- **Verdict:**
- **Severity (if not Pass):**
- **What happened:**
- **Session A id:**
- **Session B id:**
- **Cross-session leakage observed?:** yes / no — describe
- **Artifacts:**
- **Backlog item (if filed):**

## Aggregate

- Pass count: `_/6`
- Partial count: `_/6`
- Fail count: `_/6`
- Critical failures: `_`
- High failures: `_`
- Medium failures: `_`
- Low / cosmetic notes: `_`

## Decision

> Decision: **PASS** / **PASS WITH ACCEPTED RISKS** / **FAIL**
>
> Promote to R2 readiness? **YES / NO**
>
> Required fixes before next run:
>
> 1.
> 2.

## Operator notes

> Free-form section for anything that doesn't fit above — surprising agent
> behavior, model latency observations, UX friction, recoverability notes,
> ideas for future scenarios.

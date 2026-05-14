# Oni Command Center Notes

## Context

We are not building on Paperclip. Paperclip is only category validation for a clean-room-style, from-scratch Oni product if we decide to pursue this direction.

The product direction is an agent/team control plane built on Oni primitives: a system that can coordinate agents, goals, tickets, scheduled heartbeats, budgets, approvals, workspaces, reviews, and coding runs.

## Relevant Repositories

### Reference / Category Validation

- Paperclip GitHub: https://github.com/paperclipai/paperclip

### Oni Core

- Local repo: `C:\Users\Guerr\Desktop\oni-core-cerebro`
- GitHub repo: https://github.com/AP3X-Dev/oni-core
- LAN remote: `cerebro@192.168.0.25:/home/cerebro/projects/oni-core`

### Oni Code

- Local repo: `C:\Users\Guerr\Desktop\oni-code`
- Local AG3NT UI: `C:\Users\Guerr\Desktop\oni-code\AG3NT UI`
- Current note: this local checkout has no git remote configured.

## Layer Split

### `oni-core`

Owns the generic primitives:

- Graph and swarm orchestration
- Agent driver interfaces
- External agent event/result contracts
- Budget and guardrail primitives
- HITL abstractions
- Coordination primitives

Core should not own product concepts like companies, tickets, org charts, coding workspaces, previews, or merge policy.

### `oni-code`

Owns coding execution:

- File, shell, LSP, MCP, and workspace tools
- Coding-agent runtime sessions
- Worktree-mode workers
- Local HTTP/SSE server
- AG3NT project execution and previews
- Provider adapters for OpenAI, Codex CLI, Claude Code, Anthropic/OpenRouter

Code should act as a powerful worker that a higher-level control plane can schedule.

### New Control Plane App

Working name: `oni-command-center`.

Owns product/domain orchestration:

- Agents and roles
- Goals and projects
- Tickets and durable queues
- Scheduled heartbeats/routines
- Budgets and cost tracking
- Governance and approvals
- Secrets and scoped credentials
- Audit ledger and dashboard
- Assignment of coding tasks to Oni Code workers

## Core Idea

Core defines the protocol. Code implements one strong worker. The new control plane coordinates many workers.

```text
Oni Command Center
  -> durable tickets / goals / heartbeats / budgets
  -> schedules workers
  -> Oni Code executes coding runs
  -> events, diffs, tests, previews, costs flow back
  -> governance gate approves or rejects outcomes
```

## First Useful MVP

1. Normalize the worker contract around `ExternalAgentRunRequest` and `ExternalAgentRunResult`.
2. Add a durable SQLite queue for tickets, leases, runs, run events, and artifacts.
3. Build an Oni Code worker adapter.
4. Add heartbeat scheduling for recurring agent routines.
5. Add governance gates: pause agent, approve run, approve merge, reject result.
6. Build a dashboard over agents, tickets, runs, costs, changed files, and previews.

## Product Angle

The differentiator should be software delivery first: isolated worktrees, previews, tests, review, merge policy, replayable audit logs, and model/provider-agnostic agent execution.

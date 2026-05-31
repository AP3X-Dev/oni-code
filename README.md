<p align="center">
  <strong>oni-code</strong>
</p>

<h3 align="center">The ONI AI coding assistant — CLI, SDK, and local workbench.</h3>

<p align="center">
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933" alt="Node >= 20" />
  <img src="https://img.shields.io/badge/typescript-strict-3178c6" alt="Strict TypeScript" />
  <img src="https://img.shields.io/badge/license-MIT-green" alt="MIT License" />
</p>

---

`oni-code` is the workspace for **`@oni.bot/coding-agent`** (`oni`) — a full agentic
coding assistant that runs in your terminal. It understands a codebase, plans work,
executes it, and verifies the result in a single session. The agent is built on the
`@oni.bot/core` StateGraph and ships with multi-provider support, native
subagent/swarm orchestration, an MCP bridge, and a browser-based workbench.

## Repository layout

This is an npm-workspaces monorepo:

| Path | What it is |
|------|------------|
| `packages/coding-agent` | **`@oni.bot/coding-agent`** — the `oni` CLI + SDK. The core of the project. See its [README](./packages/coding-agent/README.md) for the full feature and settings reference. |
| `AG3NT UI` | Browser workbench that drives the agent over the local HTTP server (`oni serve`). Tailwind + esbuild build, Playwright harness. |
| `docs` | Architecture notes, ADRs, and the settings reference. |

## Features

- **Agentic loop** — think → act → observe with automatic context compaction so the agent stays coherent across hundreds of turns.
- **Multi-provider** — Anthropic, OpenAI, OpenAI-compatible custom providers, and subscription-backed Codex / Claude Code CLIs (no host API key needed — they reuse the local CLI login).
- **Coding tools** — read, write, apply-patch, batch edits, multi-file search, and shell execution. Operations are tracked and reversible via a rollback ledger.
- **Swarm & subagents** — native subagent dispatch and coordinator-driven multi-agent topologies (fan-out, pipeline, map-reduce, hierarchical).
- **MCP bridge** — connect Model Context Protocol servers over stdio and Streamable HTTP.
- **Transports** — interactive TUI, one-shot print mode (`-p`), JSON output, WebSocket, and a local HTTP server for the workbench.
- **Permissions, hooks & skills** — granular allow/deny rules, lifecycle hooks, and drop-in `SKILL.md` capabilities.
- **Plan mode & task tracking** — separate planning from execution, with durable task state and crash-resume.

## Quick start

```bash
npm install
npm -w @oni.bot/coding-agent run build
node packages/coding-agent/dist/cli.js --version
```

### Interactive / one-shot

```bash
node packages/coding-agent/dist/cli.js            # interactive mode in the current directory
node packages/coding-agent/dist/cli.js -p "explain this repo"
node packages/coding-agent/dist/cli.js --json -p "list the top-level packages"
```

### Local HTTP server (for the AG3NT UI)

```bash
node packages/coding-agent/dist/cli.js serve --host 127.0.0.1 --port 8787 --provider codex --model codex/default
```

`oni serve` prints a generated local `x-api-key` on startup. The `codex` and
`claude-code` providers shell out to the installed local CLIs, so subscription
auth stays in your local Codex / Claude Code login.

## Development

```bash
npm run build        # build all workspaces + the AG3NT UI bundle
npm test             # run the workspace test suites
npm run typecheck    # strict TypeScript, no emit
npm run lint         # lint all workspaces
```

### Crucible (acceptance harness)

```bash
npm run crucible:r1              # round 1 gates
npm run crucible:r2:foundation  # foundation gate suite
npm run crucible:r3:soak        # synthetic soak preflight
```

## Requirements

- Node.js 20+
- A provider credential (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, an OpenAI-compatible
  endpoint, or a logged-in local Codex / Claude Code CLI)

## License

MIT

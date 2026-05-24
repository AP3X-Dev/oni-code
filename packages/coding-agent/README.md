# @oni.bot/coding-agent

Coding-agent CLI (`oni`) built on `@oni.bot/core` StateGraph. Multi-provider (Anthropic, OpenAI, OpenAI-compatible custom providers, and subscription-backed Codex / Claude Code CLIs), session-tree persistence, native subagent/swarm/coordinator orchestration, MCP bridge (stdio + Streamable HTTP), WebSocket transport, permissions + hooks + skills, plan mode, task tracking, auto-retry + auto-compaction.

## Status

Active development. v0.2 parity and HTTP hardening are complete; the
`opt/oni-local-agent-productionization` branch carries the local-agent
productionization sweep (AG3NT bundled frontend, Codex-backed local server,
Oni-owned phase-worker orchestration, executable crucible R1 harness).
Scale-out work is still documented as v0.3 deployment wiring.

- 1447 tests passing, 2 skipped across 190 test files (189 passing, 1 skipped; vitest, forked worker pool)
- ~33k source lines across ~169 source files
- Strict TypeScript, ESM
- Typecheck + lint clean
- Crucible R1 (`npm run crucible:r1` from the repo root) passes 8/8 gates, including production-only audit
- Crucible R2 foundation (`npm run crucible:r2:foundation`) passes 32/32 gates covering multiple scripted SDK golden repairs, dirty-worktree preservation, protected-text leak guards, prompt-injection built-in/custom read, write/edit/bash exfiltration/destructive/custom-pattern/search/enumeration/directory-listing safety gates, MCP stdio plus HTTP/SSE and bridge-view handling, HTTP/SSE/WebSocket transport hardening, CLI/print/RPC transport hardening, durability/crash-resume recovery, compaction checks, a 64-turn SDK soak, permissions/hooks/skills hardening, subagent/swarm/coordinator/scratchpad orchestration coverage, local CLI provider/local-server hardening, and runtime retention/reliability cleanup gates
- Crucible R3 synthetic soak preflight (`npm run crucible:r3:soak`) passes 3/3 gates; this covers the AG3NT Playwright harness plus deterministic long-session/runtime/provider checks, but is not the 8-hour soak or human dogfood promotion run

For the full Settings field reference see [docs/SETTINGS.md](./docs/SETTINGS.md).

## Quick start

```bash
npm install
npm -w @oni.bot/coding-agent run build
node packages/coding-agent/dist/cli.js --version
```

### Local HTTP server for AG3NT UI

```bash
node packages/coding-agent/dist/cli.js serve --host 127.0.0.1 --port 8787 --provider codex --model codex/default
node packages/coding-agent/dist/cli.js serve --host 127.0.0.1 --port 8787 --provider claude-code --model claude-code/default
```

`oni serve` prints the generated local `x-api-key` on startup. Pass
`--api-key <key>` or set `ONI_HTTP_API_KEY` only when you need a repeatable
local key.

The `codex` and `claude-code` providers do not require host API keys. They shell
out to the installed local CLIs, so subscription auth stays in the local Codex or
Claude Code login (`codex login status` / `claude auth status`).

### Print mode (one-shot)

```bash
oni -p "explain this repo"
oni --json -p "list the top-level packages"
```

### RPC mode (newline-delimited JSON-RPC on stdio)

```bash
oni --rpc
```

## Capability surface

| Area | What's wired |
|---|---|
| LLM routing | `DispatchDriver` — Anthropic, OpenAI, custom providers via `models.json`, `codex/default` via local `codex exec`, and `claude-code/default` / `claude-code/sonnet` / `claude-code/opus` via local Claude Code; `--model provider/id` or settings-driven defaults |
| Graph | Per-turn StateGraph compiled from `src/graph.ts` — llm-call → tool-executor → optional compaction node |
| Persistence | Append-only SQLite session tree (`session-store.ts`) with `parent_id` lineage; thread rebinds follow active execution |
| Subagents | `spawn_subagent` / `abort_subagent` / `send_message` / `wait_subagent` / `list_subagents` / `prune_subagent` / `resume_subagent`; sync / async / worktree execution modes |
| Swarm | `runSwarm` — parallel, sequential, race, debate topologies |
| Coordinator | `startCoordinator` with per-worker profiles + shared scratchpad (read/write/append/delete RPC) |
| MCP | Bridge with deferred tool registry; stdio + Streamable HTTP transports; resources + prompts; server-originated elicitation; multi-runtime pooling via `bridge.view()` |
| Transports | `oni serve` local HTTP server plus embeddable HTTP server w/ TLS, SSE, hand-rolled RFC 6455 WebSocket on `/v1/session/:id/ws`; scoped API keys + rate limiting + CORS |
| Permissions | Per-runtime `PermissionManager` with mode (`allow` / `auto` / `interactive` / `plan` / `deny`); rule storage in `.oni/permissions.json` |
| Hooks | `createHooksEngine` — pre/post tool, turn start/end, compaction, permission, subagent lifecycle |
| Skills | `.md` + frontmatter; hot-reload; per-skill tool allowlist; `/skill` slash invocation |
| Plan mode | `enter_plan_mode` / `exit_plan_mode` with rollback |
| Tasks | `TaskCreate` / `TaskUpdate` / `TaskList` / `TaskGet` / `TaskStop` with dependency graph |
| Bash | Foreground + background; tree-kill; output spillover to tmp file; timeout + SIGTERM→SIGKILL escalation; cursor-based tail via `monitor_bash_task` |
| Reliability | Auto-retry middleware on any driver; auto-compaction with `keep_recent_tokens` + escalation; loop detector (window dedup + repeat threshold); rollback ledger on file edits with `test_command` replay |

## Layout

```
src/
  cli.ts              process entry
  main.ts             arg parse + mode dispatch
  sdk.ts              public SDK surface
  runtime.ts          AgentRuntime class — per-session state, queue, lifecycle
  graph.ts            StateGraph compilation
  state.ts            CodingAgentState shape + channels
  session-store.ts    append-only SQLite session tree
  setup/
    agent-stack.ts    per-turn stack factory shared by print/rpc
  modes/
    rpc.ts            RpcContext + handlers
    rpc-wire.ts       wireRpcContext — binds runtime onto RpcContext
    print.ts          text/json print-mode event translator
  subagent/
    factory.ts        createSubagentFactory — child runtime + forked PM/hooks
    spawn.ts          spawn validation + pipeline
    swarm.ts          parallel/sequential/race/debate
    coordinator.ts    coordinator mode + profiles + scratchpad
  tools/
    index.ts          registerBuiltinTools — bash, read, edit, write, grep, …
    bash.ts           BashController + spawnDetachedBash + tree-kill
    background-bash-registry.ts
    tool-search.ts    S18 deferred-tool search + promote
    deferred-registry.ts
  mcp/
    bridge.ts         McpBridge + McpBridgeView (multi-runtime pool)
    client.ts         shared McpClient interface
    stdio-client.ts   Content-Length JSON-RPC over stdio
    http-client.ts    Streamable HTTP (immediate JSON + SSE)
  http/
    server.ts         HTTP + TLS + SSE + WebSocket upgrade
    session-pool.ts   typed PooledEvent union
    events.ts         KnownRuntimeEvent discriminated union
    websocket.ts      RFC 6455 framer
  permissions/        manager + storage + bash-safety
  hooks/              engine + merge with skills
  skills/             registry + hot loader
  plan-mode/          plan file + transitions
  tasks/              task record + reconstruct
  drivers/            dispatch + per-provider retry
test/
  integration/        live-path per-slice integration tests
  mcp/                MCP bridge + transport tests
  subagent/           spawn / swarm / coordinator scenarios
  tools/              per-tool unit tests
  http/               transport tests
```

## Development

```bash
npm -w @oni.bot/coding-agent test             # vitest full suite
npm -w @oni.bot/coding-agent run typecheck    # tsc --noEmit
npm -w @oni.bot/coding-agent run lint         # eslint src test
```

Conventions:

- ESM (`"type": "module"`), strict TS, Vitest with forked worker pool
- Conventional commits (`feat(scope):`, `fix(scope):`, `refactor(scope):`)
- Vertical slices: each feature lands port + graph wiring + runtime + RPC + session-store + settings + tests in one pass
- TDD on live-path integration tests (real graph + real SessionStore + scripted drivers), not mocked seams
- Per-slice feature branches merge `--no-ff` into `feat/coding-agent-parity-v0.2`

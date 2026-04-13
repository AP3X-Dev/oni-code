# S18 — ToolSearch / Deferred Tools (Spec)

## Motivation

The base `DynamicToolRegistry` from `@oni.bot/core` broadcasts every
registered tool to the LLM in `asSchema()`. That scales poorly past
20–30 tools — S15's four LSP tools, S16's two web tools, S11's five
task tools, S12/S13/S14's nine subagent / swarm / coordinator tools,
plus S04-S17's bash + monitor primitives already eat measurable
prompt budget. S19's MCP integration will pile on dozens more
per-server.

Claude Code solves this with deferred tools + a `ToolSearch` tool:
surface a thin dispatch catalogue initially; let the model pull in
schemas by keyword on demand. S18 ports that pattern.

## Design

### DeferredToolRegistry

Owns a `Map<name, DeferredToolDefinition>` of tool metadata NOT
advertised in the default schema. Each entry holds
`{ name, description, parameters, handler, tags? }`. The registry
exposes:

- `add(def)` — store.
- `has(name)` / `get(name)` — lookup.
- `search(query, opts?)` — returns ranked hits:
  `Array<{ name, description, parameters, score }>`.
- `promote(name, target)` — register the tool onto a passed-in
  `DynamicToolRegistry` / `ToolHost` and remove from the deferred
  pool. Idempotent: re-promoting a name that's already on the target
  is a no-op.
- `list()` — deferred names.

### Ranking

`rankTools(query, pool)` is a pure helper (testable in isolation):

1. Normalize query: lowercase; split on whitespace and commas.
2. Tokens starting with `+` are "required" — tools missing that
   token in `name` or `description` are filtered out.
3. Score: count of remaining tokens found in
   `(name + " " + description).toLowerCase()`. Ties broken by
   alphabetic tool name.
4. Return in descending score order; drop zero-score tools.

`select:` prefix is handled by the tool factory (not the ranker):
`select:Read,Edit` bypasses ranking and resolves names directly.

### ToolSearch tool

```
ToolSearch(query: string, max_results?: number)
  → ok: {
      tools: Array<{ name, description, parameters, score? }>,
      missing?: string[],       // for select: form
      promoted: string[]
    }
  | error: EINVALID_ARG
```

- `max_results` default 5; clamp 1..25.
- `select:<csv>` returns schemas for named tools; `missing` enumerates
  names not in the deferred pool.
- Free text / `+token` uses the ranker.
- Side-effect: for every returned tool, the registry promotes it onto
  the active `DynamicToolRegistry` / `ToolHost`. The next LLM request
  sees the tool in its advertised schema.

### Registration hook

`registerBuiltinTools` learns a `deferred: true` flag. When set (via
`ctx.deferredRegistry` being provided + per-tool routing), tools are
added to the deferred pool instead of the active registry. This keeps
the call-site the same for tool authors.

### RPC surface

`tool_search(query, max_results?)` hook for programmatic callers
(tests, UIs, SDKs). Routes to the same factory.

## Invariants

1. A deferred tool's handler is never invoked until promoted.
2. Promotion is idempotent; re-calling it is a no-op.
3. ToolSearch never hides errors — `missing` on `select:` form,
   explicit `EINVALID_ARG` on empty query.
4. Ranker is deterministic for a given `(query, pool)` pair.
5. `asSchema()` on the active registry only reflects promoted +
   natively-registered tools.

## Scope discipline

- No embedding ranking — token-overlap v0. Embedding hook point lives
  in NOTES as a follow-up.
- No cross-session persistence — deferred pool is per-runtime.
- No auto-demotion — once promoted, a tool stays active for the
  runtime's lifetime. Demotion could land as S18-adjacent when a
  consumer needs it.

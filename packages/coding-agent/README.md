# @oni.bot/coding-agent

Coding-agent CLI (`oni`) built on `@oni.bot/core` StateGraph + DynamicToolRegistry + hot-loader + devtools.

Status: **scaffolding**. See `clean-room/PRP.md` (gitignored) for the full spec and `clean-room/COVERAGE.md` for the live progress tracker.

## Quick start

```bash
npm install
npm run -w @oni.bot/coding-agent build
node packages/coding-agent/dist/cli.js --version
```

## Layout

```
src/
  cli.ts          process entry
  main.ts         arg parse + mode dispatch
  sdk.ts          public SDK
  (more modules added per IMPLEMENTATION_PLAN.md)
test/
  (vitest tests — each passing test unlocks one COVERAGE.md item)
```

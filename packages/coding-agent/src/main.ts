import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, listFlagNames } from "./cli-args.js";
import { decideMode } from "./mode-dispatcher.js";
import { runSubcommand } from "./subcommands/index.js";
import { SessionStore } from "./session-store.js";
import { getConfig } from "./config.js";
import { flattenRegistry } from "./providers.js";
import { createSubagentFactory } from "./subagent/factory.js";
import { compileCodingAgentGraph } from "./graph.js";
import { AgentRuntime, wireRpcContext } from "./runtime.js";
import { createRpcHandlers, runRpcServer, type RpcContext, type RpcEvent } from "./modes/rpc.js";
import { OutputGuard } from "./output-guard.js";
import { withRetry, type RetryEvent, type RetryOptions } from "./retry.js";
import { compact as runCompaction, estimateTokens } from "./compaction.js";
import {
  bootstrapSession,
  formatModelName,
  loadMergedRegistry,
  type ExitCode,
  type MainIO,
  type RunDeps,
} from "./setup/bootstrap-session.js";
import type { Settings } from "./types.js";
import type { CodingAgentState } from "./state.js";
import { startLocalServer } from "./http/local-server.js";

export type { ExitCode, MainIO, RunDeps } from "./setup/bootstrap-session.js";

/**
 * Build `withRetry` options from Settings.retry. The optional `getAutoRetry`
 * thunk lets RPC `set_auto_retry` toggle retries mid-session without
 * recompiling the graph — `shouldRetry` consults it live per error.
 */
function buildRetryOpts(
  retry: Settings["retry"],
  onEvent: (ev: RetryEvent) => void,
  getAutoRetry?: () => boolean,
): RetryOptions {
  const opts: RetryOptions = {
    enabled: retry.enabled,
    maxRetries: retry.max_retries,
    baseDelayMs: retry.base_delay_ms,
    maxDelayMs: retry.max_delay_ms,
    onEvent,
  };
  if (getAutoRetry) {
    opts.shouldRetry = (err) => {
      if (!getAutoRetry()) return false;
      const msg = String((err as Error).message ?? err).toLowerCase();
      if (/etimedout|timeout|timed? ?out|econnreset|enotfound|eai_again|socket hang up/.test(msg)) return true;
      const code = (err as { status?: number; code?: number | string }).status ?? (err as { code?: number | string }).code;
      if (typeof code === "number" && code >= 500 && code < 600) return true;
      if (typeof code === "number" && code === 429) return true;
      return false;
    };
  }
  return opts;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_JSON_PATH = join(HERE, "..", "package.json");

function readPackageVersion(): string {
  const raw = readFileSync(PKG_JSON_PATH, "utf8");
  const parsed = JSON.parse(raw) as { version?: string };
  return parsed.version ?? "0.0.0";
}

function helpText(): string {
  const flags = listFlagNames();
  return `oni — @oni.bot/coding-agent

Usage:
  oni [options] [message]
  oni -p "prompt"                 one-shot print mode
  oni --mode rpc                  JSONL protocol over stdio
  oni serve --port 8787           local HTTP/SSE server; prints generated x-api-key
  oni <subcommand> [...]          install | remove | update | list | sessions | fork | config

Flags (see PRP §9 for full semantics):
${flags.map((f) => `  ${f}`).join("\n")}

@file                          positional — include file content in first message
`;
}

function defaultIO(): MainIO {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdoutIsTTY: Boolean(process.stdout.isTTY),
  };
}

async function runPrintTurn(
  args: ReturnType<typeof parseArgs>,
  io: MainIO,
  deps: RunDeps,
  format: "text" | "json",
): Promise<ExitCode> {
  const prompt = args.initialMessage ?? "";
  if (!prompt) {
    io.stderr.write("oni: print mode requires a prompt (e.g. `oni -p \"hello\"`)\n");
    return 1;
  }
  const boot = await bootstrapSession({ args, io, deps, firstUserMessage: prompt });
  if ("exitCode" in boot) return boot.exitCode;
  const {
    cwd,
    configRoot,
    sessionCtx: ctx,
    driver,
    dispatchDriver,
    stack,
    store,
    dbPath,
    modelName,
    initialThinking,
    threadId,
    signalRef,
    timer,
    systemPromptCache,
    loopDetector,
  } = boot;
  const {
    toolHost,
    rollbackLedger,
    bashRegistry,
    bashEventEmitter,
    skillRegistry: printSkillRegistry,
    skillEmitHolder: printSkillEmitHolder,
    permissionEventHolder,
    permissionManager,
    hooksEngine,
    bashController,
    runtimeRef: printRuntimeRef,
  } = stack;

  try {
    // Wrap driver with retry middleware per settings.retry (Item #4b). In
    // text mode retry events go to stderr; in JSON mode they flow through
    // the OutputGuard installed below via a late-binding ref.
    let guardRef: OutputGuard | null = null;
    const wrappedDriver = withRetry(
      driver,
      buildRetryOpts(ctx.settings.retry, (ev) => {
        if (format === "json" && guardRef) {
          guardRef.emit({ type: ev.type, attempt: ev.attempt, ...(ev.type === "auto_retry_start" ? { reason: ev.reason } : { succeeded: ev.succeeded }) });
        } else {
          io.stderr.write(
            `oni: ${ev.type} attempt=${ev.attempt}${ev.type === "auto_retry_start" ? ` reason="${ev.reason}"` : ""}\n`,
          );
        }
      }),
    );

    const { compiled, checkpointer } = await compileCodingAgentGraph({
      toolHost,
      driver: wrappedDriver,
      cwd,
      configRoot,
      modelName,
      thinkingLevel: initialThinking,
      sessionStore: store,
      threadId,
      dbPath,
      signalRef,
      timer,
      systemPromptCache,
      loopDetector,
      rollbackLedger,
      bashController,
      permissionManager,
      awaitPrompt: (id, c, ms) => permissionEventHolder.awaitPrompt(id, c, ms),
      emitDirect: (event, payload) => permissionEventHolder.emit(event, payload),
      hooksEngine,
      skillRegistry: printSkillRegistry,
      getRuntimeCwd: () => printRuntimeRef.runtime?.cwd ?? cwd,
      // S09 — intra-turn checkpoint emission. Late-bound via `printRuntimeRef`.
      emitCheckpoint: (info) => printRuntimeRef.runtime?.emitCheckpoint(info),
      // S08 — compaction summary_model override + file restoration wiring.
      ...(dispatchDriver ? { dispatchDriver } : {}),
      readFile: async (p) => {
        try {
          const buf = await (await import("node:fs/promises")).readFile(p);
          return buf;
        } catch {
          return null;
        }
      },
    });
    try {
      const guard = new OutputGuard({ target: io.stdout, jsonLines: format === "json" });
      guardRef = guard;
      if (format === "json") guard.emit({ type: "message_start" });
      const emitFn = (event: RpcEvent): void => {
        if (format === "text") {
          if (event.type === "text_delta" && typeof event.text === "string") {
            io.stdout.write(event.text);
          }
          return;
        }
        guard.emit(event);
      };
      // S04 — wire registry events into the same stream as the runtime.
      bashEventEmitter.emit = (event, payload) => {
        emitFn({ type: event, ...(payload as Record<string, unknown>) });
      };
      const runtime = new AgentRuntime({
        compiled: compiled as unknown as import("./runtime.js").CompiledGraphLike,
        threadId,
        emit: emitFn,
        settings: ctx.settings,
        skills: ctx.skills,
        sessionStore: store,
        checkpointer,
        onAbortBash: () => bashController.abortCurrent(),
        signalRef,
        timer,
        loopDetector,
        rollbackLedger,
        cwd,
        bashRegistry,
        hooksEngine,
        skillRegistry: printSkillRegistry,
        systemPromptCache,
        // S09 — resume retry path re-invokes via tool host + fresh S05/S06 gates.
        toolHost,
        permissionManager,
        // S12-minimal — subagent factory + tool lister.
        subagentFactory: createSubagentFactory({
          cwd,
          configRoot,
          dbPath,
          parentToolHost: toolHost,
          parentPermissionManager: permissionManager,
          parentHooksEngine: hooksEngine,
          driver: wrappedDriver,
          ...(dispatchDriver ? { dispatchDriver } : {}),
          sessionStore: store,
        }),
        listParentTools: () => toolHost.list(),
      });
      printRuntimeRef.runtime = runtime;
      // S07 — wire skill-registry events into the main stream.
      printSkillEmitHolder.emit = (event, payload) =>
        emitFn({ type: event, ...payload });
      // S05 — late-bind permission callbacks once runtime exists.
      permissionEventHolder.awaitPrompt = (id, c, ms) => runtime.awaitPrompt(id, c, ms);
      permissionEventHolder.emit = (event, payload) =>
        emitFn({ type: event, ...payload });
      await runtime.prompt({ text: prompt });
      if (format === "json") guard.emit({ type: "message_end", stop_reason: "end_turn" });
      guard.close();
    } finally {
      checkpointer.close();
    }
    return 0;
  } finally {
    store.close();
  }
}

async function runRpcTurn(args: ReturnType<typeof parseArgs>, io: MainIO, deps: RunDeps): Promise<ExitCode> {
  const boot = await bootstrapSession({ args, io, deps });
  if ("exitCode" in boot) return boot.exitCode;
  const {
    cwd,
    configRoot,
    sessionCtx,
    mergedProviders,
    flatRegistry: flat,
    driver,
    dispatchDriver,
    stack,
    store,
    dbPath,
    initialModel,
    initialThinking,
    session,
    threadId,
    signalRef,
    timer,
    systemPromptCache,
    loopDetector,
  } = boot;
  const {
    toolHost,
    rollbackLedger,
    bashRegistry,
    bashEventEmitter: rpcBashEventEmitter,
    skillRegistry: rpcSkillRegistry,
    skillEmitHolder: rpcSkillEmitHolder,
    permissionEventHolder,
    permissionManager,
    hooksEngine,
    bashController,
    runtimeRef: rpcRuntimeRef,
  } = stack;

  try {
    // Seed ctx.currentModel from settings if available so the FIRST prompt
    // hits a real model instead of "mock". Providers validate by matching
    // against the flattened registry; only seed when settings.default_model
    // (with optional default_provider) resolves to an entry present there.
    let seededCurrentModel: { provider: string; id: string } | null = null;
    if (initialModel) {
      const prov = initialModel.provider;
      const match = flat.find(
        (m) => m.id === initialModel.id && (prov === undefined || m.provider === prov),
      );
      if (match) seededCurrentModel = { provider: match.provider, id: match.id };
    }
    const ctx: RpcContext = {
      sessionStore: store,
      currentSessionId: session.id,
      modelRegistry: flat,
      autoCompaction: true,
      autoRetry: true,
      currentModel: seededCurrentModel,
      currentThinking: initialThinking,
    };

    // Wrap driver with retry middleware per settings.retry + ctx.autoRetry
    // (Item #4b). `shouldRetry` reads ctx.autoRetry live so RPC
    // `set_auto_retry` takes effect without recompiling. `onEvent` forwards
    // auto_retry_start/end through the RPC event stream.
    const wrappedDriver = withRetry(
      driver,
      buildRetryOpts(
        sessionCtx.settings.retry,
        (ev) => ctx.emitEvent?.({ type: ev.type, attempt: ev.attempt, ...(ev.type === "auto_retry_start" ? { reason: ev.reason } : { succeeded: ev.succeeded }) }),
        () => ctx.autoRetry,
      ),
    );

    // Shared mutable holder for the active thread id. Both graph nodes
    // (via `getThreadId` dep) and the runtime (via `setThreadId`) read/
    // write it, so RPC `new_session` / `switch_session` / `fork` route
    // persistence AND execution to the new thread (Item #1 v4).
    const threadIdState = { current: threadId };
    // Context-window lookup: resolve the active model against the merged
    // registry and return its declared window (or undefined for unknowns).
    // Drives llm-call's pre-stream threshold compaction check (Item #4 v2).
    const getContextWindow = (): number | undefined => {
      if (!ctx.currentModel) return undefined;
      const entry = mergedProviders[ctx.currentModel.provider];
      const m = entry?.models.find((mm) => mm.id === ctx.currentModel?.id);
      return m?.contextWindow;
    };
    const { compiled, checkpointer } = await compileCodingAgentGraph({
      toolHost,
      driver: wrappedDriver,
      cwd,
      configRoot,
      modelName: formatModelName(initialModel) ?? "mock",
      thinkingLevel: initialThinking,
      sessionStore: store,
      threadId,
      dbPath,
      signalRef,
      timer,
      systemPromptCache,
      getAutoCompaction: () => ctx.autoCompaction,
      getContextWindow,
      getThreadId: () => threadIdState.current,
      loopDetector,
      rollbackLedger,
      bashController,
      permissionManager,
      awaitPrompt: (id, c, ms) => permissionEventHolder.awaitPrompt(id, c, ms),
      emitDirect: (event, payload) => permissionEventHolder.emit(event, payload),
      hooksEngine,
      skillRegistry: rpcSkillRegistry,
      getRuntimeCwd: () => rpcRuntimeRef.runtime?.cwd ?? cwd,
      // S09 — intra-turn checkpoint emission. Late-bound via rpcRuntimeRef.
      emitCheckpoint: (info) => rpcRuntimeRef.runtime?.emitCheckpoint(info),
      // S08 — compaction summary_model override + file restoration wiring.
      ...(dispatchDriver ? { dispatchDriver } : {}),
      readFile: async (p) => {
        try {
          const buf = await (await import("node:fs/promises")).readFile(p);
          return buf;
        } catch {
          return null;
        }
      },
    });
    try {
      // S04 — wire registry events into ctx.emitEvent.
      rpcBashEventEmitter.emit = (event, payload) => {
        ctx.emitEvent?.({ type: event, ...(payload as Record<string, unknown>) });
      };
      const runtime = new AgentRuntime({
        compiled: compiled as unknown as import("./runtime.js").CompiledGraphLike,
        threadId,
        emit: (event: RpcEvent) => ctx.emitEvent?.(event),
        settings: sessionCtx.settings,
        skills: sessionCtx.skills,
        sessionStore: store,
        checkpointer,
        // RPC `set_model` / `set_thinking_level` mutate `ctx`; these thunks read
        // the current value at each prompt() so nodes see the updated values
        // without recompiling the graph (Item #3).
        getModel: () =>
          ctx.currentModel ? `${ctx.currentModel.provider}/${ctx.currentModel.id}` : undefined,
        // ctx.currentThinking is always set (defaults to "off"); injecting "off"
        // is a valid explicit state that the user picked via set_thinking_level.
        getThinking: () => ctx.currentThinking,
        onAbortBash: () => bashController.abortCurrent(),
        onThreadIdChange: (nextThreadId) => {
          threadIdState.current = nextThreadId;
        },
        loopDetector,
        rollbackLedger,
        cwd,
        bashRegistry,
        // Manual compaction (RPC `compact` — Item #4 v2). Reads the current
        // checkpoint, runs compact() directly over state.messages, persists a
        // compaction session entry, and writes the compacted messages back to
        // the checkpoint so the next prompt() sees a shrunken history. Uses
        // the raw (un-retry-wrapped) driver — the summarizer call has
        // different retry semantics than a user-facing turn.
        onCompact: async (customInstructions) => {
          // Read the CURRENT thread id — after RPC `switch_session`/`fork`
          // this differs from the compile-time `threadId`, and compacting
          // the wrong thread silently corrupts history (Item #1 v4).
          const activeThread = threadIdState.current;
          const cp = await checkpointer.get(activeThread);
          if (!cp) {
            ctx.emitEvent?.({ type: "compaction_end", kept_tokens: 0, error: "no-checkpoint" });
            return;
          }
          const cpState = cp.state as CodingAgentState;
          const currentMessages = cpState.messages ?? [];
          ctx.emitEvent?.({ type: "compaction_start", reason: "manual" });
          const result = await runCompaction({
            messages: [...currentMessages],
            trigger: "manual",
            settings: sessionCtx.settings,
            driver,
            modelName: formatModelName(ctx.currentModel ?? undefined) ?? "mock",
            thinkingLevel: ctx.currentThinking,
            // S08 — manual trigger bypasses escalation (OQ-8). Role taken from
            // the current checkpoint; keepRecentApplied is the settings
            // baseline (no escalation multiplier).
            agentRole: cpState.agent_role ?? "root",
            escalationLevel: 0,
            keepRecentApplied: sessionCtx.settings.compaction.keep_recent_tokens,
            priorSummary: null,
            ...(customInstructions ? { customInstructions } : {}),
          });
          try {
            store.appendEntry({
              thread_id: activeThread,
              parent_id: store.getLeaf(activeThread),
              kind: "compaction",
              payload: {
                trigger: result.trigger,
                summary: result.summary,
                first_kept_index: result.firstKeptIndex,
                from_hook: result.fromHook,
              },
            });
          } catch {
            /* best-effort */
          }
          await checkpointer.put({
            ...cp,
            state: { ...cpState, messages: result.messages },
            timestamp: Date.now(),
          });
          ctx.emitEvent?.({
            type: "compaction_end",
            kept_tokens: estimateTokens(result.messages),
          });
        },
        signalRef,
        timer,
        hooksEngine,
        skillRegistry: rpcSkillRegistry,
        systemPromptCache,
        // S09 — resume retry path re-invokes via tool host + fresh S05/S06 gates.
        toolHost,
        permissionManager,
        // S12-minimal — subagent factory + tool lister.
        subagentFactory: createSubagentFactory({
          cwd,
          configRoot,
          dbPath,
          parentToolHost: toolHost,
          parentPermissionManager: permissionManager,
          parentHooksEngine: hooksEngine,
          driver: wrappedDriver,
          ...(dispatchDriver ? { dispatchDriver } : {}),
          sessionStore: store,
        }),
        listParentTools: () => toolHost.list(),
      });
      rpcRuntimeRef.runtime = runtime;
      // S07 — wire skill-registry events into ctx.emitEvent + RPC ctx.
      rpcSkillEmitHolder.emit = (event, payload) =>
        ctx.emitEvent?.({ type: event, ...payload });
      ctx.skillRegistry = rpcSkillRegistry;
      ctx.runtimeCwd = runtime.cwd;
      ctx.agentRole = runtime.agentRole;
      // S05 — late-bind permission callbacks once runtime + ctx.emitEvent exist.
      permissionEventHolder.awaitPrompt = (id, c, ms) => runtime.awaitPrompt(id, c, ms);
      permissionEventHolder.emit = (event, payload) =>
        ctx.emitEvent?.({ type: event, ...payload });
      wireRpcContext(ctx, runtime, { permissionManager, hooksEngine });

      await runRpcServer({
        stdin: deps.stdinLines ?? readProcessStdinLines(),
        stdout: io.stdout,
        ctx,
        handlers: createRpcHandlers(),
      });
    } finally {
      checkpointer.close();
    }
    return 0;
  } finally {
    store.close();
  }
}

async function* readProcessStdinLines(): AsyncIterable<string> {
  const rl = await import("node:readline");
  const iface = rl.createInterface({ input: process.stdin });
  for await (const line of iface) {
    yield line;
  }
}

/**
 * Pure entry point — returns the intended exit code instead of calling
 * process.exit, so tests can drive it directly.
 */
export async function run(
  argv: string[],
  io: MainIO = defaultIO(),
  deps: RunDeps = {},
): Promise<ExitCode> {
  const args = parseArgs(argv);

  // Emit any deferred-flag warnings to stderr immediately.
  for (const w of args.warnings) {
    io.stderr.write(`oni: warning: ${w}\n`);
  }

  if (args.version) {
    io.stdout.write(readPackageVersion() + "\n");
    return 0;
  }

  if (args.help) {
    io.stdout.write(helpText());
    return 0;
  }

  if (args.errors.length > 0) {
    for (const e of args.errors) io.stderr.write(`oni: ${e}\n`);
    return 1;
  }

  // Subcommand dispatch.
  if (args.subcommand) {
    if (args.subcommand.kind === "serve") {
      const handle = await startLocalServer({
        host: args.subcommand.host,
        port: args.subcommand.port,
        apiKey: args.subcommand.apiKey,
        provider: args.subcommand.provider,
        model: args.subcommand.model,
        io,
        deps,
      });
      io.stdout.write(
        `oni serve listening on http://${handle.host}:${handle.port}\n` +
          `x-api-key: ${handle.apiKey}\n` +
          `api-key-source: ${handle.apiKeySource}\n` +
          `provider: ${args.subcommand.provider ?? "codex"}\n`,
      );
      await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      });
      await handle.stop();
      return 0;
    }
    const cfg = getConfig();
    const configRoot = cfg.configRoot;
    const store = new SessionStore(join(configRoot, "sessions.db"));
    try {
      const result = await runSubcommand(args.subcommand, {
        cwd: process.cwd(),
        configRoot,
        sessionStore: store,
      });
      if (result.output) io.stdout.write(result.output);
      if (result.error) io.stderr.write(result.error);
      return result.exitCode;
    } finally {
      store.close();
    }
  }

  // --list-models listing (G11 registry + user models.json overrides, Item #5).
  if (args.listModels) {
    const configRoot = deps.configRoot ?? getConfig().configRoot;
    const merged = await loadMergedRegistry(configRoot);
    const records = flattenRegistry(merged);
    const pattern = args.listModelsPattern;
    const matches = pattern
      ? records.filter(
          (r) =>
            r.id.toLowerCase().includes(pattern.toLowerCase()) ||
            r.provider.toLowerCase().includes(pattern.toLowerCase()),
        )
      : records;
    for (const r of matches) {
      io.stdout.write(`${r.provider}/${r.id}${r.isAlias ? " (alias)" : ""}\n`);
    }
    return 0;
  }

  // --resume / --session <prefix>: resolve the session without opening a full graph —
  // this is the cheapest signal that the flag works end-to-end.
  if (args.continueSession || args.session) {
    const cfg = getConfig();
    const store = new SessionStore(join(cfg.configRoot, "sessions.db"));
    try {
      let target;
      if (args.session) {
        const all = store.list();
        target = all.find((s) => s.id.startsWith(args.session ?? ""));
        if (!target) {
          io.stderr.write(`oni: no session matching prefix "${args.session}"\n`);
          return 1;
        }
      } else {
        const all = store.list();
        target = all[0];
        if (!target) {
          io.stderr.write("oni: no sessions to resume\n");
          return 1;
        }
      }
      io.stderr.write(
        `oni: resuming ${target.id.slice(0, 8)} (${target.name}); interactive / print execution is tracked in G12a — running a real turn requires a live provider driver\n`,
      );
      return 2;
    } finally {
      store.close();
    }
  }

  // No args → interactive would start, but that's G22.
  if (argv.length === 0) {
    io.stdout.write(helpText());
    return 0;
  }

  const decision = decideMode({ args, stdoutIsTTY: io.stdoutIsTTY });

  if (decision.mode === "print") {
    return runPrintTurn(args, io, deps, decision.printFormat ?? "text");
  }
  if (decision.mode === "rpc") {
    return runRpcTurn(args, io, deps);
  }

  // Interactive mode still routes to the G22 Ink component layer, which
  // requires a live TTY + keyboard harness we can't drive headlessly. When a
  // driver is provided we can at least print a stub; without one, keep the
  // legacy "not yet implemented" error.
  io.stderr.write(
    `oni: mode "${decision.mode}" needs a TTY session — use -p for one-shot or --mode rpc for protocol mode.\n`,
  );
  return 2;
}

/**
 * Thin wrapper that preserves the original process.exit semantics expected by
 * the `oni` bin.
 */
export async function main(argv: string[]): Promise<void> {
  const code = await run(argv);
  if (code !== 0) process.exit(code);
}

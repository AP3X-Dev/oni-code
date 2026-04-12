import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, listFlagNames } from "./cli-args.js";
import { decideMode } from "./mode-dispatcher.js";
import { runSubcommand } from "./subcommands/index.js";
import { SessionStore } from "./session-store.js";
import { getConfig } from "./config.js";
import { BUILTIN_PROVIDERS, flattenRegistry } from "./providers.js";
import { ToolHost } from "./tool-host.js";
import { registerBuiltinTools } from "./tools/index.js";
import { compileCodingAgentGraph } from "./graph.js";
import { AgentRuntime, wireRpcContext } from "./runtime.js";
import { createRpcHandlers, runRpcServer, type RpcContext, type RpcEvent } from "./modes/rpc.js";
import { OutputGuard } from "./output-guard.js";
import { defaultSkillDirs, loadSkills } from "./skills.js";
import { defaultSettings } from "./defaults.js";
import { withRetry, type RetryEvent, type RetryOptions } from "./retry.js";
import { resolveDriver } from "./driver-resolver.js";
import { AuthStorage, defaultAuthPath } from "./auth-storage.js";
import { makeTimer } from "./timing.js";
import { makeSystemPromptCache } from "./system-prompt-cache.js";
import type { LLMStreamDriver } from "./llm-driver.js";
import type { Settings, Skill } from "./types.js";

/**
 * Load the session context (settings + skills) for a live turn. Settings are
 * the defaults for now — G22a-era SettingsManager load is wired in a later
 * optimizer session. Skills auto-discover from project + global dirs.
 */
async function loadSessionContext(
  cwd: string,
  io: MainIO,
): Promise<{ settings: Settings; skills: Skill[] }> {
  const settings = defaultSettings();
  const loaded = await loadSkills(defaultSkillDirs(cwd));
  for (const w of loaded.warnings) io.stderr.write(`oni: warning: ${w}\n`);
  return { settings, skills: loaded.skills };
}

/**
 * Attempt to resolve a driver at startup when the caller didn't inject one
 * (Item #5). Writes a friendly one-line error to stderr on failure and
 * returns undefined so the caller exits 2. Supply `deps.driver` in tests to
 * bypass this entirely.
 */
async function resolveForStartup(
  args: ReturnType<typeof parseArgs>,
  configRoot: string,
  io: MainIO,
): Promise<LLMStreamDriver | undefined> {
  const cfg = getConfig();
  const auth = new AuthStorage(defaultAuthPath(configRoot));
  const resolveInputs = {
    args: {
      ...(typeof args.provider === "string" ? { provider: args.provider } : {}),
      ...(typeof args.apiKey === "string" ? { apiKey: args.apiKey } : {}),
    },
    providerKeys: cfg.providerKeys,
    auth,
  };
  const result = await resolveDriver(resolveInputs);
  if (!result.ok) {
    io.stderr.write(`oni: ${result.error}\n`);
    return undefined;
  }
  return result.driver;
}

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
  oni <subcommand> [...]          install | remove | update | list | sessions | fork | config

Flags (see PRP §9 for full semantics):
${flags.map((f) => `  ${f}`).join("\n")}

@file                          positional — include file content in first message
`;
}

export type ExitCode = 0 | 1 | 2;

export type MainIO = {
  stdout: NodeJS.WriteStream | { write: (s: string) => void };
  stderr: NodeJS.WriteStream | { write: (s: string) => void };
  stdoutIsTTY: boolean;
};

function defaultIO(): MainIO {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdoutIsTTY: Boolean(process.stdout.isTTY),
  };
}

export type RunDeps = {
  /** Optional driver override (tests pass a MockDriver here; production resolves from auth). */
  driver?: LLMStreamDriver;
  /** Optional stdin stream for rpc mode (tests provide a mock async iterable). */
  stdinLines?: AsyncIterable<string>;
  /** Optional override for cwd + configRoot (tests set to tmp dirs). */
  cwd?: string;
  configRoot?: string;
  /** Optional thread id for the turn; defaults to a random uuid. */
  threadId?: string;
};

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
  const cwd = deps.cwd ?? process.cwd();
  const configRoot = deps.configRoot ?? getConfig().configRoot;

  // Resolve driver when caller didn't inject one (test paths inject; CLI
  // paths fall through). Prints a friendly "No API key configured" to
  // stderr and exits 2 when nothing is available (Item #5).
  const driver = deps.driver ?? (await resolveForStartup(args, configRoot, io));
  if (!driver) return 2;
  const toolHost = new ToolHost();
  const { bashController } = registerBuiltinTools(toolHost, { cwd });

  const dbPath = join(configRoot, "sessions.db");
  const store = new SessionStore(dbPath);
  try {
    const session = store.create({ cwd, model: args.model ?? "mock", firstUserMessage: prompt });
    const threadId = deps.threadId ?? session.id;

    const ctx = await loadSessionContext(cwd, io);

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

    const signalRef: { signal: AbortSignal | undefined } = { signal: undefined };
    // Timer (Item #8). Always instantiated; `enabled` reads ONI_TIMING via
    // getConfig(), so no-op when the env var isn't set.
    const timer = makeTimer({ sink: io.stderr });
    // System-prompt cache (Item #9). Single-turn print mode won't benefit,
    // but wiring is uniform; the cache just stays at 1 miss + 0 hits.
    const systemPromptCache = makeSystemPromptCache();
    const { compiled, checkpointer } = await compileCodingAgentGraph({
      toolHost,
      driver: wrappedDriver,
      cwd,
      configRoot,
      modelName: args.model ?? "mock",
      thinkingLevel: args.thinking ?? "off",
      sessionStore: store,
      threadId,
      dbPath,
      signalRef,
      timer,
      systemPromptCache,
    });
    try {
      const guard = new OutputGuard({ target: io.stdout, jsonLines: format === "json" });
      guardRef = guard;
      if (format === "json") guard.emit({ type: "message_start" });
      const runtime = new AgentRuntime({
        compiled: compiled as unknown as import("./runtime.js").CompiledGraphLike,
        threadId,
        emit: (event: RpcEvent) => {
          if (format === "text") {
            if (event.type === "text_delta" && typeof event.text === "string") {
              io.stdout.write(event.text);
            }
            return;
          }
          guard.emit(event);
        },
        settings: ctx.settings,
        skills: ctx.skills,
        sessionStore: store,
        checkpointer,
        onAbortBash: () => bashController.abortCurrent(),
        signalRef,
        timer,
      });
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
  const cwd = deps.cwd ?? process.cwd();
  const configRoot = deps.configRoot ?? getConfig().configRoot;

  const driver = deps.driver ?? (await resolveForStartup(args, configRoot, io));
  if (!driver) return 2;

  const toolHost = new ToolHost();
  const { bashController } = registerBuiltinTools(toolHost, { cwd });

  const dbPath = join(configRoot, "sessions.db");
  const store = new SessionStore(dbPath);
  try {
    const session = store.create({ cwd, model: "mock" });
    const threadId = deps.threadId ?? session.id;

    const flat = flattenRegistry(BUILTIN_PROVIDERS);
    const ctx: RpcContext = {
      sessionStore: store,
      currentSessionId: session.id,
      modelRegistry: flat,
      autoCompaction: true,
      autoRetry: true,
      currentModel: null,
      currentThinking: "off",
    };
    const sessionCtx = await loadSessionContext(cwd, io);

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

    const signalRef: { signal: AbortSignal | undefined } = { signal: undefined };
    const timer = makeTimer({ sink: io.stderr });
    const systemPromptCache = makeSystemPromptCache();
    const { compiled, checkpointer } = await compileCodingAgentGraph({
      toolHost,
      driver: wrappedDriver,
      cwd,
      configRoot,
      modelName: "mock",
      thinkingLevel: "off",
      sessionStore: store,
      threadId,
      dbPath,
      signalRef,
      timer,
      systemPromptCache,
    });
    try {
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
        signalRef,
        timer,
      });
      wireRpcContext(ctx, runtime);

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

  // --list-models listing (G11 registry).
  if (args.listModels) {
    const records = flattenRegistry(BUILTIN_PROVIDERS);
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

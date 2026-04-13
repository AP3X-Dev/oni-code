import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, listFlagNames } from "./cli-args.js";
import { decideMode } from "./mode-dispatcher.js";
import { runSubcommand } from "./subcommands/index.js";
import { SessionStore } from "./session-store.js";
import { getConfig } from "./config.js";
import { flattenRegistry, readModelsConfig, mergeProviderRegistries } from "./providers.js";
import { ToolHost } from "./tool-host.js";
import { registerBuiltinTools } from "./tools/index.js";
import { createSubagentFactory } from "./subagent/factory.js";
import { compileCodingAgentGraph } from "./graph.js";
import { AgentRuntime, wireRpcContext } from "./runtime.js";
import { createRpcHandlers, runRpcServer, type RpcContext, type RpcEvent } from "./modes/rpc.js";
import { OutputGuard } from "./output-guard.js";
import { defaultSkillDirs, loadSkills } from "./skills.js";
import { SettingsManager } from "./settings.js";
import { withRetry, type RetryEvent, type RetryOptions } from "./retry.js";
// driver-resolver.ts kept for its closed-union SupportedProvider type, still
// used by the legacy `oni login` / auth subcommands. The live-turn path now
// uses `resolveForStartup` directly (registry-aware).
import { AuthStorage, defaultAuthPath } from "./auth-storage.js";
import { DispatchDriver, makeDefaultKeyResolver } from "./drivers/dispatch.js";
import { makeTimer } from "./timing.js";
import { makeSystemPromptCache } from "./system-prompt-cache.js";
import { compact as runCompaction, estimateTokens } from "./compaction.js";
import { createLoopDetector } from "./loop-detector.js";
import { createRollbackLedger } from "./rollback-ledger.js";
import { createBackgroundBashRegistry } from "./tools/background-bash-registry.js";
import { createPermissionManager } from "./permissions/manager.js";
import { createPermissionStorage } from "./permissions/storage.js";
import { parseBashSafety } from "./tools/bash-safety.js";
import { createHooksEngine, runShellCommand as runHookShell } from "./hooks/index.js";
import { tmpdir as tmpdirImport } from "node:os";
import type { LLMStreamDriver } from "./llm-driver.js";
import type { Settings, Skill } from "./types.js";
import type { CodingAgentState } from "./state.js";
import { createSkillRegistry, type SkillRegistry } from "./skills/registry.js";
import { mergeHooksWithSkills } from "./skills/hooks-merge.js";

/**
 * Load the merged provider registry: built-ins + user `models.json` overrides.
 * User entries win on key collision. ENOENT for `models.json` is silent.
 */
async function loadMergedRegistry(configRoot: string) {
  const userRegistry = await readModelsConfig(configRoot).catch(() => undefined);
  return mergeProviderRegistries(userRegistry);
}

/**
 * Derive the initial model to seed a live turn. Precedence:
 *   1. CLI `--model` (may be "provider/id" or a bare alias)
 *   2. settings.default_provider + settings.default_model
 *   3. undefined (caller falls back to "mock" and a real driver will error)
 */
function resolveInitialModel(
  args: ReturnType<typeof parseArgs>,
  settings: Settings,
): { provider?: string; id: string } | undefined {
  if (typeof args.model === "string" && args.model.length > 0) {
    const slash = args.model.indexOf("/");
    if (slash > 0) {
      return { provider: args.model.slice(0, slash), id: args.model.slice(slash + 1) };
    }
    return { id: args.model };
  }
  if (settings.default_model) {
    return {
      ...(settings.default_provider ? { provider: settings.default_provider } : {}),
      id: settings.default_model,
    };
  }
  return undefined;
}

function formatModelName(m: { provider?: string; id: string } | undefined): string | undefined {
  if (!m) return undefined;
  return m.provider ? `${m.provider}/${m.id}` : m.id;
}

/**
 * Load the session context (settings + skills) for a live turn. Reads the
 * real SettingsManager (global + project merge) so system_prompt.override/
 * append, default_provider/default_model, retry, and compaction settings
 * all govern live behavior. Skills auto-discover from project + global dirs.
 */
async function loadSessionContext(
  cwd: string,
  configRoot: string,
  io: MainIO,
): Promise<{ settings: Settings; skills: Skill[] }> {
  const manager = new SettingsManager(cwd, configRoot);
  const loadedSettings = await manager.load();
  for (const e of loadedSettings.errors) io.stderr.write(`oni: settings: ${e}\n`);
  const loaded = await loadSkills(defaultSkillDirs(cwd, configRoot));
  for (const w of loaded.warnings) io.stderr.write(`oni: warning: ${w}\n`);
  return { settings: loadedSettings.values, skills: loaded.skills };
}

/**
 * Extract a provider name from a `provider/model-id` flag value. Returns
 * undefined for bare model ids. Matches the dispatch driver's parsing
 * rule, so `--model openai/gpt-4o` and the dispatch layer agree on which
 * provider should be picked.
 */
function parseProviderFromModelFlag(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0) return undefined;
  return model.slice(0, slash);
}

/**
 * Resolve a `DispatchDriver` for the live turn. Settings + merged registry
 * must already be loaded. Provider fallback priority (highest first):
 *   1. `--model <provider>/<id>` prefix — user explicitly targets a provider
 *   2. `--provider <name>` flag
 *   3. `settings.default_provider`
 *   4. first built-in (`anthropic`)
 *
 * Validates the picked provider exists in the MERGED registry (not just
 * the three built-ins) so `models.json` providers work end-to-end. Keys
 * are resolved via the same cascade DispatchDriver uses lazily for other
 * providers: CLI flag > env > auth.json > registry `apiKey` field.
 *
 * Writes a one-line friendly error to stderr and returns undefined on
 * failure, so the caller exits 2.
 */
async function resolveForStartup(
  args: ReturnType<typeof parseArgs>,
  configRoot: string,
  settings: Settings,
  mergedProviders: Record<string, import("./providers.js").ProviderRegistryEntry>,
  io: MainIO,
): Promise<
  | { driver: LLMStreamDriver; defaultProvider: string }
  | undefined
> {
  const cfg = getConfig();
  const auth = new AuthStorage(defaultAuthPath(configRoot));

  // Provider fallback chain (Item #2 v2).
  const providerArg =
    parseProviderFromModelFlag(args.model) ??
    (typeof args.provider === "string" ? args.provider : undefined) ??
    settings.default_provider ??
    "anthropic";

  const entry = mergedProviders[providerArg];
  if (!entry) {
    const known = Object.keys(mergedProviders).join(", ") || "none";
    io.stderr.write(
      `oni: unknown provider "${providerArg}". Known providers: ${known}.\n`,
    );
    return undefined;
  }

  // Key-lookup cascade shared between startup pre-flight and DispatchDriver
  // lazy resolution. `preferredKeys` seeds CLI `--api-key` for the picked
  // provider; env/auth/registry fallbacks apply uniformly to all providers.
  const preferredKeys: Record<string, string | undefined> = {
    ...(cfg.providerKeys as Record<string, string | undefined>),
  };
  if (typeof args.apiKey === "string" && args.apiKey.length > 0) {
    preferredKeys[providerArg] = args.apiKey;
  }

  const baseResolver = makeDefaultKeyResolver({
    providerKeys: cfg.providerKeys as Record<string, string | undefined>,
    authFetcher: async (providerName) => {
      const record = await auth.get(providerName).catch(() => undefined);
      if (record && record.type === "api_key" && typeof record.key === "string") {
        return record.key;
      }
      return undefined;
    },
  });

  const dispatchKeyResolver: import("./drivers/dispatch.js").ProviderKeyResolver = async (
    providerName,
    entryForKey,
  ) => {
    const fromPreferred = preferredKeys[providerName];
    if (typeof fromPreferred === "string" && fromPreferred.length > 0) return fromPreferred;
    return baseResolver(providerName, entryForKey);
  };

  // Pre-flight: fail fast if the picked provider has no credentials.
  const preflight = await dispatchKeyResolver(providerArg, entry);
  if (!preflight) {
    const envVarName = `${providerArg.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
    io.stderr.write(
      `oni: No API key configured for ${providerArg}. Run \`oni login ${providerArg}\` or set ${envVarName}.\n`,
    );
    return undefined;
  }

  const driver = new DispatchDriver({
    providers: mergedProviders,
    resolveKey: dispatchKeyResolver,
    defaultProvider: providerArg,
  });
  return { driver, defaultProvider: providerArg };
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

  // Load settings + merged provider registry BEFORE driver resolution so
  // settings.default_provider can drive the default, and models.json
  // providers are reachable via DispatchDriver (Item #1 v3).
  const ctx = await loadSessionContext(cwd, configRoot, io);
  const mergedProviders = await loadMergedRegistry(configRoot);

  let driver: LLMStreamDriver;
  if (deps.driver) {
    driver = deps.driver;
  } else {
    const resolved = await resolveForStartup(args, configRoot, ctx.settings, mergedProviders, io);
    if (!resolved) return 2;
    driver = resolved.driver;
  }
  // S08 — when the primary driver is a DispatchDriver, expose it as the
  // compaction node's summary-routing shim. Other drivers (MockDriver, test
  // stubs) skip this wiring — `settings.compaction.summary_model` only
  // activates when a dispatch driver is present.
  const dispatchDriver: { getDriver(m: string): LLMStreamDriver } | undefined =
    driver instanceof DispatchDriver ? driver : undefined;
  const toolHost = new ToolHost();
  // S02 — rollback ledger shared between the edit/write tools (which snapshot
  // pre-images on every mutation) and the tool-executor (which replays on a
  // failing test_command). Per-runtime; subagent runtimes will construct
  // their own in S12.
  const rollbackLedger = createRollbackLedger({
    maxBytesPerFile: ctx.settings.edit?.max_ledger_bytes_per_file,
  });
  // S04 — background bash task registry. Created here so the `bash` tool
  // handler (registered below) and the AgentRuntime share the same instance.
  // `emit` is late-bound via a mutable holder so events fire through the
  // runtime-level emit callback once AgentRuntime is constructed.
  const bashEventEmitter: { emit: (event: string, payload: Record<string, unknown>) => void } = {
    emit: () => {
      /* no-op until runtime is wired */
    },
  };
  const bashRegistry = createBackgroundBashRegistry({
    maxOutputBytes: ctx.settings.bash?.max_output_bytes ?? 256 * 1024,
    tempDir: tmpdirImport(),
    finishedRetentionSec: ctx.settings.bash?.finished_task_retention_sec ?? 600,
    preserveTempOnKill: ctx.settings.bash?.preserve_temp_on_kill ?? false,
    killGraceMs: ctx.settings.bash?.kill_grace_ms ?? 2000,
    emit: (event, payload) => bashEventEmitter.emit(event, payload),
  });
  // S07 — skill registry. Constructed before tool registration so the
  // Skill tool can be registered alongside built-ins. Reloaded immediately
  // to populate the first turn's active set.
  const printSkillEmitHolder: { emit: (e: string, p: Record<string, unknown>) => void } = {
    emit: () => {
      /* late-bound to runtime emit */
    },
  };
  const printSkillRegistry: SkillRegistry = createSkillRegistry({
    configRoot,
    cwd,
    ...(ctx.settings.skill_settings?.bundled_dir
      ? { bundledDir: ctx.settings.skill_settings.bundled_dir }
      : {}),
    emit: (event, payload) => printSkillEmitHolder.emit(event, payload),
  });
  await printSkillRegistry.reload(cwd);

  // S05 — permissions. Per-runtime manager + storage; awaitPrompt + emit
  // are late-bound to the runtime via closures.
  const permissionStorage = createPermissionStorage(join(cwd, ".oni", "permissions.json"));
  const initialLocalRules = await permissionStorage.load();
  const permissionEventHolder: {
    emit: (event: string, payload: Record<string, unknown>) => void;
    awaitPrompt: (
      id: string,
      c: import("./types.js").EvaluationContext,
      ms: number,
    ) => Promise<import("./types.js").PermissionDecision>;
  } = {
    emit: () => {
      /* late-bound */
    },
    awaitPrompt: async () => ({
      effect: "deny",
      reason: "runtime-not-ready",
      source: "prompt",
    }),
  };
  const permissionManager = createPermissionManager({
    getSettings: () => ctx.settings,
    writeLocalRule: (r) => permissionStorage.append(r),
    removeLocalRule: (id) => permissionStorage.remove(id),
    readLocalRules: () => initialLocalRules,
    emit: (event, payload) => permissionEventHolder.emit(event, payload),
    registerPendingPrompt: (id, c, ms) => permissionEventHolder.awaitPrompt(id, c, ms),
    bashSafety: (cmd, mode, custom) => parseBashSafety(cmd, mode, custom),
  });

  // S06 + S07 + S10 — late-bound runtime reference. Declared before
  // `registerBuiltinTools` so plan-mode tools (S10) can capture it at
  // registration time.
  const printRuntimeRef: { runtime: AgentRuntime | null } = { runtime: null };

  const { bashController } = registerBuiltinTools(toolHost, {
    cwd,
    rollbackLedger,
    bashRegistry,
    skillRegistry: printSkillRegistry,
    skillsGetSettings: () => ctx.settings,
    skillsEmitDirect: (event, payload) => permissionEventHolder.emit(event, payload),
    // S10 — plan-mode tools (late-bound runtime accessor).
    planModeRuntime: () => printRuntimeRef.runtime,
    planModeGetSettings: () => ctx.settings,
    // S11 — task-tracking tools reuse the same late-bound runtime accessor.
    tasksRuntime: () => printRuntimeRef.runtime,
    tasksGetSettings: () => ctx.settings,
    // S12-minimal — SpawnSubagent + AbortSubagent tools (late-bound).
    subagentRuntime: () => printRuntimeRef.runtime,
    subagentGetSettings: () => ctx.settings,
  });

  // S06 + S07 — hooks engine. getSettings composes base settings with
  // active-skill hook declarations so HooksEngine needs no change. The
  // agent_role read at dispatch time comes from the runtime (late-bound).
  const hooksEngine = createHooksEngine({
    getSettings: () =>
      mergeHooksWithSkills(ctx.settings, printSkillRegistry, {
        cwd: printRuntimeRef.runtime?.cwd ?? cwd,
        agent_role: printRuntimeRef.runtime?.agentRole ?? "root",
      }),
    emit: (event, payload) => permissionEventHolder.emit(event, payload),
    emitDirect: (event, payload) => permissionEventHolder.emit(event, payload),
    runShellCommand: runHookShell,
  });

  const dbPath = join(configRoot, "sessions.db");
  const store = new SessionStore(dbPath);
  try {
    const initialModel = resolveInitialModel(args, ctx.settings);
    const modelName = formatModelName(initialModel) ?? "mock";

    const session = store.create({ cwd, model: modelName, firstUserMessage: prompt });
    const threadId = deps.threadId ?? session.id;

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
    // S01 — per-runtime divergence detector. Lives on the runtime (and is
    // shared with the graph), so subagent runtimes (S12) get their own
    // window and can't cross-contaminate the parent's.
    const loopDetector = createLoopDetector({
      windowSize: ctx.settings.loop.dedup_window,
      repeatThreshold: 3,
      readOnlyTools: new Set(ctx.settings.loop.read_only_tools),
    });
    const { compiled, checkpointer } = await compileCodingAgentGraph({
      toolHost,
      driver: wrappedDriver,
      cwd,
      configRoot,
      modelName,
      thinkingLevel: args.thinking ?? ctx.settings.default_thinking_level ?? "off",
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
  const cwd = deps.cwd ?? process.cwd();
  const configRoot = deps.configRoot ?? getConfig().configRoot;

  // Load settings + merged registry BEFORE driver resolution (Item #1 v3).
  const sessionCtx = await loadSessionContext(cwd, configRoot, io);
  const mergedProviders = await loadMergedRegistry(configRoot);

  let driver: LLMStreamDriver;
  if (deps.driver) {
    driver = deps.driver;
  } else {
    const resolved = await resolveForStartup(args, configRoot, sessionCtx.settings, mergedProviders, io);
    if (!resolved) return 2;
    driver = resolved.driver;
  }
  // S08 — capture dispatch driver for summary_model routing (only applies
  // when the primary driver is a real DispatchDriver; mock drivers skip).
  const dispatchDriver: { getDriver(m: string): LLMStreamDriver } | undefined =
    driver instanceof DispatchDriver ? driver : undefined;

  const toolHost = new ToolHost();
  // S02 — rollback ledger shared between the edit/write tools (which snapshot
  // pre-images on every mutation) and the tool-executor (which replays on a
  // failing test_command). Per-runtime; subagent runtimes will construct
  // their own in S12.
  const rollbackLedger = createRollbackLedger({
    maxBytesPerFile: sessionCtx.settings.edit?.max_ledger_bytes_per_file,
  });
  // S04 — background bash task registry; same pattern as print mode.
  const rpcBashEventEmitter: { emit: (event: string, payload: Record<string, unknown>) => void } = {
    emit: () => {
      /* late-bound to ctx.emitEvent */
    },
  };
  const bashRegistry = createBackgroundBashRegistry({
    maxOutputBytes: sessionCtx.settings.bash?.max_output_bytes ?? 256 * 1024,
    tempDir: tmpdirImport(),
    finishedRetentionSec: sessionCtx.settings.bash?.finished_task_retention_sec ?? 600,
    preserveTempOnKill: sessionCtx.settings.bash?.preserve_temp_on_kill ?? false,
    killGraceMs: sessionCtx.settings.bash?.kill_grace_ms ?? 2000,
    emit: (event, payload) => rpcBashEventEmitter.emit(event, payload),
  });
  // S07 — skill registry for RPC mode. Same construction pattern as print.
  const rpcSkillEmitHolder: { emit: (e: string, p: Record<string, unknown>) => void } = {
    emit: () => {
      /* late-bound to ctx.emitEvent */
    },
  };
  const rpcSkillRegistry: SkillRegistry = createSkillRegistry({
    configRoot,
    cwd,
    ...(sessionCtx.settings.skill_settings?.bundled_dir
      ? { bundledDir: sessionCtx.settings.skill_settings.bundled_dir }
      : {}),
    emit: (event, payload) => rpcSkillEmitHolder.emit(event, payload),
  });
  await rpcSkillRegistry.reload(cwd);

  // S06 + S07 + S10 — late-bound runtime reference. Declared before
  // `registerBuiltinTools` so plan-mode tools (S10) can capture it.
  const rpcRuntimeRef: { runtime: AgentRuntime | null } = { runtime: null };

  const { bashController } = registerBuiltinTools(toolHost, {
    cwd,
    rollbackLedger,
    bashRegistry,
    skillRegistry: rpcSkillRegistry,
    skillsGetSettings: () => sessionCtx.settings,
    skillsEmitDirect: (event, payload) => permissionEventHolder.emit(event, payload),
    // S10 — plan-mode tools.
    planModeRuntime: () => rpcRuntimeRef.runtime,
    planModeGetSettings: () => sessionCtx.settings,
    // S11 — task tools.
    tasksRuntime: () => rpcRuntimeRef.runtime,
    tasksGetSettings: () => sessionCtx.settings,
    // S12-minimal — SpawnSubagent + AbortSubagent tools.
    subagentRuntime: () => rpcRuntimeRef.runtime,
    subagentGetSettings: () => sessionCtx.settings,
  });

  // S05 — permissions. Same pattern as print mode.
  const permissionStorage = createPermissionStorage(join(cwd, ".oni", "permissions.json"));
  const initialLocalRules = await permissionStorage.load();
  const permissionEventHolder: {
    emit: (event: string, payload: Record<string, unknown>) => void;
    awaitPrompt: (
      id: string,
      c: import("./types.js").EvaluationContext,
      ms: number,
    ) => Promise<import("./types.js").PermissionDecision>;
  } = {
    emit: () => {
      /* late-bound */
    },
    awaitPrompt: async () => ({
      effect: "deny",
      reason: "runtime-not-ready",
      source: "prompt",
    }),
  };
  const permissionManager = createPermissionManager({
    getSettings: () => sessionCtx.settings,
    writeLocalRule: (r) => permissionStorage.append(r),
    removeLocalRule: (id) => permissionStorage.remove(id),
    readLocalRules: () => initialLocalRules,
    emit: (event, payload) => permissionEventHolder.emit(event, payload),
    registerPendingPrompt: (id, c, ms) => permissionEventHolder.awaitPrompt(id, c, ms),
    bashSafety: (cmd, mode, custom) => parseBashSafety(cmd, mode, custom),
  });

  // S06 + S07 — hooks engine for RPC mode. Skill-aware getSettings thunk.
  // (rpcRuntimeRef declared above for S10 plan-mode tool registration.)
  const hooksEngine = createHooksEngine({
    getSettings: () =>
      mergeHooksWithSkills(sessionCtx.settings, rpcSkillRegistry, {
        cwd: rpcRuntimeRef.runtime?.cwd ?? cwd,
        agent_role: rpcRuntimeRef.runtime?.agentRole ?? "root",
      }),
    emit: (event, payload) => permissionEventHolder.emit(event, payload),
    emitDirect: (event, payload) => permissionEventHolder.emit(event, payload),
    runShellCommand: runHookShell,
  });

  const dbPath = join(configRoot, "sessions.db");
  const store = new SessionStore(dbPath);
  try {
    const initialModel = resolveInitialModel(args, sessionCtx.settings);
    const initialThinking =
      args.thinking ?? sessionCtx.settings.default_thinking_level ?? "off";

    const session = store.create({
      cwd,
      model: formatModelName(initialModel) ?? "mock",
    });
    const threadId = deps.threadId ?? session.id;

    const flat = flattenRegistry(mergedProviders);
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

    const signalRef: { signal: AbortSignal | undefined } = { signal: undefined };
    const timer = makeTimer({ sink: io.stderr });
    const systemPromptCache = makeSystemPromptCache();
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
    // S01 — per-runtime divergence detector. See print-mode wiring above.
    const loopDetector = createLoopDetector({
      windowSize: sessionCtx.settings.loop.dedup_window,
      repeatThreshold: 3,
      readOnlyTools: new Set(sessionCtx.settings.loop.read_only_tools),
    });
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

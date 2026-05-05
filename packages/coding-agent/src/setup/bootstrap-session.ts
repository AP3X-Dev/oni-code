/**
 * Shared bootstrap for live-turn entry points (`runPrintTurn`,
 * `runRpcTurn`). Before this module existed, both callers in `main.ts`
 * duplicated: settings+skills load, merged-provider-registry load,
 * driver resolution (with `deps.driver` test-override), dispatchDriver
 * detection, agent-stack construction, SessionStore open, initial-model
 * derivation, session-row creation, signalRef/timer/systemPromptCache
 * construction, and loop-detector construction. That duplication was
 * called out by the Apr-2026 external reviewer (finding #4) as a
 * drift-risk source.
 *
 * Things that intentionally stay in the callers:
 *
 * - `compileCodingAgentGraph` wiring (print uses the skill-registry +
 *   static model name; rpc uses `getThreadId`/`getContextWindow`/
 *   `getAutoCompaction` thunks — different compile-time surface).
 * - `withRetry` wrapping (print forwards to stderr or OutputGuard
 *   directly; rpc forwards via `ctx.emitEvent` with a live
 *   `shouldRetry` thunk that reads `ctx.autoRetry`).
 * - `new AgentRuntime(...)` construction (emit routing + onCompact +
 *   thread-id-change + model/thinking thunks are all mode-specific).
 * - The I/O loop itself (prompt+guard close in print; `runRpcServer`
 *   over stdin in rpc).
 *
 * The bootstrap owns exactly what is behaviourally identical across
 * modes. Adding a new invariant dep (say, a shared metrics sink) now
 * lands in one place; the two callers pick it up automatically.
 */

import { join } from "node:path";
import { parseArgs } from "../cli-args.js";
import { getConfig } from "../config.js";
import {
  flattenRegistry,
  providerRequiresApiKey,
  readModelsConfig,
  mergeProviderRegistries,
  type ProviderRegistryEntry,
} from "../providers.js";
import { SessionStore } from "../session-store.js";
import type { SessionMeta } from "../types.js";
import { SettingsManager } from "../settings.js";
import { defaultSkillDirs, loadSkills } from "../skills.js";
import { AuthStorage, defaultAuthPath } from "../auth-storage.js";
import { DispatchDriver, makeDefaultKeyResolver } from "../drivers/dispatch.js";
import { makeTimer } from "../timing.js";
type Timer = ReturnType<typeof makeTimer>;
import {
  makeSystemPromptCache,
  type SystemPromptCache,
} from "../system-prompt-cache.js";
import { createLoopDetector, type LoopDetector } from "../loop-detector.js";
import { buildAgentStack, type AgentStack } from "./agent-stack.js";
import type { LLMStreamDriver } from "../llm-driver.js";
import type { Settings, Skill, ThinkingLevel } from "../types.js";

export type ExitCode = 0 | 1 | 2;

export type MainIO = {
  stdout: NodeJS.WriteStream | { write: (s: string) => void };
  stderr: NodeJS.WriteStream | { write: (s: string) => void };
  stdoutIsTTY: boolean;
};

export type RunDeps = {
  /** Optional driver override (tests pass a MockDriver here). */
  driver?: LLMStreamDriver;
  /** Optional stdin stream for rpc mode (tests provide a mock async iterable). */
  stdinLines?: AsyncIterable<string>;
  /** Optional override for cwd + configRoot (tests set to tmp dirs). */
  cwd?: string;
  configRoot?: string;
  /** Optional thread id for the turn; defaults to session.id at create time. */
  threadId?: string;
};

export async function loadMergedRegistry(
  configRoot: string,
): Promise<Record<string, ProviderRegistryEntry>> {
  const userRegistry = await readModelsConfig(configRoot).catch(() => undefined);
  return mergeProviderRegistries(userRegistry);
}

export function resolveInitialModel(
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

export function formatModelName(
  m: { provider?: string; id: string } | undefined,
): string | undefined {
  if (!m) return undefined;
  return m.provider ? `${m.provider}/${m.id}` : m.id;
}

export async function loadSessionContext(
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

function parseProviderFromModelFlag(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0) return undefined;
  return model.slice(0, slash);
}

export async function resolveForStartup(
  args: ReturnType<typeof parseArgs>,
  configRoot: string,
  settings: Settings,
  mergedProviders: Record<string, ProviderRegistryEntry>,
  io: MainIO,
): Promise<{ driver: LLMStreamDriver; defaultProvider: string } | undefined> {
  const cfg = getConfig();
  const auth = new AuthStorage(defaultAuthPath(configRoot));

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
    // Opt-8 Item #18 — gate shell-backed credentials on explicit opt-in.
    allowShellCredentials: settings.providers?.allow_shell_credentials === true,
  });

  const dispatchKeyResolver: import("../drivers/dispatch.js").ProviderKeyResolver = async (
    providerName,
    entryForKey,
  ) => {
    const fromPreferred = preferredKeys[providerName];
    if (typeof fromPreferred === "string" && fromPreferred.length > 0) return fromPreferred;
    return baseResolver(providerName, entryForKey);
  };

  const preflight = providerRequiresApiKey(entry)
    ? await dispatchKeyResolver(providerArg, entry)
    : "subscription";
  if (providerRequiresApiKey(entry) && !preflight) {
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

export type DispatchDriverShim =
  | { getDriver(m: string): LLMStreamDriver }
  | undefined;

export interface BootstrappedSession {
  cwd: string;
  configRoot: string;
  sessionCtx: { settings: Settings; skills: Skill[] };
  mergedProviders: Record<string, ProviderRegistryEntry>;
  /** Flattened registry — handy for RPC's seeded-model derivation. */
  flatRegistry: ReturnType<typeof flattenRegistry>;
  driver: LLMStreamDriver;
  dispatchDriver: DispatchDriverShim;
  stack: AgentStack;
  store: SessionStore;
  dbPath: string;
  initialModel: { provider?: string; id: string } | undefined;
  modelName: string;
  initialThinking: ThinkingLevel;
  session: SessionMeta;
  threadId: string;
  signalRef: { signal: AbortSignal | undefined };
  timer: Timer;
  systemPromptCache: SystemPromptCache;
  loopDetector: LoopDetector;
}

export interface BootstrapSessionOpts {
  args: ReturnType<typeof parseArgs>;
  io: MainIO;
  deps: RunDeps;
  /**
   * Seed passed to `SessionStore.create()` — print mode feeds its prompt
   * so the session row's first user message is set; rpc mode leaves
   * undefined because the user message arrives over the stdin loop.
   */
  firstUserMessage?: string;
}

/**
 * Bootstrap a live-turn session. Returns a fully-populated bundle on
 * success, or `{ exitCode }` if driver resolution fails (caller exits
 * with the returned code, typically `2`).
 *
 * The caller owns the returned `SessionStore` lifetime — wrap subsequent
 * work in `try { ... } finally { result.store.close(); }` to mirror the
 * pre-extraction behaviour.
 */
export async function bootstrapSession(
  opts: BootstrapSessionOpts,
): Promise<BootstrappedSession | { exitCode: ExitCode }> {
  const { args, io, deps } = opts;
  const cwd = deps.cwd ?? process.cwd();
  const configRoot = deps.configRoot ?? getConfig().configRoot;

  const sessionCtx = await loadSessionContext(cwd, configRoot, io);
  const mergedProviders = await loadMergedRegistry(configRoot);

  let driver: LLMStreamDriver;
  if (deps.driver) {
    driver = deps.driver;
  } else {
    const resolved = await resolveForStartup(
      args,
      configRoot,
      sessionCtx.settings,
      mergedProviders,
      io,
    );
    if (!resolved) return { exitCode: 2 };
    driver = resolved.driver;
  }

  const dispatchDriver: DispatchDriverShim =
    driver instanceof DispatchDriver ? driver : undefined;

  const stack = await buildAgentStack({
    cwd,
    configRoot,
    getSettings: () => sessionCtx.settings,
  });

  const dbPath = join(configRoot, "sessions.db");
  const store = new SessionStore(dbPath);

  const initialModel = resolveInitialModel(args, sessionCtx.settings);
  const modelName = formatModelName(initialModel) ?? "mock";
  const initialThinking: ThinkingLevel =
    args.thinking ?? sessionCtx.settings.default_thinking_level ?? "off";

  const session = store.create({
    cwd,
    model: modelName,
    ...(opts.firstUserMessage !== undefined ? { firstUserMessage: opts.firstUserMessage } : {}),
  });
  const threadId = deps.threadId ?? session.id;

  const signalRef: { signal: AbortSignal | undefined } = { signal: undefined };
  const timer = makeTimer({ sink: io.stderr });
  const systemPromptCache = makeSystemPromptCache();
  const loopDetector = createLoopDetector({
    windowSize: sessionCtx.settings.loop.dedup_window,
    repeatThreshold: 3,
    readOnlyTools: new Set(sessionCtx.settings.loop.read_only_tools),
  });

  return {
    cwd,
    configRoot,
    sessionCtx,
    mergedProviders,
    flatRegistry: flattenRegistry(mergedProviders),
    driver,
    dispatchDriver,
    stack,
    store,
    dbPath,
    initialModel,
    modelName,
    initialThinking,
    session,
    threadId,
    signalRef,
    timer,
    systemPromptCache,
    loopDetector,
  };
}

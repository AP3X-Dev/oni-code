import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "../cli-args.js";
import { getConfig } from "../config.js";
import { withRetry } from "../retry.js";
import { createSubagentFactory } from "../subagent/factory.js";
import { createLoopDetector } from "../loop-detector.js";
import { makeSystemPromptCache } from "../system-prompt-cache.js";
import { makeTimer } from "../timing.js";
import { compileCodingAgentGraph } from "../graph.js";
import { AgentRuntime, type CompiledGraphLike } from "../runtime.js";
import { SessionStore } from "../session-store.js";
import {
  formatModelName,
  loadMergedRegistry,
  loadSessionContext,
  resolveForStartup,
  resolveInitialModel,
  type MainIO,
  type RunDeps,
} from "../setup/bootstrap-session.js";
import { buildAgentStack } from "../setup/agent-stack.js";
import {
  createHttpServer,
  type HttpServerHandle,
  type HttpServerPromptingRuntime,
  type HttpRuntimeFactoryArgs,
} from "./server.js";
import { SessionPool } from "./session-pool.js";
import { DefaultStorageHealth } from "./storage-health.js";
import type { RpcEvent } from "../modes/rpc.js";
import type { ThinkingLevel } from "../types.js";
import type { LLMStreamDriver } from "../llm-driver.js";
import { CodexExecDriver } from "../drivers/codex-exec.js";

export interface LocalServerOptions {
  host?: string;
  port?: number;
  apiKey?: string;
  corsOrigins?: readonly string[];
  provider?: string;
  model?: string;
  thinking?: ThinkingLevel;
  cwd?: string;
  configRoot?: string;
  io?: MainIO;
  deps?: RunDeps;
}

export interface LocalServerHandle {
  server: HttpServerHandle;
  apiKey: string;
  host: string;
  port: number;
  stop(): Promise<void>;
}

class LocalHttpRuntime implements HttpServerPromptingRuntime {
  constructor(
    private readonly runtime: AgentRuntime,
    private readonly closeCheckpointer: () => void,
  ) {}

  get isInFlight(): boolean {
    return this.runtime.isInFlight;
  }

  prompt(args: { text: string }): Promise<unknown> {
    return this.runtime.prompt(args);
  }

  followUpMsg(text: string): void {
    this.runtime.followUpMsg(text);
  }

  abort(): void {
    this.runtime.abort();
  }

  async destroy(): Promise<void> {
    try {
      await this.runtime.destroy();
    } finally {
      this.closeCheckpointer();
    }
  }
}

export async function startLocalServer(options: LocalServerOptions = {}): Promise<LocalServerHandle> {
  const cwd = options.cwd ?? options.deps?.cwd ?? process.cwd();
  const cfg = getConfig();
  const configRoot = options.configRoot ?? options.deps?.configRoot ?? cfg.configRoot;
  const io = options.io ?? {
    stdout: process.stdout,
    stderr: process.stderr,
    stdoutIsTTY: Boolean(process.stdout.isTTY),
  };
  const provider = options.provider ?? "codex";
  const model = options.model ?? "codex/default";
  const args = parseArgs([
    "--provider",
    provider,
    "--model",
    model,
    ...(options.thinking ? ["--thinking", options.thinking] : []),
  ]);

  const sessionCtx = await loadSessionContext(cwd, configRoot, io);
  const mergedProviders = await loadMergedRegistry(configRoot);
  const resolved = options.deps?.driver
    ? { driver: options.deps.driver, defaultProvider: provider }
    : await resolveForStartup(args, configRoot, sessionCtx.settings, mergedProviders, io);
  if (!resolved) {
    throw new Error(`could not resolve provider "${provider}"`);
  }

  const rawDriver = resolved.driver;
  const wrappedDriver = provider === "codex"
    ? rawDriver
    : withRetry(rawDriver, {
        enabled: sessionCtx.settings.retry.enabled,
        maxRetries: sessionCtx.settings.retry.max_retries,
        baseDelayMs: sessionCtx.settings.retry.base_delay_ms,
        maxDelayMs: sessionCtx.settings.retry.max_delay_ms,
        onEvent: () => {},
      });
  const maybeDispatch = rawDriver as typeof rawDriver & {
    getDriver?: (modelName: string) => LLMStreamDriver;
  };
  const dispatchDriver: { getDriver(modelName: string): LLMStreamDriver } | undefined =
    provider !== "codex" && typeof maybeDispatch.getDriver === "function"
      ? { getDriver: (modelName) => maybeDispatch.getDriver!(modelName) }
      : undefined;

  const initialModel = resolveInitialModel(args, sessionCtx.settings);
  const modelName = formatModelName(initialModel) ?? model;
  const initialThinking: ThinkingLevel =
    args.thinking ?? sessionCtx.settings.default_thinking_level ?? "off";
  const dbPath = join(configRoot, "sessions.db");
  const store = new SessionStore(dbPath);
  const storageHealth = new DefaultStorageHealth();
  const pool = new SessionPool<LocalHttpRuntime>({ capacity: 16, bufferSize: 512 });

  async function runtimeFactory(factoryArgs: HttpRuntimeFactoryArgs): Promise<LocalHttpRuntime> {
    const runtimeCwd = resolve(factoryArgs.cwd ?? cwd);
    await mkdir(runtimeCwd, { recursive: true });
    const runtimeDriver = provider === "codex" && !options.deps?.driver
      ? new CodexExecDriver({ cwd: runtimeCwd, sandbox: "workspace-write" })
      : wrappedDriver;
    if (!store.get(factoryArgs.session_id)) {
      store.create({
        id: factoryArgs.session_id,
        cwd: runtimeCwd,
        model: modelName,
      });
    }

    const stack = await buildAgentStack({
      cwd: runtimeCwd,
      configRoot,
      getSettings: () => sessionCtx.settings,
    });
    const {
      toolHost,
      rollbackLedger,
      bashRegistry,
      bashEventEmitter,
      skillRegistry,
      skillEmitHolder,
      permissionEventHolder,
      permissionManager,
      hooksEngine,
      bashController,
      runtimeRef,
    } = stack;

    const threadIdState = { current: factoryArgs.session_id };
    const signalRef: { signal: AbortSignal | undefined } = { signal: undefined };
    const timer = makeTimer({ sink: io.stderr });
    const systemPromptCache = makeSystemPromptCache();
    const loopDetector = createLoopDetector({
      windowSize: sessionCtx.settings.loop.dedup_window,
      repeatThreshold: 3,
      readOnlyTools: new Set(sessionCtx.settings.loop.read_only_tools),
    });
    const getContextWindow = (): number | undefined => {
      const slash = modelName.indexOf("/");
      const providerName = slash > 0 ? modelName.slice(0, slash) : provider;
      const modelId = slash > 0 ? modelName.slice(slash + 1) : modelName;
      return mergedProviders[providerName]?.models.find((m) => m.id === modelId)?.contextWindow;
    };

    const { compiled, checkpointer } = await compileCodingAgentGraph({
      toolHost,
      driver: runtimeDriver,
      cwd: runtimeCwd,
      configRoot,
      modelName,
      thinkingLevel: initialThinking,
      sessionStore: store,
      threadId: factoryArgs.session_id,
      dbPath,
      signalRef,
      timer,
      systemPromptCache,
      getThreadId: () => threadIdState.current,
      getAutoCompaction: () => true,
      getContextWindow,
      loopDetector,
      rollbackLedger,
      bashController,
      permissionManager,
      awaitPrompt: (id, c, ms) => permissionEventHolder.awaitPrompt(id, c, ms),
      emitDirect: (event, payload) => permissionEventHolder.emit(event, payload),
      hooksEngine,
      skillRegistry,
      getRuntimeCwd: () => runtimeRef.runtime?.cwd ?? runtimeCwd,
      emitCheckpoint: (info) => runtimeRef.runtime?.emitCheckpoint(info),
      ...(dispatchDriver ? { dispatchDriver } : {}),
      readFile: async (path) => {
        try {
          return await readFile(path);
        } catch {
          return null;
        }
      },
      storageHealth,
    });

    const emit = (event: RpcEvent): void => {
      factoryArgs.onEvent(event);
    };
    bashEventEmitter.emit = (event, payload) => {
      emit({ type: event, ...(payload as Record<string, unknown>) });
    };

    const runtime = new AgentRuntime({
      compiled: compiled as unknown as CompiledGraphLike,
      threadId: factoryArgs.session_id,
      emit,
      settings: sessionCtx.settings,
      skills: sessionCtx.skills,
      sessionStore: store,
      checkpointer,
      getModel: () => modelName,
      getThinking: () => initialThinking,
      onAbortBash: () => bashController.abortCurrent(),
      onThreadIdChange: (nextThreadId) => {
        threadIdState.current = nextThreadId;
      },
      signalRef,
      timer,
      loopDetector,
      rollbackLedger,
      cwd: runtimeCwd,
      bashRegistry,
      hooksEngine,
      skillRegistry,
      systemPromptCache,
      toolHost,
      permissionManager,
      storageHealth,
      subagentFactory: createSubagentFactory({
        cwd: runtimeCwd,
        configRoot,
        dbPath,
        parentToolHost: toolHost,
        parentPermissionManager: permissionManager,
        parentHooksEngine: hooksEngine,
        driver: runtimeDriver,
        ...(dispatchDriver ? { dispatchDriver } : {}),
        sessionStore: store,
      }),
      listParentTools: () => toolHost.list(),
    });
    runtimeRef.runtime = runtime;
    skillEmitHolder.emit = (event, payload) => emit({ type: event, ...payload });
    permissionEventHolder.awaitPrompt = (id, c, ms) => runtime.awaitPrompt(id, c, ms);
    permissionEventHolder.emit = (event, payload) => emit({ type: event, ...payload });

    return new LocalHttpRuntime(runtime, () => checkpointer.close());
  }

  const apiKey = options.apiKey ?? cfg.httpApiKey ?? "oni-local-dev";
  const server = createHttpServer<LocalHttpRuntime>({
    runtimeFactory,
    pool,
    apiKeys: [{ key: apiKey, scope: "own" }],
    corsOrigins: options.corsOrigins ?? ["*"],
    ownershipStore: store.ownershipStore(),
    storageHealth,
  });
  const bound = await server.start(options.port ?? 8787, options.host ?? "127.0.0.1");

  return {
    server,
    apiKey,
    host: bound.host,
    port: bound.port,
    async stop() {
      await server.stop();
      store.close();
    },
  };
}

export function randomLocalApiKey(): string {
  return `oni-${randomBytes(18).toString("base64url")}`;
}

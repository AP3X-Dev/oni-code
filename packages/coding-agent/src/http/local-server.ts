import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
  type HttpExtraRouteContext,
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
  apiKeySource: "explicit" | "env" | "generated";
  host: string;
  port: number;
  stop(): Promise<void>;
}

export interface Ag3ntProjectRecord {
  id: string;
  name: string;
  previewPath: string | null;
  hasIndex: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Ag3ntRunResult {
  runId: string;
  route: "answer" | "open_project" | "update_project" | "create_direct" | "plan_then_build" | "local_task";
  action: "open_project" | "created_project" | "updated_project" | "planned_project" | "answered" | "local_task";
  projectId: string | null;
  projectName: string | null;
  previewPath: string;
  planningUsed: boolean;
  summary: string;
}

const DEFAULT_AG3NT_WORKSPACE = "AG3NT UI/projects";
const AG3NT_PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const AG3NT_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const AG3NT_ACTIONS = new Set<Ag3ntRunResult["action"]>([
  "open_project",
  "created_project",
  "updated_project",
  "planned_project",
  "answered",
  "local_task",
]);
const AG3NT_ROUTES = new Set<Ag3ntRunResult["route"]>([
  "answer",
  "open_project",
  "update_project",
  "create_direct",
  "plan_then_build",
  "local_task",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveAg3ntWorkspace(cwd: string, workspace: string | null): string {
  const value = workspace?.trim() || DEFAULT_AG3NT_WORKSPACE;
  return resolve(cwd, value);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const s = await stat(path);
    return s.isFile();
  } catch {
    return false;
  }
}

async function readProjectDisplayName(projectDir: string, id: string): Promise<string> {
  try {
    const plan = JSON.parse(await readFile(join(projectDir, "PROJECT_PLAN.json"), "utf8")) as unknown;
    if (isRecord(plan) && typeof plan.name === "string" && plan.name.trim()) {
      return plan.name.trim();
    }
  } catch {
    /* fall through */
  }
  try {
    const html = await readFile(join(projectDir, "index.html"), "utf8");
    const title = /<title>\s*([^<]+?)\s*<\/title>/i.exec(html)?.[1]?.trim();
    if (title) return title;
  } catch {
    /* fall through */
  }
  try {
    const readme = await readFile(join(projectDir, "README.md"), "utf8");
    const heading = /^#\s+(.+)$/m.exec(readme)?.[1]?.trim();
    if (heading) return heading;
  } catch {
    /* fall through */
  }
  return id;
}

export async function listAg3ntProjects(cwd: string, workspace: string | null): Promise<Ag3ntProjectRecord[]> {
  const workspaceRoot = resolveAg3ntWorkspace(cwd, workspace);
  await mkdir(workspaceRoot, { recursive: true });
  const entries = await readdir(workspaceRoot, { withFileTypes: true });
  const projects: Ag3ntProjectRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === ".ag3nt" || !AG3NT_PROJECT_ID_RE.test(entry.name)) {
      continue;
    }
    const projectDir = join(workspaceRoot, entry.name);
    const s = await stat(projectDir);
    const hasIndex = await fileExists(join(projectDir, "index.html"));
    projects.push({
      id: entry.name,
      name: await readProjectDisplayName(projectDir, entry.name),
      previewPath: hasIndex ? "index.html" : null,
      hasIndex,
      createdAt: s.birthtime.toISOString(),
      updatedAt: s.mtime.toISOString(),
    });
  }
  return projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}

function resultPath(cwd: string, workspace: string | null, runId: string): string {
  return join(resolveAg3ntWorkspace(cwd, workspace), ".ag3nt", "results", `${runId}.json`);
}

function normalizeProjectId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null" || !AG3NT_PROJECT_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function normalizePreviewPath(value: unknown): string {
  if (typeof value !== "string") return "index.html";
  const trimmed = value.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("..")) return "index.html";
  return trimmed;
}

function routeFromAction(action: Ag3ntRunResult["action"]): Ag3ntRunResult["route"] {
  if (action === "created_project") return "create_direct";
  if (action === "updated_project") return "update_project";
  if (action === "planned_project") return "plan_then_build";
  if (action === "answered") return "answer";
  return action;
}

function normalizeAg3ntResult(value: unknown, expectedRunId?: string): Ag3ntRunResult | null {
  if (!isRecord(value)) return null;
  const rawRunId = typeof value.runId === "string"
    ? value.runId
    : typeof value.run_id === "string"
      ? value.run_id
      : "";
  const runId = rawRunId.trim();
  if (!AG3NT_RUN_ID_RE.test(runId) || (expectedRunId && runId !== expectedRunId)) {
    return null;
  }
  const rawAction = typeof value.action === "string" ? value.action : "answered";
  const action = AG3NT_ACTIONS.has(rawAction as Ag3ntRunResult["action"])
    ? rawAction as Ag3ntRunResult["action"]
    : "answered";
  const rawRoute = typeof value.route === "string" ? value.route : routeFromAction(action);
  const route = AG3NT_ROUTES.has(rawRoute as Ag3ntRunResult["route"])
    ? rawRoute as Ag3ntRunResult["route"]
    : routeFromAction(action);
  const rawProjectName = typeof value.projectName === "string"
    ? value.projectName
    : typeof value.project_name === "string"
      ? value.project_name
      : null;
  return {
    runId,
    route,
    action,
    projectId: normalizeProjectId(value.projectId ?? value.project_id),
    projectName: rawProjectName?.trim() || null,
    previewPath: normalizePreviewPath(value.previewPath ?? value.preview_path),
    planningUsed: Boolean(value.planningUsed ?? value.planning_used),
    summary: typeof value.summary === "string" ? value.summary.trim() : "",
  };
}

export async function readAg3ntResult(
  cwd: string,
  workspace: string | null,
  runId: string,
): Promise<Ag3ntRunResult | null> {
  if (!AG3NT_RUN_ID_RE.test(runId)) return null;
  try {
    const parsed = JSON.parse(await readFile(resultPath(cwd, workspace, runId), "utf8")) as unknown;
    return normalizeAg3ntResult(parsed, runId);
  } catch {
    return null;
  }
}

async function writeAg3ntResult(
  cwd: string,
  workspace: string | null,
  result: Ag3ntRunResult,
): Promise<void> {
  const path = resultPath(cwd, workspace, result.runId);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(result, null, 2)}\n`, "utf8");
}

function createAg3ntRoutes(cwd: string): (ctx: HttpExtraRouteContext) => Promise<boolean> {
  return async (ctx) => {
    if (!ctx.pathname.startsWith("/v1/ag3nt/")) return false;
    try {
      if (ctx.method === "GET" && ctx.pathname === "/v1/ag3nt/projects") {
        const workspace = ctx.searchParams.get("workspace") ?? ctx.searchParams.get("workspace_root");
        ctx.sendJson(200, {
          workspace: workspace?.trim() || DEFAULT_AG3NT_WORKSPACE,
          projects: await listAg3ntProjects(cwd, workspace),
        });
        return true;
      }

      if (ctx.method === "GET" && ctx.pathname === "/v1/ag3nt/result") {
        const workspace = ctx.searchParams.get("workspace") ?? ctx.searchParams.get("workspace_root");
        const runId = ctx.searchParams.get("run_id") ?? ctx.searchParams.get("runId") ?? "";
        if (!AG3NT_RUN_ID_RE.test(runId)) {
          ctx.sendJson(400, { error: "invalid_run_id" });
          return true;
        }
        ctx.sendJson(200, { result: await readAg3ntResult(cwd, workspace, runId) });
        return true;
      }

      if (ctx.method === "POST" && ctx.pathname === "/v1/ag3nt/result") {
        const parsed = await ctx.readJsonBody();
        if (parsed && "tooLarge" in parsed) {
          ctx.sendJson(413, { error: "body_too_large" });
          return true;
        }
        if (!parsed) {
          ctx.sendJson(400, { error: "invalid_body" });
          return true;
        }
        const workspace = typeof parsed.workspace === "string"
          ? parsed.workspace
          : typeof parsed.workspace_root === "string"
            ? parsed.workspace_root
            : null;
        const result = normalizeAg3ntResult(parsed);
        if (!result) {
          ctx.sendJson(400, { error: "invalid_result" });
          return true;
        }
        await writeAg3ntResult(cwd, workspace, result);
        ctx.sendJson(200, { result });
        return true;
      }

      ctx.sendJson(404, { error: "route_not_found", url: ctx.pathname });
      return true;
    } catch (e) {
      ctx.sendJson(500, { error: "internal", message: (e as Error).message });
      return true;
    }
  };
}

function resolveRuntimeCwd(baseCwd: string, requestedCwd: string | undefined): string {
  const base = resolve(baseCwd);
  const requested = requestedCwd?.trim();
  const candidate = requested ? resolve(base, requested) : base;
  const rel = relative(base, candidate);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    const err = new Error("cwd must be inside the local server root");
    (err as NodeJS.ErrnoException).code = "EINVALID_CWD";
    throw err;
  }
  return candidate;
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
    const runtimeCwd = resolveRuntimeCwd(cwd, factoryArgs.cwd);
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

  const explicitApiKey = options.apiKey?.trim();
  const envApiKey = cfg.httpApiKey?.trim();
  const apiKeySource =
    explicitApiKey ? "explicit"
    : envApiKey ? "env"
    : "generated";
  const apiKey = explicitApiKey || envApiKey || randomLocalApiKey();
  const server = createHttpServer<LocalHttpRuntime>({
    runtimeFactory,
    pool,
    apiKeys: [{ key: apiKey, scope: "own" }],
    corsOrigins: options.corsOrigins ?? ["*"],
    ownershipStore: store.ownershipStore(),
    storageHealth,
    extraRoutes: createAg3ntRoutes(cwd),
  });
  const bound = await server.start(options.port ?? 8787, options.host ?? "127.0.0.1");

  return {
    server,
    apiKey,
    apiKeySource,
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

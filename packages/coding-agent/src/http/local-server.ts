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
  type HttpPreAuthRouteContext,
  type HttpServerHandle,
  type HttpServerPromptingRuntime,
  type HttpRuntimeFactoryArgs,
} from "./server.js";
import { SessionPool } from "./session-pool.js";
import { DefaultStorageHealth } from "./storage-health.js";
import type { RpcEvent } from "../modes/rpc.js";
import type { ThinkingLevel } from "../types.js";
import type { LLMStreamDriver } from "../llm-driver.js";
import { ClaudeCodeDriver } from "../drivers/claude-code.js";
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

const LOOPBACK_REMOTE_RE = /^(?:::1|::ffff:127\.|127\.)/;

function isLoopbackRemote(remote: string | null | undefined): boolean {
  if (!remote) return false;
  return LOOPBACK_REMOTE_RE.test(remote);
}

const ALLOWED_ORIGIN_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isAllowedConnectOrigin(originRaw: string): boolean {
  if (originRaw === "null") return true; // sandboxed/file:// pages report "null"
  let parsed: URL;
  try {
    parsed = new URL(originRaw);
  } catch {
    return false;
  }
  if (parsed.protocol === "file:") return true;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  return ALLOWED_ORIGIN_HOSTS.has(parsed.hostname);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderConnectPage(args: {
  serverUrl: string;
  apiKey: string;
  apiKeySource: "explicit" | "env" | "generated";
  origin: string | null;
  originAllowed: boolean;
}): string {
  const safeOrigin = args.origin ? escapeHtml(args.origin) : "(unknown)";
  const safeUrl = escapeHtml(args.serverUrl);
  const safeKeyForCopy = JSON.stringify(args.apiKey);
  const safeUrlForCopy = JSON.stringify(args.serverUrl);
  const safeOriginForJs = JSON.stringify(args.origin ?? "");
  const sourceNote = args.apiKeySource === "generated"
    ? "Auto-generated this session."
    : args.apiKeySource === "env"
      ? "From ONI_HTTP_API_KEY."
      : "Set explicitly via --api-key.";
  const blocked = !args.origin || !args.originAllowed;
  const blockedMessage = !args.origin
    ? "No origin parameter was supplied. Open this page from AG3NT's Connect button."
    : "The requesting origin is not localhost. Refusing to send the api key.";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Authorize AG3NT to connect</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: #0a0a0a; color: #f4f4f5; min-height: 100vh; display: grid; place-items: center; padding: 24px; }
  .card { background: #111; border: 1px solid #1f1f1f; border-radius: 12px; padding: 24px; max-width: 460px; width: 100%; box-shadow: 0 20px 50px rgba(0,0,0,.6); }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { color: #a1a1aa; line-height: 1.5; font-size: 13px; margin: 8px 0; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #1a1a1a; padding: 1px 6px; border-radius: 4px; font-size: 12px; color: #fafafa; }
  .row { display: flex; flex-direction: column; gap: 4px; padding: 8px 0; border-bottom: 1px solid #1a1a1a; }
  .row:last-of-type { border-bottom: none; }
  .label { font-size: 11px; color: #71717a; text-transform: uppercase; letter-spacing: .05em; }
  .value { font-family: ui-monospace, monospace; font-size: 12px; word-break: break-all; }
  button { width: 100%; padding: 10px 14px; border-radius: 8px; border: 1px solid #2a2a2a; background: linear-gradient(180deg,#ef4444,#b91c1c); color: white; font-weight: 600; font-size: 14px; cursor: pointer; margin-top: 12px; }
  button:hover { filter: brightness(1.1); }
  button[disabled] { opacity: .4; cursor: not-allowed; }
  .secondary { background: transparent; border: 1px solid #27272a; color: #a1a1aa; }
  .warning { background: #2a1d1d; border: 1px solid #5a2222; color: #fda4a4; padding: 10px 12px; border-radius: 8px; font-size: 12px; margin: 12px 0; }
  .ok { color: #4ade80; }
  .footer { font-size: 11px; color: #52525b; margin-top: 16px; }
</style>
</head>
<body>
<div class="card">
  <h1>Authorize AG3NT to connect to <span class="ok">oni serve</span></h1>
  <p>Click <strong>Authorize</strong> to send this server's URL and api key back to the AG3NT browser tab that opened this window. Only do this if you started the popup yourself.</p>
  <div class="row">
    <span class="label">Server URL</span>
    <span class="value">${safeUrl}</span>
  </div>
  <div class="row">
    <span class="label">Requesting AG3NT origin</span>
    <span class="value">${safeOrigin}</span>
  </div>
  <div class="row">
    <span class="label">API key source</span>
    <span class="value">${sourceNote}</span>
  </div>
  ${blocked ? `<div class="warning" id="blocked">${escapeHtml(blockedMessage)}</div>` : ""}
  <button id="authorize" ${blocked ? "disabled" : ""}>Authorize this AG3NT instance</button>
  <button id="cancel" class="secondary">Cancel</button>
  <div class="footer">Closing this window without authorizing keeps the api key on this machine.</div>
</div>
<script>
(function () {
  var ORIGIN = ${safeOriginForJs};
  var URL_VALUE = ${safeUrlForCopy};
  var KEY_VALUE = ${safeKeyForCopy};
  var BLOCKED = ${blocked ? "true" : "false"};

  var authorize = document.getElementById("authorize");
  var cancel = document.getElementById("cancel");

  if (cancel) {
    cancel.addEventListener("click", function () {
      try { if (window.opener) window.opener.postMessage({ type: "oni-connect-cancelled" }, ORIGIN || "*"); } catch (e) { /* noop */ }
      window.close();
    });
  }

  if (authorize && !BLOCKED) {
    authorize.addEventListener("click", function () {
      authorize.disabled = true;
      try {
        if (window.opener) {
          window.opener.postMessage({
            type: "oni-connect-result",
            url: URL_VALUE,
            apiKey: KEY_VALUE,
          }, ORIGIN);
        }
      } catch (e) {
        /* noop */
      }
      setTimeout(function () { window.close(); }, 50);
    });
  }
})();
</script>
</body>
</html>
`;
}

interface CreateConnectRouteOptions {
  getApiKey(): string;
  getApiKeySource(): "explicit" | "env" | "generated";
  getServerUrl(): string;
}

function createConnectRoute(options: CreateConnectRouteOptions): (ctx: HttpPreAuthRouteContext) => boolean {
  return (ctx) => {
    if (ctx.method !== "GET" || ctx.pathname !== "/v1/connect") return false;
    if (!isLoopbackRemote(ctx.req.socket.remoteAddress)) {
      ctx.res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      ctx.res.end("oni serve /v1/connect is only available to localhost requests.");
      return true;
    }
    const origin = ctx.searchParams.get("origin");
    const trimmedOrigin = origin?.trim() || null;
    const originAllowed = trimmedOrigin ? isAllowedConnectOrigin(trimmedOrigin) : false;
    const html = renderConnectPage({
      serverUrl: options.getServerUrl(),
      apiKey: options.getApiKey(),
      apiKeySource: options.getApiKeySource(),
      origin: trimmedOrigin,
      originAllowed,
    });
    ctx.res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    ctx.res.end(html);
    return true;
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

function isLocalCliProvider(provider: string): provider is "codex" | "claude-code" {
  return provider === "codex" || provider === "claude-code";
}

function createLocalCliDriver(provider: "codex" | "claude-code", cwd: string): LLMStreamDriver {
  if (provider === "codex") {
    return new CodexExecDriver({ cwd, sandbox: "workspace-write" });
  }
  return new ClaudeCodeDriver({ cwd });
}

function defaultServeModel(
  provider: string,
  providers: Awaited<ReturnType<typeof loadMergedRegistry>>,
): string {
  const entry = providers[provider];
  const model = entry?.models.find((candidate) => candidate.isAlias)?.id ?? entry?.models[0]?.id ?? "default";
  return `${provider}/${model}`;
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
  const sessionCtx = await loadSessionContext(cwd, configRoot, io);
  const mergedProviders = await loadMergedRegistry(configRoot);
  const model = options.model ?? defaultServeModel(provider, mergedProviders);
  const args = parseArgs([
    "--provider",
    provider,
    "--model",
    model,
    ...(options.thinking ? ["--thinking", options.thinking] : []),
  ]);

  const resolved = options.deps?.driver
    ? { driver: options.deps.driver, defaultProvider: provider }
    : await resolveForStartup(args, configRoot, sessionCtx.settings, mergedProviders, io);
  if (!resolved) {
    throw new Error(`could not resolve provider "${provider}"`);
  }

  const rawDriver = resolved.driver;
  const localCliProvider = isLocalCliProvider(provider);
  const wrappedDriver = localCliProvider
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
    !localCliProvider && typeof maybeDispatch.getDriver === "function"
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
    const runtimeDriver = localCliProvider && !options.deps?.driver
      ? createLocalCliDriver(provider, runtimeCwd)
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
  let resolvedServerUrl = `http://${options.host ?? "127.0.0.1"}:${options.port ?? 8787}`;
  const server = createHttpServer<LocalHttpRuntime>({
    runtimeFactory,
    pool,
    apiKeys: [{ key: apiKey, scope: "own" }],
    corsOrigins: options.corsOrigins ?? ["*"],
    ownershipStore: store.ownershipStore(),
    storageHealth,
    extraRoutes: createAg3ntRoutes(cwd),
    preAuthRoutes: createConnectRoute({
      getApiKey: () => apiKey,
      getApiKeySource: () => apiKeySource,
      getServerUrl: () => resolvedServerUrl,
    }),
  });
  const bound = await server.start(options.port ?? 8787, options.host ?? "127.0.0.1");
  resolvedServerUrl = `http://${bound.host}:${bound.port}`;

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

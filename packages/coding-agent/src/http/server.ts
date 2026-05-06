/**
 * S20-minimal — Native node:http REST + SSE server over `AgentRuntime`.
 *
 * Routes:
 *   POST /v1/task                      — create/reuse session + prompt
 *   POST /v1/session/:id/message       — follow-up into running session
 *   POST /v1/session/:id/abort         — abort in-flight turn
 *   GET  /v1/session/:id/events        — SSE replay + live stream
 *
 * Every request must carry `X-Api-Key: <value>` matching one of the
 * server's configured keys.
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  SessionPool,
  SessionPoolBusyError,
  type PoolRuntimeLike,
  type PooledEvent,
} from "./session-pool.js";
import { computeAcceptKey, WsConnection } from "./websocket.js";
import {
  InMemoryOwnershipStore,
  type SessionOwnershipStore,
} from "./ownership-store.js";
import type { StorageHealth } from "./storage-health.js";
import {
  InProcessRateLimitStore,
  type RateLimitStore,
  type RateLimitConfig,
} from "./rate-limit-store.js";
import {
  InProcessConnectionRegistry,
  type ConnectionRegistry,
} from "./connection-registry.js";

export interface HttpServerPromptingRuntime extends PoolRuntimeLike {
  prompt(args: { text: string }): Promise<unknown>;
  followUpMsg(text: string): void;
  abort(): void;
}

export interface HttpRuntimeFactoryArgs {
  session_id: string;
  cwd?: string;
  /** Subscribes a callback for runtime events — wiring is caller-provided. */
  onEvent: (event: PooledEvent) => void;
}

export interface ApiKeySpec {
  key: string;
  /**
   * Session scope. `"all"` (default) can access any session; `"own"`
   * restricts to sessions created by this key (multi-tenant isolation).
   */
  scope?: "own" | "all";
  /**
   * Per-key rate limit. Token bucket; each request costs 1 token. Omit
   * for unlimited.
   */
  rate?: { capacity: number; refillPerSec: number };
}

export interface HttpServerOpts<R extends HttpServerPromptingRuntime> {
  /** Caller-supplied runtime factory. Responsible for wiring `onEvent`. */
  runtimeFactory: (args: HttpRuntimeFactoryArgs) => Promise<R>;
  /** Pool of live runtimes. */
  pool: SessionPool<R>;
  /**
   * Allowed API keys. Strings are shorthand for `{ key, scope: "all" }`
   * (back-compat with S20-minimal). Use `ApiKeySpec` for scoped keys and
   * per-key rate limiting.
   */
  apiKeys: readonly (string | ApiKeySpec)[];
  /** Max request body bytes (non-SSE). Default 1 MiB. */
  maxBodyBytes?: number;
  /**
   * CORS allowed origins. `["*"]` allows all; omit / `[]` emits no CORS
   * headers (local-first default).
   */
  corsOrigins?: readonly string[];
  /**
   * TLS materials. When provided, the server listens over HTTPS. `key` and
   * `cert` are the PEM-encoded strings (or buffers) expected by
   * `node:https`. Callers can additionally pass `ca` for a custom trust
   * chain (mutual-TLS setups front with a reverse proxy).
   */
  tls?: {
    key: string | Buffer;
    cert: string | Buffer;
    ca?: string | Buffer | Array<string | Buffer>;
  };
  /**
   * Where session-scope ownership is recorded. Defaults to an in-memory
   * store (legacy behavior — restart forgets scope). Pass a
   * `SqliteOwnershipStore` (e.g. via `SessionStore.ownershipStore()`) for
   * durable scope, or a v0.3 distributed impl for multi-host deploys.
   */
  ownershipStore?: SessionOwnershipStore;
  /**
   * Storage health signal. When provided, the server subscribes and
   * fans `storage_degraded` / `storage_recovered` events out to every
   * active session's SSE and WS subscribers. The caller is responsible
   * for invoking `storageHealth.record_failure` at the best-effort
   * durability catch sites.
   */
  storageHealth?: StorageHealth;
  /**
   * Rate-limit token buckets. Defaults to an in-process store seeded
   * from `apiKeys[].rate` configs. Passing a v0.3 distributed impl
   * lets per-key budgets stay correct across multiple workers.
   */
  rateLimitStore?: RateLimitStore;
  /**
   * SSE + WebSocket connection registry. Defaults to in-process sets.
   * The v0.3 distributed impl would add cross-worker pub/sub so an
   * event emitted on worker A reaches a subscriber on worker B.
   */
  connectionRegistry?: ConnectionRegistry;
  /**
   * Optional authenticated route extension point. This is used by local
   * wrappers such as `oni serve` for product-specific local endpoints
   * while preserving the core auth, CORS, and rate-limit gates here.
   */
  extraRoutes?: (ctx: HttpExtraRouteContext) => boolean | Promise<boolean>;
  /**
   * Optional unauthenticated route extension point. Runs before the
   * api-key gate, so the handler is responsible for any access control
   * (typically a localhost check). Used by `oni serve` for the
   * `/v1/connect` consent-screen handshake that AG3NT uses to fetch the
   * generated api key without copy-paste.
   */
  preAuthRoutes?: (ctx: HttpPreAuthRouteContext) => boolean | Promise<boolean>;
}

export interface HttpExtraRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  apiKey: string;
  readJsonBody(): Promise<Record<string, unknown> | { tooLarge: true } | null>;
  sendJson(status: number, body: unknown): void;
}

export interface HttpPreAuthRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
}

export interface HttpServerHandle {
  start(port?: number, host?: string): Promise<{ port: number; host: string }>;
  stop(): Promise<void>;
  readonly port: number | null;
  readonly address: string | null;
}

interface NormalizedKey {
  key: string;
  scope: "own" | "all";
  rate: { capacity: number; refillPerSec: number } | null;
}

function normalizeKeys(raw: readonly (string | ApiKeySpec)[]): NormalizedKey[] {
  return raw.map((k) => {
    if (typeof k === "string") return { key: k, scope: "all" as const, rate: null };
    return {
      key: k.key,
      scope: k.scope ?? "all",
      rate: k.rate ?? null,
    };
  });
}

/**
 * Constant-time match across the configured key set. Returns the matching
 * spec when found. Runs timingSafeEqual across every entry regardless of
 * early match so total time is constant.
 */
function timingSafeKeyMatch(
  provided: string,
  allowed: readonly NormalizedKey[],
): NormalizedKey | null {
  if (!provided) return null;
  const pb = Buffer.from(provided, "utf8");
  let found: NormalizedKey | null = null;
  for (const entry of allowed) {
    const kb = Buffer.from(entry.key, "utf8");
    if (kb.length !== pb.length) continue;
    if (timingSafeEqual(kb, pb)) found = entry;
  }
  return found;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer | { tooLarge: true }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = chunk as Buffer;
    total += b.length;
    if (total > max) return { tooLarge: true };
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

function parseJsonBody(buf: Buffer): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(buf.toString("utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function errorCode(e: unknown): string | null {
  return e !== null && typeof e === "object" && typeof (e as { code?: unknown }).code === "string"
    ? (e as { code: string }).code
    : null;
}

const TASK_RE = /^\/v1\/task\/?$/;
const SESSION_RE = /^\/v1\/session\/([A-Za-z0-9_-]+)\/(message|abort|events)\/?$/;
const WS_RE = /^\/v1\/session\/([A-Za-z0-9_-]+)\/ws\/?$/;

/**
 * Matches the shape `SESSION_RE` + `WS_RE` enforce on the path segment,
 * plus a 128-char upper bound to defang pathological caller-minted ids
 * (DoS vector on the ownership table). Server-minted `sess-<uuid>` always
 * satisfies this.
 */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Reject a WS upgrade with a minimal HTTP error response on the raw
 * socket. The upgrade path bypasses the high-level ServerResponse, so
 * we synthesize the wire bytes directly. Always closes the socket.
 */
function rejectUpgrade(socket: Duplex, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  const phrase =
    status === 401 ? "Unauthorized"
    : status === 403 ? "Forbidden"
    : status === 404 ? "Not Found"
    : status === 429 ? "Too Many Requests"
    : "Bad Request";
  const headers =
    `HTTP/1.1 ${status} ${phrase}\r\n` +
    `Content-Type: application/json; charset=utf-8\r\n` +
    `Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n` +
    `Connection: close\r\n\r\n`;
  try {
    socket.write(headers + payload);
  } catch {
    /* */
  }
  try {
    (socket as Socket).destroy?.();
  } catch {
    /* */
  }
}

export function createHttpServer<R extends HttpServerPromptingRuntime>(
  opts: HttpServerOpts<R>,
): HttpServerHandle {
  const maxBody = Math.max(1024, opts.maxBodyBytes ?? 1024 * 1024);
  let server: Server | null = null;
  let port: number | null = null;
  let address: string | null = null;
  const keys = normalizeKeys(opts.apiKeys);
  const corsOrigins = opts.corsOrigins ?? [];
  const corsAllowAll = corsOrigins.includes("*");
  // Rate-limit store: defaults to in-process, seeded from key configs.
  // Distributed callers (v0.3) inject their own impl for shared budgets.
  const rateLimitConfigs: RateLimitConfig[] = keys
    .filter((k): k is typeof k & { rate: NonNullable<typeof k.rate> } => k.rate !== null)
    .map((k) => ({
      api_key: k.key,
      capacity: k.rate.capacity,
      refill_per_sec: k.rate.refillPerSec,
    }));
  const rateLimitStore: RateLimitStore =
    opts.rateLimitStore ?? new InProcessRateLimitStore(rateLimitConfigs);
  // Connection registry: SSE + WS lifecycle. Default impl holds per-
  // session Sets; v0.3 injection adds cross-worker pub/sub.
  const connections: ConnectionRegistry =
    opts.connectionRegistry ?? new InProcessConnectionRegistry();

  // Pool release (explicit + LRU eviction) must drain attached SSE/WS
  // connections. Otherwise an idle session can be evicted while a
  // client is still attached — the socket stays open but subscribed
  // to a runtime that no longer exists.
  opts.pool.setOnRelease((sid) => { connections.close_all(sid); });
  // Ownership store: session_id → key that created it. Populated on
  // POST /v1/task. Default impl is in-memory (legacy behavior — restart
  // forgets scope). Callers that need durable or multi-instance scope
  // pass a SqliteOwnershipStore or v0.3 distributed impl.
  const ownershipStore: SessionOwnershipStore = opts.ownershipStore ?? new InMemoryOwnershipStore();

  // Fan storage-health events out. Session-scoped failures go only to
  // that session's SSE/WS subscribers (multi-tenant isolation). A
  // session-less failure (boot-time, background maintenance) broadcasts
  // to every active session with `agent_id` stripped so global events
  // can't leak per-tenant metadata across scope boundaries.
  const storageHealthUnsub = opts.storageHealth?.subscribe((event) => {
    if (event.session_id) {
      opts.pool.emit(event.session_id, event);
      return;
    }
    const { agent_id: _stripped, ...safe } = event;
    void _stripped;
    for (const sid of opts.pool.listIds()) {
      opts.pool.emit(sid, safe);
    }
  });

  function applyCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
    if (corsOrigins.length === 0) return;
    const origin = req.headers.origin;
    const originStr = Array.isArray(origin) ? origin[0] : origin;
    if (corsAllowAll) {
      res.setHeader("access-control-allow-origin", "*");
    } else if (originStr && corsOrigins.includes(originStr)) {
      res.setHeader("access-control-allow-origin", originStr);
      res.setHeader("vary", "Origin");
    }
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type, x-api-key");
    res.setHeader("access-control-max-age", "600");
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applyCorsHeaders(req, res);
    const method = (req.method ?? "GET").toUpperCase();

    // CORS preflight bypasses auth + routing.
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (opts.preAuthRoutes) {
      const preParsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const preHandled = await opts.preAuthRoutes({
        req,
        res,
        method,
        pathname: preParsed.pathname,
        searchParams: preParsed.searchParams,
      });
      if (preHandled) return;
    }

    const apiKey = req.headers["x-api-key"];
    const keyStr = Array.isArray(apiKey) ? apiKey[0] ?? "" : apiKey ?? "";
    const matched = timingSafeKeyMatch(keyStr, keys);
    if (!matched) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    // Rate-limit gate (per-key, after auth).
    if (!rateLimitStore.try_consume(matched.key)) {
      res.setHeader("retry-after", "1");
      sendJson(res, 429, { error: "rate_limited" });
      return;
    }

    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    const url = parsedUrl.pathname;

    if (opts.extraRoutes) {
      const handled = await opts.extraRoutes({
        req,
        res,
        method,
        pathname: parsedUrl.pathname,
        searchParams: parsedUrl.searchParams,
        apiKey: matched.key,
        readJsonBody: async () => {
          const body = await readBody(req, maxBody);
          if ("tooLarge" in body) return body;
          return parseJsonBody(body);
        },
        sendJson: (status, body) => sendJson(res, status, body),
      });
      if (handled) return;
    }

    // POST /v1/task
    if (method === "POST" && TASK_RE.test(url)) {
      const body = await readBody(req, maxBody);
      if ("tooLarge" in body) {
        sendJson(res, 413, { error: "body_too_large" });
        return;
      }
      const parsed = parseJsonBody(body);
      if (!parsed || typeof parsed.text !== "string") {
        sendJson(res, 400, { error: "invalid_body", hint: "text required" });
        return;
      }
      const callerProvidedId =
        typeof parsed.session_id === "string" && parsed.session_id.length > 0
          ? parsed.session_id
          : null;
      if (callerProvidedId !== null && !SESSION_ID_RE.test(callerProvidedId)) {
        sendJson(res, 400, { error: "invalid_session_id" });
        return;
      }
      const session_id = callerProvidedId ?? `sess-${randomUUID()}`;
      const cwd = typeof parsed.cwd === "string" ? parsed.cwd : undefined;

      // Claim ownership FIRST, before the runtime factory runs, so a
      // losing-side race on the ownership store never constructs an idle
      // runtime that then leaks into the pool. `claim()` is atomic and
      // idempotent for the same key; a foreign-key claim on an "own"
      // scope is a 403 with zero side-effects.
      const claim = ownershipStore.claim(session_id, matched.key);
      if (claim === "owned_by_other" && matched.scope === "own") {
        sendJson(res, 403, { error: "forbidden", reason: "session_scope" });
        return;
      }

      try {
        const runtime = await opts.pool.acquire(session_id, () =>
          opts.runtimeFactory({
            session_id,
            ...(cwd !== undefined ? { cwd } : {}),
            onEvent: (event) => opts.pool.emit(session_id, event),
          }),
        );
        // Fire and forget — errors surface as events on the stream.
        void runtime.prompt({ text: parsed.text }).catch((e) => {
          opts.pool.emit(session_id, {
            type: "prompt_error",
            error: (e as Error).message,
          });
        });
        sendJson(res, 202, { session_id });
      } catch (e) {
        if (e instanceof SessionPoolBusyError) {
          sendJson(res, 503, { error: "pool_busy" });
          return;
        }
        if (errorCode(e) === "EINVALID_CWD") {
          sendJson(res, 400, { error: "invalid_cwd" });
          return;
        }
        sendJson(res, 500, { error: "internal", message: (e as Error).message });
      }
      return;
    }

    const sessionMatch = SESSION_RE.exec(url);
    if (sessionMatch) {
      const id = sessionMatch[1]!;
      const action = sessionMatch[2]!;
      const runtime = opts.pool.get(id);
      if (!runtime) {
        sendJson(res, 404, { error: "session_not_found", session_id: id });
        return;
      }
      // Scope gate: "own" keys may only touch sessions they created.
      if (matched.scope === "own") {
        const owner = ownershipStore.get(id);
        if (owner !== matched.key) {
          sendJson(res, 403, { error: "forbidden", reason: "session_scope" });
          return;
        }
      }

      if (method === "POST" && action === "message") {
        const body = await readBody(req, maxBody);
        if ("tooLarge" in body) {
          sendJson(res, 413, { error: "body_too_large" });
          return;
        }
        const parsed = parseJsonBody(body);
        if (!parsed || typeof parsed.text !== "string") {
          sendJson(res, 400, { error: "invalid_body", hint: "text required" });
          return;
        }
        runtime.followUpMsg(parsed.text);
        sendJson(res, 202, { session_id: id });
        return;
      }

      if (method === "POST" && action === "abort") {
        runtime.abort();
        sendJson(res, 202, { ok: true });
        return;
      }

      if (method === "GET" && action === "events") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        });
        const unregister = connections.register_sse(id, res);
        // Replay buffered tail.
        for (const ev of opts.pool.bufferedEvents(id)) {
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        }
        const unsub = opts.pool.subscribe(id, (ev) => {
          try {
            res.write(`data: ${JSON.stringify(ev)}\n\n`);
          } catch {
            /* client likely closed */
          }
        });
        const cleanup = () => {
          unsub();
          unregister();
        };
        res.on("close", cleanup);
        res.on("error", cleanup);
        return;
      }

      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    sendJson(res, 404, { error: "route_not_found", url });
  }

  /**
   * WebSocket upgrade handler for `GET /v1/session/:id/ws`. Shares the
   * same auth / scope / rate-limit gates as the REST surface above.
   * On success, attaches a `WsConnection` to the pool subscriber and
   * routes inbound JSON `{ type: "prompt"|"message"|"abort", text? }`
   * frames to the runtime methods.
   */
  function handleUpgrade(req: IncomingMessage, socket: Duplex): void {
    const url = req.url ?? "/";
    const wsMatch = WS_RE.exec(url);
    if (!wsMatch) {
      rejectUpgrade(socket, 404, { error: "route_not_found", url });
      return;
    }
    const id = wsMatch[1]!;

    // Validate WebSocket handshake headers (RFC 6455 §4.2.1).
    const upgradeHeader = String(req.headers["upgrade"] ?? "").toLowerCase();
    const versionHeader = String(req.headers["sec-websocket-version"] ?? "");
    const wsKey = req.headers["sec-websocket-key"];
    const wsKeyStr = Array.isArray(wsKey) ? wsKey[0] : wsKey;
    if (upgradeHeader !== "websocket" || versionHeader !== "13" || !wsKeyStr) {
      rejectUpgrade(socket, 400, { error: "invalid_websocket_handshake" });
      return;
    }

    // Auth (X-Api-Key on the upgrade request).
    const apiKey = req.headers["x-api-key"];
    const keyStr = Array.isArray(apiKey) ? apiKey[0] ?? "" : apiKey ?? "";
    const matched = timingSafeKeyMatch(keyStr, keys);
    if (!matched) {
      rejectUpgrade(socket, 401, { error: "unauthorized" });
      return;
    }

    // Rate limit (consume 1 token per upgrade; the WS itself is a free
    // channel within the session).
    if (!rateLimitStore.try_consume(matched.key)) {
      rejectUpgrade(socket, 429, { error: "rate_limited" });
      return;
    }

    // Session must exist — WS is a transport for an existing session,
    // not a creation surface.
    const runtime = opts.pool.get(id);
    if (!runtime) {
      rejectUpgrade(socket, 404, { error: "session_not_found", session_id: id });
      return;
    }

    // Scope gate — "own" keys may only attach to sessions they created.
    if (matched.scope === "own") {
      const owner = ownershipStore.get(id);
      if (owner !== matched.key) {
        rejectUpgrade(socket, 403, { error: "forbidden", reason: "session_scope" });
        return;
      }
    }

    // Handshake: 101 Switching Protocols + Sec-WebSocket-Accept.
    const accept = computeAcceptKey(wsKeyStr);
    const responseHeaders =
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`;
    try {
      socket.write(responseHeaders);
    } catch {
      try { (socket as Socket).destroy?.(); } catch { /* */ }
      return;
    }

    const conn = new WsConnection(socket);
    const unregisterConn = connections.register_ws(id, conn);

    // Replay buffered tail before live subscribe so reconnecting clients
    // don't miss frames emitted between subscribe()s.
    for (const ev of opts.pool.bufferedEvents(id)) {
      try {
        conn.send(JSON.stringify(ev));
      } catch {
        /* */
      }
    }
    const unsub = opts.pool.subscribe(id, (ev) => {
      try {
        conn.send(JSON.stringify(ev));
      } catch {
        /* */
      }
    });

    conn.onMessage((text) => {
      let msg: { type?: unknown; text?: unknown };
      try {
        msg = JSON.parse(text) as typeof msg;
      } catch {
        return;
      }
      const t = msg && typeof msg === "object" ? msg.type : undefined;
      if (t === "prompt" && typeof msg.text === "string") {
        void runtime.prompt({ text: msg.text }).catch((e) => {
          opts.pool.emit(id, {
            type: "prompt_error",
            error: (e as Error).message,
          });
        });
      } else if (t === "message" && typeof msg.text === "string") {
        runtime.followUpMsg(msg.text);
      } else if (t === "abort") {
        runtime.abort();
      }
    });

    const cleanup = () => {
      unsub();
      unregisterConn();
    };
    conn.onClose(cleanup);
    conn.onError(cleanup);
  }

  return {
    get port() {
      return port;
    },
    get address() {
      return address;
    },
    async start(desiredPort = 0, host = "127.0.0.1") {
      if (server) throw new Error("server_already_started");
      const listener = (req: IncomingMessage, res: ServerResponse) => {
        handle(req, res).catch((e) => {
          try {
            sendJson(res, 500, { error: "internal", message: (e as Error).message });
          } catch {
            /* */
          }
        });
      };
      const s: Server = opts.tls
        ? (createHttpsServer(
            { key: opts.tls.key, cert: opts.tls.cert, ...(opts.tls.ca !== undefined ? { ca: opts.tls.ca } : {}) },
            listener,
          ) as unknown as Server)
        : createServer(listener);
      server = s;
      s.on("upgrade", (req, socket) => {
        try {
          handleUpgrade(req, socket as Duplex);
        } catch {
          try { (socket as Socket).destroy?.(); } catch { /* */ }
        }
      });
      await new Promise<void>((resolve) => s.listen(desiredPort, host, resolve));
      const addr = s.address() as AddressInfo;
      port = addr.port;
      address = addr.address;
      return { port: addr.port, host: addr.address };
    },
    async stop() {
      if (!server) return;
      // Drain SSE + WS connections via the registry. In-process impl
      // sends the server_closing frame and closes each connection.
      connections.close_all_sessions();
      const s = server;
      server = null;
      await new Promise<void>((resolve) => s.close(() => resolve()));
      await opts.pool.close();
      storageHealthUnsub?.();
      // Ownership store is not cleared on stop() — the whole point of a
      // durable store is that ownership survives process lifetime. The
      // in-memory default is GC'd when the handle drops out of scope.
    },
  };
}

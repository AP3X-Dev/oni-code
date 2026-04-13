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
import type { AddressInfo } from "node:net";
import {
  SessionPool,
  SessionPoolBusyError,
  type PoolRuntimeLike,
  type PooledEvent,
} from "./session-pool.js";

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

interface TokenBucket {
  tokens: number;
  capacity: number;
  refillPerSec: number;
  lastRefill: number;
}

function refillBucket(b: TokenBucket, now: number): void {
  const elapsed = (now - b.lastRefill) / 1000;
  if (elapsed <= 0) return;
  b.tokens = Math.min(b.capacity, b.tokens + elapsed * b.refillPerSec);
  b.lastRefill = now;
}

function tryConsume(b: TokenBucket, cost = 1): boolean {
  refillBucket(b, Date.now());
  if (b.tokens >= cost) {
    b.tokens -= cost;
    return true;
  }
  return false;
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

const TASK_RE = /^\/v1\/task\/?$/;
const SESSION_RE = /^\/v1\/session\/([A-Za-z0-9_-]+)\/(message|abort|events)\/?$/;

export function createHttpServer<R extends HttpServerPromptingRuntime>(
  opts: HttpServerOpts<R>,
): HttpServerHandle {
  const maxBody = Math.max(1024, opts.maxBodyBytes ?? 1024 * 1024);
  const sseResponses = new Set<ServerResponse>();
  let server: Server | null = null;
  let port: number | null = null;
  let address: string | null = null;
  const keys = normalizeKeys(opts.apiKeys);
  const corsOrigins = opts.corsOrigins ?? [];
  const corsAllowAll = corsOrigins.includes("*");
  // Per-key rate-limit buckets.
  const buckets = new Map<string, TokenBucket>();
  for (const k of keys) {
    if (k.rate) {
      buckets.set(k.key, {
        tokens: k.rate.capacity,
        capacity: k.rate.capacity,
        refillPerSec: k.rate.refillPerSec,
        lastRefill: Date.now(),
      });
    }
  }
  // Ownership map: session_id → key that created it. Populated on POST /v1/task.
  const sessionOwner = new Map<string, string>();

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

    const apiKey = req.headers["x-api-key"];
    const keyStr = Array.isArray(apiKey) ? apiKey[0] ?? "" : apiKey ?? "";
    const matched = timingSafeKeyMatch(keyStr, keys);
    if (!matched) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    // Rate-limit gate (per-key, after auth).
    const bucket = buckets.get(matched.key);
    if (bucket && !tryConsume(bucket)) {
      res.setHeader("retry-after", "1");
      sendJson(res, 429, { error: "rate_limited" });
      return;
    }

    const url = req.url ?? "/";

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
      const session_id =
        typeof parsed.session_id === "string" && parsed.session_id.length > 0
          ? parsed.session_id
          : `sess-${randomUUID()}`;
      const cwd = typeof parsed.cwd === "string" ? parsed.cwd : undefined;

      // Scope gate: a caller-provided session_id that belongs to a different
      // "own"-scoped owner is forbidden.
      if (matched.scope === "own") {
        const existing = sessionOwner.get(session_id);
        if (existing && existing !== matched.key) {
          sendJson(res, 403, { error: "forbidden", reason: "session_scope" });
          return;
        }
      }

      try {
        const runtime = await opts.pool.acquire(session_id, () =>
          opts.runtimeFactory({
            session_id,
            ...(cwd !== undefined ? { cwd } : {}),
            onEvent: (event) => opts.pool.emit(session_id, event),
          }),
        );
        // Record ownership for scope enforcement across future calls.
        if (!sessionOwner.has(session_id)) sessionOwner.set(session_id, matched.key);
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
        const owner = sessionOwner.get(id);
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
        sseResponses.add(res);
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
          sseResponses.delete(res);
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
      await new Promise<void>((resolve) => s.listen(desiredPort, host, resolve));
      const addr = s.address() as AddressInfo;
      port = addr.port;
      address = addr.address;
      return { port: addr.port, host: addr.address };
    },
    async stop() {
      if (!server) return;
      // Send the shutdown frame + close SSE responses first.
      for (const r of sseResponses) {
        try {
          r.write(`data: ${JSON.stringify({ type: "server_closing" })}\n\n`);
          r.end();
        } catch {
          /* */
        }
      }
      sseResponses.clear();
      const s = server;
      server = null;
      await new Promise<void>((resolve) => s.close(() => resolve()));
      await opts.pool.close();
      sessionOwner.clear();
    },
  };
}

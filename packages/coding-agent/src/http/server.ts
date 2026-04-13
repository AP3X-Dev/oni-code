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

export interface HttpServerOpts<R extends HttpServerPromptingRuntime> {
  /** Caller-supplied runtime factory. Responsible for wiring `onEvent`. */
  runtimeFactory: (args: HttpRuntimeFactoryArgs) => Promise<R>;
  /** Pool of live runtimes. */
  pool: SessionPool<R>;
  /** Allowed API keys. All requests require one of these. */
  apiKeys: readonly string[];
  /** Max request body bytes (non-SSE). Default 1 MiB. */
  maxBodyBytes?: number;
}

export interface HttpServerHandle {
  start(port?: number, host?: string): Promise<{ port: number; host: string }>;
  stop(): Promise<void>;
  readonly port: number | null;
  readonly address: string | null;
}

function timingSafeKeyMatch(provided: string, allowed: readonly string[]): boolean {
  if (!provided) return false;
  const pb = Buffer.from(provided, "utf8");
  let match = false;
  for (const key of allowed) {
    const kb = Buffer.from(key, "utf8");
    if (kb.length !== pb.length) continue;
    if (timingSafeEqual(kb, pb)) match = true;
  }
  return match;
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

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const apiKey = req.headers["x-api-key"];
    const keyStr = Array.isArray(apiKey) ? apiKey[0] ?? "" : apiKey ?? "";
    if (!timingSafeKeyMatch(keyStr, opts.apiKeys)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    const url = req.url ?? "/";
    const method = (req.method ?? "GET").toUpperCase();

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
      const s = createServer((req, res) => {
        handle(req, res).catch((e) => {
          try {
            sendJson(res, 500, { error: "internal", message: (e as Error).message });
          } catch {
            /* */
          }
        });
      });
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
    },
  };
}

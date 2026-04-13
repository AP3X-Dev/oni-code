import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Agent, request as httpsRequest } from "node:https";
import {
  createHttpServer,
  type HttpServerHandle,
  type HttpServerPromptingRuntime,
} from "../../src/http/server.js";
import { SessionPool, type PooledEvent } from "../../src/http/session-pool.js";

/**
 * S20-adjacent TLS — boots the HTTP server over HTTPS with a real
 * self-signed cert pinned in the fixtures directory, then verifies a
 * real request round-trips.
 *
 * The fixture cert is a static RSA-2048 self-signed keypair for
 * CN=localhost / SAN=DNS:localhost, IP:127.0.0.1. Regenerate via:
 *   MSYS_NO_PATHCONV=1 openssl req -x509 -newkey rsa:2048 \
 *     -keyout tls-key.pem -out tls-cert.pem -days 36500 -nodes \
 *     -subj "/CN=localhost" \
 *     -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"
 */

class FakeRuntime implements HttpServerPromptingRuntime {
  destroyed = false;
  isInFlight = false;
  constructor(_onEvent: (e: PooledEvent) => void) {
    void _onEvent;
  }
  async prompt(_: { text: string }): Promise<void> {}
  followUpMsg(_: string): void {}
  abort(): void {}
  async destroy(): Promise<void> {
    this.destroyed = true;
  }
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(__dirname, "fixtures");
const TLS_KEY = readFileSync(join(FIXTURE_DIR, "tls-key.pem"), "utf8");
const TLS_CERT = readFileSync(join(FIXTURE_DIR, "tls-cert.pem"), "utf8");

let handle: HttpServerHandle | null = null;
afterEach(async () => {
  if (handle) {
    await handle.stop();
    handle = null;
  }
});

async function request(opts: {
  host: string;
  port: number;
  path: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  const agent = new Agent({ rejectUnauthorized: false });
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: opts.host,
        port: opts.port,
        path: opts.path,
        method: opts.method,
        headers: opts.headers ?? {},
        agent,
      },
      (r) => {
        let body = "";
        r.setEncoding("utf8");
        r.on("data", (d: string) => (body += d));
        r.on("end", () => resolve({ status: r.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("HTTP server — TLS", () => {
  it("listens over HTTPS and honours auth", async () => {
    const pool = new SessionPool<FakeRuntime>();
    const h = createHttpServer<FakeRuntime>({
      pool,
      apiKeys: ["tls-key"],
      runtimeFactory: async ({ onEvent }) => new FakeRuntime(onEvent),
      tls: { key: TLS_KEY, cert: TLS_CERT },
    });
    handle = h;
    const addr = await h.start();

    // Unauth → 401.
    const r1 = await request({
      host: addr.host,
      port: addr.port,
      path: "/v1/task",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "x" }),
    });
    expect(r1.status).toBe(401);

    // Auth → 202.
    const r2 = await request({
      host: addr.host,
      port: addr.port,
      path: "/v1/task",
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "tls-key" },
      body: JSON.stringify({ text: "hello over tls" }),
    });
    expect(r2.status).toBe(202);
    expect(JSON.parse(r2.body).session_id).toMatch(/^sess-/);
  }, 15_000);
});

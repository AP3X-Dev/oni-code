import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { fetchUrl, WebError, validateScheme } from "../../src/web/fetcher.js";
import { defaultSettings } from "../../src/defaults.js";

type Handler = (req: Parameters<Parameters<typeof createServer>[0]>[0], res: Parameters<Parameters<typeof createServer>[0]>[1]) => void;

async function startServer(handler: Handler): Promise<{ url: string; close: () => Promise<void>; srv: Server }> {
  const srv = createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  if (typeof addr === "string" || !addr) throw new Error("no address");
  const url = `http://127.0.0.1:${addr.port}`;
  return {
    url,
    srv,
    close: () =>
      new Promise<void>((resolve) => {
        srv.close(() => resolve());
      }),
  };
}

const baseSettings = () => ({
  ...defaultSettings().web,
  enabled: true,
  default_fetch_timeout_ms: 1_000,
  hard_fetch_timeout_ms: 2_000,
  default_max_bytes: 4_096,
  hard_max_bytes: 64 * 1024,
});

describe("S16 — validateScheme", () => {
  it("rejects ftp://", () => {
    expect(() => validateScheme("ftp://x", ["https", "http"])).toThrow(
      /not in allowed_schemes/,
    );
  });
  it("rejects malformed URL", () => {
    expect(() => validateScheme("not a url", ["https", "http"])).toThrow(/malformed/);
  });
  it("accepts http + https", () => {
    expect(() => validateScheme("https://x", ["https", "http"])).not.toThrow();
    expect(() => validateScheme("http://x", ["https", "http"])).not.toThrow();
  });
});

describe("S16 — fetchUrl", () => {
  let server: Awaited<ReturnType<typeof startServer>> | null = null;
  beforeEach(() => {
    server = null;
  });
  afterEach(async () => {
    if (server) await server.close();
  });

  it("happy path — JSON is pretty-printed", async () => {
    server = await startServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ a: 1, b: "two" }));
    });
    const r = await fetchUrl(server.url + "/x", baseSettings());
    expect(r.status).toBe(200);
    expect(r.content).toContain('"a": 1');
    expect(r.truncated).toBe(false);
  });

  it("HTML is converted to markdown (headings + links)", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<html><body><h1>Title</h1><p>para with <a href="https://x.dev/a">link</a></p><script>bad()</script></body></html>`,
      );
    });
    const r = await fetchUrl(server.url, baseSettings());
    expect(r.content).toContain("# Title");
    expect(r.content).toContain("[link](https://x.dev/a)");
    expect(r.content).not.toContain("bad()");
  });

  it("follows 302 redirects", async () => {
    server = await startServer((req, res) => {
      if (req.url === "/one") {
        res.writeHead(302, { location: "/two" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("final");
    });
    const r = await fetchUrl(server.url + "/one", baseSettings());
    expect(r.content).toBe("final");
    expect(r.final_url.endsWith("/two")).toBe(true);
  });

  it("truncates at max_bytes with sentinel", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("a".repeat(10_000));
    });
    const r = await fetchUrl(server.url, baseSettings(), { max_bytes: 256 });
    expect(r.truncated).toBe(true);
    expect(r.content).toMatch(/truncated at 256 bytes/);
  });

  it("times out slow responses", async () => {
    server = await startServer(() => {
      // hang forever
    });
    await expect(
      fetchUrl(server.url, baseSettings(), { timeout_ms: 150 }),
    ).rejects.toMatchObject({ code: "EWEB_TIMEOUT" });
  });

  it("refuses binary content-types", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    });
    await expect(fetchUrl(server.url, baseSettings())).rejects.toMatchObject({
      code: "EWEB_BINARY_REFUSED",
    });
  });

  it("surfaces non-2xx as EWEB_HTTP", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("missing");
    });
    await expect(fetchUrl(server.url, baseSettings())).rejects.toMatchObject({
      code: "EWEB_HTTP",
    });
  });

  it("rejects body over hard_max_bytes with EWEB_TOO_LARGE", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("a".repeat(200_000));
    });
    const settings = { ...baseSettings(), hard_max_bytes: 10_000 };
    await expect(fetchUrl(server.url, settings)).rejects.toMatchObject({
      code: "EWEB_TOO_LARGE",
    });
  });

  it("rejects blocked scheme", async () => {
    await expect(
      fetchUrl("ftp://example.com/x", baseSettings()),
    ).rejects.toMatchObject({ code: "EWEB_BLOCKED" });
  });

  it("empty url rejected as EWEB_INVALID_ARG", async () => {
    await expect(fetchUrl("", baseSettings())).rejects.toBeInstanceOf(WebError);
  });
});

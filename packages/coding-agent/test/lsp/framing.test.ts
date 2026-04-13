import { describe, expect, it } from "vitest";
import { LspFramingParser, encodeFrame } from "../../src/lsp/framing.js";

describe("S15 framing — encodeFrame", () => {
  it("prepends Content-Length for UTF-8 JSON body", () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const frame = encodeFrame(body);
    const asText = frame.toString("utf8");
    const bytes = Buffer.byteLength(body, "utf8");
    expect(asText.startsWith(`Content-Length: ${bytes}\r\n\r\n`)).toBe(true);
    expect(asText.endsWith(body)).toBe(true);
  });

  it("handles multi-byte UTF-8 correctly (emoji in body)", () => {
    const body = JSON.stringify({ msg: "hi 👋" });
    const frame = encodeFrame(body);
    const asText = frame.toString("utf8");
    const bytes = Buffer.byteLength(body, "utf8");
    expect(asText.startsWith(`Content-Length: ${bytes}\r\n\r\n`)).toBe(true);
    expect(bytes).toBeGreaterThan(body.length); // emoji = 4 bytes
  });
});

describe("S15 framing — LspFramingParser", () => {
  it("decodes a single whole frame", () => {
    const parser = new LspFramingParser();
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" });
    parser.push(encodeFrame(body));
    const msgs = parser.drain();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.body).toBe(body);
    expect(msgs[0]!.headers["content-length"]).toBe(String(body.length));
    expect(parser.pendingBytes()).toBe(0);
  });

  it("decodes two frames pushed as one chunk", () => {
    const parser = new LspFramingParser();
    const a = JSON.stringify({ id: 1 });
    const b = JSON.stringify({ id: 2 });
    parser.push(Buffer.concat([encodeFrame(a), encodeFrame(b)]));
    const msgs = parser.drain();
    expect(msgs.map((m) => m.body)).toEqual([a, b]);
  });

  it("handles frame split across chunks (header then body)", () => {
    const parser = new LspFramingParser();
    const body = JSON.stringify({ id: 42 });
    const frame = encodeFrame(body);
    parser.push(frame.slice(0, 6)); // partial header
    expect(parser.drain()).toEqual([]);
    parser.push(frame.slice(6, frame.indexOf("\r\n\r\n") + 4)); // finish header, no body yet
    expect(parser.drain()).toEqual([]);
    parser.push(frame.slice(frame.indexOf("\r\n\r\n") + 4)); // rest
    const msgs = parser.drain();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.body).toBe(body);
  });

  it("handles body split across chunks", () => {
    const parser = new LspFramingParser();
    const body = JSON.stringify({ id: 7, data: "x".repeat(50) });
    const frame = encodeFrame(body);
    const mid = frame.length - 10;
    parser.push(frame.slice(0, mid));
    expect(parser.drain()).toEqual([]);
    parser.push(frame.slice(mid));
    const msgs = parser.drain();
    expect(msgs[0]!.body).toBe(body);
  });

  it("skips a malformed header block (no Content-Length) and keeps parsing", () => {
    const parser = new LspFramingParser();
    const junk = Buffer.from("Weird: header\r\n\r\n", "ascii");
    const body = JSON.stringify({ id: 9 });
    parser.push(Buffer.concat([junk, encodeFrame(body)]));
    const msgs = parser.drain();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.body).toBe(body);
  });
});

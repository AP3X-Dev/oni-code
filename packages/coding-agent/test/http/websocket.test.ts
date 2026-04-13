import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import {
  computeAcceptKey,
  encodeTextFrame,
  encodeCloseFrame,
  WsFrameParser,
  WsConnection,
} from "../../src/http/websocket.js";

/**
 * Test-only fake socket. EventEmitter for "data" / "close" / "error" so
 * tests can pump inbound bytes via `emit("data", buf)` without writes
 * looping back the way PassThrough would. Tracks all writes for outbound
 * assertions.
 */
class FakeSocket extends EventEmitter {
  readonly written: Buffer[] = [];
  ended = false;
  write(chunk: Buffer): boolean {
    this.written.push(chunk);
    return true;
  }
  end(): void {
    this.ended = true;
    this.emit("end");
  }
  outbound(): Buffer {
    return Buffer.concat(this.written);
  }
}

describe("http/websocket — RFC 6455 framer", () => {
  describe("computeAcceptKey", () => {
    it("matches the RFC 6455 §1.3 known vector", () => {
      // dGhlIHNhbXBsZSBub25jZQ== → s3pPLMBiTxaQ9kYGzzhZRbK+xOo=
      expect(computeAcceptKey("dGhlIHNhbXBsZSBub25jZQ==")).toBe(
        "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
      );
    });
  });

  describe("WsFrameParser — inbound (client → server, masked)", () => {
    it("parses a single short masked text frame", () => {
      const text = "Hello";
      const mask = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
      const masked = Buffer.from(text, "utf8").map((b, i) => b ^ mask[i % 4]!);
      const frame = Buffer.concat([
        Buffer.from([0x81, 0x80 | text.length]),
        mask,
        Buffer.from(masked),
      ]);
      const parser = new WsFrameParser();
      const frames = parser.feed(frame);
      expect(frames).toHaveLength(1);
      expect(frames[0]!.fin).toBe(true);
      expect(frames[0]!.opcode).toBe(0x1);
      expect(frames[0]!.payload.toString("utf8")).toBe("Hello");
    });

    it("parses a 16-bit-length payload", () => {
      const len = 200;
      const text = "x".repeat(len);
      const mask = Buffer.from([0x01, 0x02, 0x03, 0x04]);
      const masked = Buffer.from(text, "utf8").map((b, i) => b ^ mask[i % 4]!);
      const header = Buffer.alloc(4);
      header.writeUInt8(0x81, 0);
      header.writeUInt8(0x80 | 126, 1);
      header.writeUInt16BE(len, 2);
      const frame = Buffer.concat([header, mask, Buffer.from(masked)]);
      const parser = new WsFrameParser();
      const frames = parser.feed(frame);
      expect(frames).toHaveLength(1);
      expect(frames[0]!.payload.length).toBe(len);
      expect(frames[0]!.payload.toString("utf8")).toBe(text);
    });

    it("buffers across feeds when a frame is split mid-header", () => {
      const text = "Hi";
      const mask = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]);
      const masked = Buffer.from(text, "utf8").map((b, i) => b ^ mask[i % 4]!);
      const frame = Buffer.concat([
        Buffer.from([0x81, 0x80 | text.length]),
        mask,
        Buffer.from(masked),
      ]);
      const parser = new WsFrameParser();
      // Split inside the masking key.
      expect(parser.feed(frame.subarray(0, 4))).toHaveLength(0);
      const frames = parser.feed(frame.subarray(4));
      expect(frames).toHaveLength(1);
      expect(frames[0]!.payload.toString("utf8")).toBe("Hi");
    });

    it("parses two frames concatenated in one chunk", () => {
      const mkFrame = (s: string) => {
        const mask = Buffer.from([1, 2, 3, 4]);
        const m = Buffer.from(s, "utf8").map((b, i) => b ^ mask[i % 4]!);
        return Buffer.concat([
          Buffer.from([0x81, 0x80 | s.length]),
          mask,
          Buffer.from(m),
        ]);
      };
      const buf = Buffer.concat([mkFrame("foo"), mkFrame("bar")]);
      const parser = new WsFrameParser();
      const frames = parser.feed(buf);
      expect(frames).toHaveLength(2);
      expect(frames[0]!.payload.toString("utf8")).toBe("foo");
      expect(frames[1]!.payload.toString("utf8")).toBe("bar");
    });

    it("decodes a close frame with code + reason", () => {
      const code = 1000;
      const reason = "bye";
      const payload = Buffer.alloc(2 + reason.length);
      payload.writeUInt16BE(code, 0);
      payload.write(reason, 2, "utf8");
      const mask = Buffer.from([5, 6, 7, 8]);
      const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
      const frame = Buffer.concat([
        Buffer.from([0x88, 0x80 | payload.length]),
        mask,
        masked,
      ]);
      const parser = new WsFrameParser();
      const frames = parser.feed(frame);
      expect(frames).toHaveLength(1);
      expect(frames[0]!.opcode).toBe(0x8);
      expect(frames[0]!.payload.readUInt16BE(0)).toBe(1000);
      expect(frames[0]!.payload.subarray(2).toString("utf8")).toBe("bye");
    });
  });

  describe("encode (server → client, unmasked)", () => {
    it("encodes a short text frame with no mask bit set", () => {
      const f = encodeTextFrame("hi");
      expect(f[0]).toBe(0x81); // FIN + text
      expect(f[1]).toBe(2); // length, MASK bit clear
      expect(f.subarray(2).toString("utf8")).toBe("hi");
    });

    it("encodes a 16-bit-length text frame", () => {
      const text = "y".repeat(200);
      const f = encodeTextFrame(text);
      expect(f[0]).toBe(0x81);
      expect(f[1]).toBe(126);
      expect(f.readUInt16BE(2)).toBe(200);
      expect(f.subarray(4).toString("utf8")).toBe(text);
    });

    it("encodes a 64-bit-length text frame", () => {
      const text = "z".repeat(70_000);
      const f = encodeTextFrame(text);
      expect(f[0]).toBe(0x81);
      expect(f[1]).toBe(127);
      // 64-bit length, big-endian. JS Buffer doesn't ship readUInt64;
      // we read the low 32 bits since 70_000 fits comfortably.
      expect(f.readUInt32BE(2)).toBe(0);
      expect(f.readUInt32BE(6)).toBe(70_000);
      expect(f.subarray(10, 14).toString("utf8")).toBe("zzzz");
    });

    it("encodes a close frame with code + reason", () => {
      const f = encodeCloseFrame(1001, "going away");
      expect(f[0]).toBe(0x88); // FIN + close
      expect(f[1]).toBe(2 + "going away".length);
      expect(f.readUInt16BE(2)).toBe(1001);
      expect(f.subarray(4).toString("utf8")).toBe("going away");
    });
  });

  describe("WsConnection — high-level wrapper", () => {
    it("emits onMessage for inbound text frames", () => {
      const sock = new FakeSocket();
      const conn = new WsConnection(sock as never);
      const seen: string[] = [];
      conn.onMessage((t) => seen.push(t));
      const mask = Buffer.from([1, 1, 1, 1]);
      const text = "ping-msg";
      const masked = Buffer.from(text, "utf8").map((b, i) => b ^ mask[i % 4]!);
      const frame = Buffer.concat([
        Buffer.from([0x81, 0x80 | text.length]),
        mask,
        Buffer.from(masked),
      ]);
      sock.emit("data", frame);
      expect(seen).toEqual(["ping-msg"]);
    });

    it("auto-replies pong for inbound ping frames", () => {
      const sock = new FakeSocket();
      const conn = new WsConnection(sock as never);
      void conn;
      const pingPayload = Buffer.from("hb");
      const mask = Buffer.from([2, 2, 2, 2]);
      const masked = Buffer.from(pingPayload.map((b, i) => b ^ mask[i % 4]!));
      const ping = Buffer.concat([
        Buffer.from([0x89, 0x80 | pingPayload.length]),
        mask,
        masked,
      ]);
      sock.emit("data", ping);
      const pong = sock.outbound();
      expect(pong[0]).toBe(0x8a);
      expect(pong[1]).toBe(pingPayload.length);
      expect(pong.subarray(2, 2 + pingPayload.length).toString("utf8")).toBe("hb");
    });

    it("send writes a text frame over the socket", () => {
      const sock = new FakeSocket();
      const conn = new WsConnection(sock as never);
      conn.send("hello");
      const f = sock.outbound();
      expect(f[0]).toBe(0x81);
      expect(f[1]).toBe(5);
      expect(f.subarray(2).toString("utf8")).toBe("hello");
    });

    it("close writes a close frame and ends the socket", () => {
      const sock = new FakeSocket();
      const conn = new WsConnection(sock as never);
      conn.close(1000, "ok");
      const f = sock.outbound();
      expect(f[0]).toBe(0x88);
      expect(f.readUInt16BE(2)).toBe(1000);
      expect(f.subarray(4).toString("utf8")).toBe("ok");
      expect(sock.ended).toBe(true);
    });

    it("emits onClose when peer sends a close frame", () => {
      const sock = new FakeSocket();
      const conn = new WsConnection(sock as never);
      let closeCode: number | null = null;
      let closeReason = "";
      conn.onClose((code, reason) => {
        closeCode = code;
        closeReason = reason;
      });
      const reason = "peer";
      const payload = Buffer.alloc(2 + reason.length);
      payload.writeUInt16BE(1001, 0);
      payload.write(reason, 2);
      const mask = Buffer.from([0, 0, 0, 0]);
      const close = Buffer.concat([
        Buffer.from([0x88, 0x80 | payload.length]),
        mask,
        payload,
      ]);
      sock.emit("data", close);
      expect(closeCode).toBe(1001);
      expect(closeReason).toBe("peer");
    });
  });
});

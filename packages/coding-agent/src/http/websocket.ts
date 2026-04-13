/**
 * Slice B — RFC 6455 WebSocket framing (hand-rolled, no external deps).
 *
 * Implements the subset needed for the `/v1/session/:id/ws` upgrade:
 *
 *   - Handshake helper (`computeAcceptKey`) — SHA-1 of
 *     `Sec-WebSocket-Key + WS_GUID`, base64-encoded.
 *   - Stateful inbound frame parser (`WsFrameParser`) — masked client
 *     frames with 7/16/64-bit payload lengths. Buffers across feeds so
 *     callers can pump arbitrary TCP chunks. Control frames (close /
 *     ping / pong) are surfaced alongside data frames; opcode 0x0
 *     (continuation) is handled by `WsConnection`.
 *   - Outbound encoders (`encodeTextFrame`, `encodeCloseFrame`,
 *     `encodeControlFrame`) — server side; mask bit clear (servers
 *     don't mask per RFC 6455 §5.3).
 *   - High-level `WsConnection` glue: routes inbound text → onMessage,
 *     auto-replies pong on ping, surfaces close to onClose, exposes
 *     `send` / `close` for outbound.
 *
 * Out of scope (Slice B non-goals): binary frames, permessage-deflate,
 * subprotocol negotiation, fragmented server→client frames.
 */

import { createHash, randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";

/** RFC 6455 §1.3 — magic GUID concatenated with the client key. */
export const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export const OP_CONTINUATION = 0x0;
export const OP_TEXT = 0x1;
export const OP_BINARY = 0x2;
export const OP_CLOSE = 0x8;
export const OP_PING = 0x9;
export const OP_PONG = 0xa;

export interface ParsedFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

export function computeAcceptKey(secWebSocketKey: string): string {
  return createHash("sha1").update(secWebSocketKey + WS_GUID).digest("base64");
}

// ---------------------------------------------------------------- parser

/**
 * Stateful RFC 6455 frame parser. Feed arbitrary TCP chunks; returns
 * any complete frames. Holds the remainder until enough bytes arrive.
 */
export class WsFrameParser {
  private buf: Buffer = Buffer.alloc(0);

  feed(chunk: Buffer): ParsedFrame[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const out: ParsedFrame[] = [];
    while (true) {
      const result = this.tryParseOne();
      if (!result) break;
      out.push(result);
    }
    return out;
  }

  private tryParseOne(): ParsedFrame | null {
    const buf = this.buf;
    if (buf.length < 2) return null;
    const b0 = buf[0]!;
    const b1 = buf[1]!;
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let offset = 2;
    if (payloadLen === 126) {
      if (buf.length < offset + 2) return null;
      payloadLen = buf.readUInt16BE(offset);
      offset += 2;
    } else if (payloadLen === 127) {
      if (buf.length < offset + 8) return null;
      const hi = buf.readUInt32BE(offset);
      const lo = buf.readUInt32BE(offset + 4);
      // We cap at 2^53-1; for our use case (JSON event frames) anything
      // approaching that is already outside design parameters.
      payloadLen = hi * 0x1_0000_0000 + lo;
      offset += 8;
    }
    let mask: Buffer | null = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      mask = buf.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + payloadLen) return null;
    let payload = buf.subarray(offset, offset + payloadLen);
    if (mask) {
      const unmasked = Buffer.alloc(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        unmasked[i] = payload[i]! ^ mask[i % 4]!;
      }
      payload = unmasked;
    } else {
      // copy so future buffer mutations don't affect emitted payload
      payload = Buffer.from(payload);
    }
    this.buf = buf.subarray(offset + payloadLen);
    return { fin, opcode, payload };
  }
}

// ---------------------------------------------------------------- encoder

function encodeFrame(opcode: number, payload: Buffer, mask: boolean): Buffer {
  const len = payload.length;
  const lenBits = len < 126 ? len : len < 0x10000 ? 126 : 127;
  let headerLen = 2;
  if (lenBits === 126) headerLen += 2;
  else if (lenBits === 127) headerLen += 8;
  if (mask) headerLen += 4;
  const header = Buffer.alloc(headerLen);
  header.writeUInt8(0x80 | opcode, 0);
  header.writeUInt8((mask ? 0x80 : 0x00) | lenBits, 1);
  let off = 2;
  if (lenBits === 126) {
    header.writeUInt16BE(len, off);
    off += 2;
  } else if (lenBits === 127) {
    // Split into hi/lo 32-bit halves; JS Buffer lacks a native UInt64
    // writer until BigInt-only APIs which we don't need here.
    const hi = Math.floor(len / 0x1_0000_0000);
    const lo = len >>> 0;
    header.writeUInt32BE(hi, off);
    header.writeUInt32BE(lo, off + 4);
    off += 8;
  }
  let body = payload;
  if (mask) {
    const key = randomBytes(4);
    key.copy(header, off);
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i]! ^ key[i % 4]!;
    body = masked;
  }
  return Buffer.concat([header, body]);
}

export function encodeTextFrame(text: string, mask = false): Buffer {
  return encodeFrame(OP_TEXT, Buffer.from(text, "utf8"), mask);
}

export function encodeCloseFrame(code = 1000, reason = "", mask = false): Buffer {
  const reasonBuf = Buffer.from(reason, "utf8");
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return encodeFrame(OP_CLOSE, payload, mask);
}

export function encodeControlFrame(opcode: number, payload: Buffer, mask = false): Buffer {
  return encodeFrame(opcode, payload, mask);
}

// ---------------------------------------------------------------- connection

export interface WsConnectionOpts {
  /**
   * Whether outbound frames should be masked. Server side: false.
   * (Clients per RFC 6455 §5.3 must mask, but our hand-rolled client in
   * tests sets this true.) Defaults to false.
   */
  mask?: boolean;
}

type MessageHandler = (text: string) => void;
type CloseHandler = (code: number | null, reason: string) => void;
type ErrorHandler = (err: Error) => void;

/**
 * Glues the frame parser to a duplex socket and exposes a send / close
 * surface. Handles control frames internally (auto-pong on ping,
 * close-frame echo + socket end on peer close).
 *
 * Continuation frames (opcode 0x0) are reassembled across consecutive
 * fragments of the same message. We only emit `onMessage` once a
 * fragmented sequence completes (fin=true).
 */
export class WsConnection {
  private parser = new WsFrameParser();
  private messageCb: MessageHandler | null = null;
  private closeCb: CloseHandler | null = null;
  private errorCb: ErrorHandler | null = null;
  private closed = false;
  private fragmentBuf: Buffer[] = [];
  private fragmentOpcode: number | null = null;
  /**
   * Inbound text messages received before `onMessage` is registered.
   * Drained as soon as a handler attaches. Without this, frames that
   * arrive in the same TCP packet as the 101 handshake response (e.g.
   * a replayed buffered tail) get dropped.
   */
  private pendingMessages: string[] = [];

  private readonly mask: boolean;

  constructor(private socket: Duplex, opts: WsConnectionOpts = {}) {
    this.mask = opts.mask ?? false;
    this.socket.on("data", (chunk: Buffer) => this.onData(chunk));
    this.socket.on("close", () => this.onSocketClose());
    this.socket.on("error", (err) => {
      if (this.errorCb) this.errorCb(err);
    });
  }

  onMessage(cb: MessageHandler): void {
    this.messageCb = cb;
    if (this.pendingMessages.length > 0) {
      const drain = this.pendingMessages;
      this.pendingMessages = [];
      for (const m of drain) {
        try {
          cb(m);
        } catch (err) {
          if (this.errorCb) this.errorCb(err as Error);
        }
      }
    }
  }
  onClose(cb: CloseHandler): void {
    this.closeCb = cb;
  }
  onError(cb: ErrorHandler): void {
    this.errorCb = cb;
  }

  send(text: string): void {
    if (this.closed) return;
    try {
      this.socket.write(encodeTextFrame(text, this.mask));
    } catch (err) {
      if (this.errorCb) this.errorCb(err as Error);
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.write(encodeCloseFrame(code, reason, this.mask));
    } catch {
      /* socket may already be torn down */
    }
    try {
      this.socket.end();
    } catch {
      /* */
    }
  }

  private onData(chunk: Buffer): void {
    let frames: ParsedFrame[];
    try {
      frames = this.parser.feed(chunk);
    } catch (err) {
      if (this.errorCb) this.errorCb(err as Error);
      this.close(1002, "protocol_error");
      return;
    }
    for (const f of frames) this.handleFrame(f);
  }

  private handleFrame(frame: ParsedFrame): void {
    const { fin, opcode, payload } = frame;
    // Control frames (0x8/0x9/0xa) are never fragmented per §5.4.
    if (opcode === OP_PING) {
      try {
        this.socket.write(encodeControlFrame(OP_PONG, payload, this.mask));
      } catch {
        /* */
      }
      return;
    }
    if (opcode === OP_PONG) {
      // No-op; could surface for liveness if a heartbeat layer needs it.
      return;
    }
    if (opcode === OP_CLOSE) {
      let code: number | null = null;
      let reason = "";
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        if (payload.length > 2) reason = payload.subarray(2).toString("utf8");
      }
      // Echo close back (RFC 6455 §5.5.1) then end. Avoid re-entering
      // close() so we don't double-end the socket while still in the
      // close handshake.
      if (!this.closed) {
        this.closed = true;
        try {
          this.socket.write(encodeCloseFrame(code ?? 1000, reason, this.mask));
        } catch {
          /* */
        }
        try {
          this.socket.end();
        } catch {
          /* */
        }
      }
      if (this.closeCb) this.closeCb(code, reason);
      return;
    }
    if (opcode === OP_BINARY) {
      // We don't accept binary; close per §5.6 / §7.4.1 1003.
      this.close(1003, "binary_not_supported");
      return;
    }
    if (opcode === OP_TEXT) {
      if (fin) {
        this.deliver(payload.toString("utf8"));
      } else {
        this.fragmentOpcode = OP_TEXT;
        this.fragmentBuf.push(payload);
      }
      return;
    }
    if (opcode === OP_CONTINUATION) {
      if (this.fragmentOpcode === null) {
        this.close(1002, "unexpected_continuation");
        return;
      }
      this.fragmentBuf.push(payload);
      if (fin && this.fragmentOpcode === OP_TEXT) {
        const full = Buffer.concat(this.fragmentBuf).toString("utf8");
        this.fragmentBuf = [];
        this.fragmentOpcode = null;
        this.deliver(full);
      }
      return;
    }
    // Reserved / unsupported opcode — protocol error per §5.2.
    this.close(1002, "unsupported_opcode");
  }

  private deliver(text: string): void {
    if (!this.messageCb) {
      this.pendingMessages.push(text);
      return;
    }
    try {
      this.messageCb(text);
    } catch (err) {
      if (this.errorCb) this.errorCb(err as Error);
    }
  }

  private onSocketClose(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.closeCb) this.closeCb(null, "");
  }
}

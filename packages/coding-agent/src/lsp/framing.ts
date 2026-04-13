/**
 * S15 — LSP JSON-RPC framing over byte streams. LSP wire format:
 *
 *     Content-Length: <N>\r\n
 *     [Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n]
 *     \r\n
 *     <N bytes of UTF-8 JSON>
 *
 * The framer keeps a byte buffer and yields whole message payloads as they
 * complete. Headers other than `Content-Length` are read but ignored.
 */

export interface LspFramedMessage {
  /** Raw JSON body as a UTF-8 string. Callers JSON.parse on their schedule. */
  body: string;
  /** Header map with lowercased keys (useful for diagnostics). */
  headers: Record<string, string>;
}

/**
 * Encode a JSON body into the Content-Length framed wire form. Returns a
 * `Buffer` ready to `child.stdin.write`.
 */
export function encodeFrame(body: string): Buffer {
  const payload = Buffer.from(body, "utf8");
  const header = Buffer.from(
    `Content-Length: ${payload.length}\r\n\r\n`,
    "ascii",
  );
  return Buffer.concat([header, payload]);
}

/**
 * Stateful byte-level parser. Feed `Buffer` chunks via `push(chunk)`; drain
 * completed messages via `drain()`. Safe against chunk boundaries that split
 * headers or bodies.
 */
export class LspFramingParser {
  private buf: Buffer = Buffer.alloc(0);
  private completed: LspFramedMessage[] = [];

  push(chunk: Buffer): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    this.tick();
  }

  drain(): LspFramedMessage[] {
    const out = this.completed;
    this.completed = [];
    return out;
  }

  /** Bytes retained in the internal buffer (for diagnostics / leak checks). */
  pendingBytes(): number {
    return this.buf.length;
  }

  private tick(): void {
    while (this.buf.length > 0) {
      const headerEnd = this.buf.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const headerBytes = this.buf.slice(0, headerEnd);
      const headers = parseHeaders(headerBytes.toString("ascii"));
      const contentLengthStr = headers["content-length"];
      if (contentLengthStr === undefined) {
        // Skip malformed frame; advance past the \r\n\r\n and keep going.
        this.buf = this.buf.slice(headerEnd + 4);
        continue;
      }
      const contentLength = Number.parseInt(contentLengthStr, 10);
      if (!Number.isFinite(contentLength) || contentLength < 0) {
        this.buf = this.buf.slice(headerEnd + 4);
        continue;
      }
      const bodyStart = headerEnd + 4;
      if (this.buf.length < bodyStart + contentLength) return; // wait for more
      const body = this.buf
        .slice(bodyStart, bodyStart + contentLength)
        .toString("utf8");
      this.completed.push({ body, headers });
      this.buf = this.buf.slice(bodyStart + contentLength);
    }
  }
}

function parseHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split("\r\n")) {
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    out[key] = value;
  }
  return out;
}

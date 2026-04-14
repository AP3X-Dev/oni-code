/**
 * Per-session connection registry.
 *
 * Today's in-process impl tracks `Set<ServerResponse>` (SSE) and
 * `Set<WsConnection>` (WebSocket) inside `createHttpServer`. v0.3 will
 * swap this for a pub/sub layer (Redis Streams or NATS) so a subscriber
 * on worker A sees events emitted by worker B. The interface is the
 * seam — `createHttpServer` delegates SSE and WS lifecycle to any impl.
 *
 * Minimal API on purpose:
 *   - `register_sse(session_id, res)` returns an unsubscriber that the
 *     HTTP layer wires into `res.on("close")`.
 *   - `register_ws(session_id, conn)` same shape for WebSocket.
 *   - `close_all(session_id)` lets the HTTP layer drain connections
 *     during `server.stop()`.
 * Event fan-out is NOT on this interface — the in-process impl piggy-
 * backs on the existing `SessionPool.emit` broadcast. A distributed
 * impl would add a publish hook; callers opt in via v0.3 wiring.
 */

import type { ServerResponse } from "node:http";
import type { WsConnection } from "./websocket.js";

export interface ConnectionRegistry {
  register_sse(session_id: string, res: ServerResponse): () => void;
  register_ws(session_id: string, conn: WsConnection): () => void;
  close_all(session_id: string): void;
  close_all_sessions(): void;
  sse_count(session_id: string): number;
  ws_count(session_id: string): number;
}

interface Entry {
  sse: Set<ServerResponse>;
  ws: Set<WsConnection>;
}

export class InProcessConnectionRegistry implements ConnectionRegistry {
  private readonly entries = new Map<string, Entry>();

  register_sse(session_id: string, res: ServerResponse): () => void {
    const entry = this.ensure(session_id);
    entry.sse.add(res);
    return () => { entry.sse.delete(res); };
  }

  register_ws(session_id: string, conn: WsConnection): () => void {
    const entry = this.ensure(session_id);
    entry.ws.add(conn);
    return () => { entry.ws.delete(conn); };
  }

  close_all(session_id: string): void {
    const entry = this.entries.get(session_id);
    if (!entry) return;
    for (const r of entry.sse) {
      try {
        r.write(`data: ${JSON.stringify({ type: "server_closing" })}\n\n`);
        r.end();
      } catch { /* */ }
    }
    entry.sse.clear();
    for (const c of entry.ws) {
      try { c.close(1001, "server_closing"); } catch { /* */ }
    }
    entry.ws.clear();
    this.entries.delete(session_id);
  }

  close_all_sessions(): void {
    for (const id of Array.from(this.entries.keys())) this.close_all(id);
  }

  sse_count(session_id: string): number {
    return this.entries.get(session_id)?.sse.size ?? 0;
  }

  ws_count(session_id: string): number {
    return this.entries.get(session_id)?.ws.size ?? 0;
  }

  private ensure(session_id: string): Entry {
    let entry = this.entries.get(session_id);
    if (!entry) {
      entry = { sse: new Set(), ws: new Set() };
      this.entries.set(session_id, entry);
    }
    return entry;
  }
}

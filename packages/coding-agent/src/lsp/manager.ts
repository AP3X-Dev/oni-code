/**
 * S15 — LspManager: one-per-runtime registry of live LSP clients. Lazy-starts
 * a client on first reference to a file whose extension matches a seeded
 * config; enforces `max_concurrent_servers` via LRU eviction of the least-
 * recently-used ready client.
 */

import { extname } from "node:path";
import type { LspServerConfig, LspSettings } from "../types.js";
import { LspClient, type LspTransportFactory, LspError } from "./client.js";

export interface LspManagerOptions {
  workspaceRoot: string;
  settings: LspSettings;
  transportFactory?: LspTransportFactory;
  /** Invoked every lifecycle transition — parent runtime bubbles these to RPC. */
  onEvent?: (event: LspManagerEvent) => void;
}

export type LspManagerEvent =
  | { type: "lsp_server_started"; name: string; pid?: number }
  | { type: "lsp_server_stopped"; name: string; reason: "requested" | "evicted" }
  | { type: "lsp_server_crashed"; name: string; exit_code: number | null; stderr_tail: string };

export class LspManager {
  readonly workspaceRoot: string;
  readonly settings: LspSettings;
  private readonly factory?: LspTransportFactory;
  private readonly onEvent?: LspManagerOptions["onEvent"];
  private readonly clients = new Map<string, LspClient>();
  /** LRU order — oldest first. */
  private readonly order: string[] = [];

  constructor(opts: LspManagerOptions) {
    this.workspaceRoot = opts.workspaceRoot;
    this.settings = opts.settings;
    this.factory = opts.transportFactory;
    this.onEvent = opts.onEvent;
  }

  /** Return the config that claims `filePath`'s extension, or null. */
  resolveFor(filePath: string): LspServerConfig | null {
    const ext = extname(filePath).toLowerCase();
    if (!ext) return null;
    for (const cfg of Object.values(this.settings.servers)) {
      if (cfg.extensions.some((e) => e.toLowerCase() === ext)) return cfg;
    }
    return null;
  }

  /** Lazy-start (or return cached) client for `filePath`. */
  async startFor(filePath: string): Promise<LspClient> {
    const cfg = this.resolveFor(filePath);
    if (!cfg) {
      throw new LspError(
        "ELSP_NOT_STARTED",
        `no LSP server config matches '${filePath}'`,
      );
    }
    const existing = this.clients.get(cfg.name);
    if (existing) {
      if (existing.state === "crashed" || existing.state === "stopped") {
        // Re-spawn.
        this.clients.delete(cfg.name);
        const idx = this.order.indexOf(cfg.name);
        if (idx >= 0) this.order.splice(idx, 1);
      } else {
        this.touch(cfg.name);
        return existing;
      }
    }

    // Enforce concurrent cap by LRU-evicting.
    while (this.clients.size >= this.settings.max_concurrent_servers) {
      const oldest = this.order.shift();
      if (!oldest) break;
      const victim = this.clients.get(oldest);
      if (victim) {
        await victim.stop().catch(() => {});
        this.clients.delete(oldest);
        this.onEvent?.({ type: "lsp_server_stopped", name: oldest, reason: "evicted" });
      }
    }

    const client = new LspClient({
      config: cfg,
      workspaceRoot: this.workspaceRoot,
      settings: this.settings,
      transportFactory: this.factory,
      onExit: (exit_code, _signal, stderr_tail) => {
        if (client.state === "crashed") {
          this.onEvent?.({
            type: "lsp_server_crashed",
            name: cfg.name,
            exit_code,
            stderr_tail,
          });
        }
      },
    });
    await client.start();
    this.clients.set(cfg.name, client);
    this.order.push(cfg.name);
    this.onEvent?.({ type: "lsp_server_started", name: cfg.name, pid: client.pid });
    return client;
  }

  list(): Array<{ name: string; state: LspClient["state"]; pid?: number }> {
    return [...this.clients.entries()].map(([name, c]) => ({
      name,
      state: c.state,
      pid: c.pid,
    }));
  }

  async shutdown(name: string): Promise<boolean> {
    const c = this.clients.get(name);
    if (!c) return false;
    await c.stop().catch(() => {});
    this.clients.delete(name);
    const idx = this.order.indexOf(name);
    if (idx >= 0) this.order.splice(idx, 1);
    this.onEvent?.({ type: "lsp_server_stopped", name, reason: "requested" });
    return true;
  }

  async shutdownAll(): Promise<void> {
    const names = [...this.clients.keys()];
    for (const name of names) {
      await this.shutdown(name).catch(() => {});
    }
  }

  private touch(name: string): void {
    const idx = this.order.indexOf(name);
    if (idx >= 0) this.order.splice(idx, 1);
    this.order.push(name);
  }
}

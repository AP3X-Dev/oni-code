/**
 * S15 — LSP client: stdio JSON-RPC peer that speaks the LSP initialization
 * handshake plus request/notify primitives. Transport is abstracted behind
 * `LspTransport` so unit tests can plug in an in-process stream pair; production
 * uses `spawnStdioTransport` to shell out to the configured language-server
 * binary.
 */

import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import type { LspServerConfig, LspSettings } from "../types.js";
import { LspFramingParser, encodeFrame } from "./framing.js";

export type LspClientState =
  | "starting"
  | "ready"
  | "stopping"
  | "stopped"
  | "crashed";

export class LspError extends Error {
  constructor(
    readonly code:
      | "ELSP_NOT_STARTED"
      | "ELSP_TIMEOUT"
      | "ELSP_CRASHED"
      | "ELSP_PROTOCOL"
      | "ELSP_SERVER_ERROR"
      | "ELSP_SERVER_UNAVAILABLE"
      | "ELSP_SHUTDOWN",
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "LspError";
  }
}

/** Bidirectional byte transport to an LSP peer. */
export interface LspTransport {
  /** Send a framed message buffer. Throws/returns synchronously; errors bubble via `onExit`. */
  send(bytes: Buffer): void;
  /** Byte chunks from peer. Called every time stdout yields data. */
  onData(cb: (bytes: Buffer) => void): void;
  /** Invoked once when the peer exits / transport closes. `stderr` is the captured tail. */
  onExit(cb: (code: number | null, signal: string | null, stderr: string) => void): void;
  /** Force-close the transport. Safe to call multiple times. */
  close(): void;
  readonly pid?: number;
}

export type LspTransportFactory = (
  config: LspServerConfig,
  cwd: string,
  maxStderrBytes: number,
) => Promise<LspTransport>;

/** Production transport factory — spawns the configured binary via stdio. */
export const spawnStdioTransport: LspTransportFactory = async (
  config,
  cwd,
  maxStderrBytes,
) => {
  let child;
  try {
    child = spawn(config.command, config.args ?? [], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (e) {
    throw new LspError(
      "ELSP_SERVER_UNAVAILABLE",
      `Failed to spawn '${config.command}': ${(e as Error).message}`,
    );
  }

  const dataCbs: Array<(b: Buffer) => void> = [];
  const exitCbs: Array<(code: number | null, signal: string | null, stderr: string) => void> = [];
  let stderrTail = "";

  child.stdout?.on("data", (chunk: Buffer) => {
    for (const cb of dataCbs) cb(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const s = chunk.toString("utf8");
    stderrTail = (stderrTail + s).slice(-maxStderrBytes);
  });

  let spawnFailed: Error | null = null;
  child.on("error", (e) => {
    spawnFailed = e;
  });
  child.on("exit", (code, signal) => {
    for (const cb of exitCbs) cb(code, signal, stderrTail);
  });

  // Give `spawn` a tick to surface ENOENT synchronously.
  await new Promise((r) => setImmediate(r));
  if (spawnFailed) {
    const err = spawnFailed as Error;
    throw new LspError(
      "ELSP_SERVER_UNAVAILABLE",
      `Failed to spawn '${config.command}': ${err.message}`,
    );
  }

  const transport: LspTransport = {
    pid: child.pid ?? undefined,
    send(bytes) {
      if (!child.stdin || child.stdin.destroyed) {
        throw new LspError("ELSP_CRASHED", "stdin destroyed");
      }
      child.stdin.write(bytes);
    },
    onData(cb) {
      dataCbs.push(cb);
    },
    onExit(cb) {
      exitCbs.push(cb);
    },
    close() {
      try {
        child.stdin?.end();
      } catch {
        /* */
      }
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* */
        }
      }
    },
  };
  return transport;
};

interface PendingRequest {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

export interface LspClientOptions {
  config: LspServerConfig;
  workspaceRoot: string;
  settings: Pick<
    LspSettings,
    "default_timeout_ms" | "default_spawn_timeout_ms" | "max_stderr_bytes" | "shutdown_grace_ms"
  >;
  transportFactory?: LspTransportFactory;
  /** Invoked whenever the peer exits. Manager uses this to mark `crashed`. */
  onExit?: (code: number | null, signal: string | null, stderr: string) => void;
}

export class LspClient {
  readonly config: LspServerConfig;
  readonly workspaceRoot: string;
  state: LspClientState = "starting";
  lastStderr = "";

  private transport?: LspTransport;
  private parser = new LspFramingParser();
  private pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private readonly factory: LspTransportFactory;
  private readonly settings: LspClientOptions["settings"];
  private readonly onExit?: LspClientOptions["onExit"];
  private openFiles = new Set<string>();

  constructor(opts: LspClientOptions) {
    this.config = opts.config;
    this.workspaceRoot = opts.workspaceRoot;
    this.factory = opts.transportFactory ?? spawnStdioTransport;
    this.settings = opts.settings;
    this.onExit = opts.onExit;
  }

  get pid(): number | undefined {
    return this.transport?.pid;
  }

  async start(): Promise<void> {
    this.transport = await this.factory(
      this.config,
      this.workspaceRoot,
      this.settings.max_stderr_bytes,
    );
    this.transport.onData((chunk) => this.onBytes(chunk));
    this.transport.onExit((code, signal, stderr) => {
      this.lastStderr = stderr;
      const wasStopping = this.state === "stopping";
      this.state = wasStopping ? "stopped" : "crashed";
      // Reject outstanding requests.
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(
          new LspError(
            wasStopping ? "ELSP_SHUTDOWN" : "ELSP_CRASHED",
            `server '${this.config.name}' exited (code=${code} signal=${signal})`,
          ),
        );
      }
      this.pending.clear();
      this.onExit?.(code, signal, stderr);
    });

    const handshakeTimeout =
      this.config.spawn_timeout_ms ?? this.settings.default_spawn_timeout_ms;
    await this.request(
      "initialize",
      {
        processId: process.pid,
        rootUri: pathToFileURL(this.workspaceRoot).href,
        rootPath: this.workspaceRoot,
        workspaceFolders: [
          {
            uri: pathToFileURL(this.workspaceRoot).href,
            name: "workspace",
          },
        ],
        capabilities: {
          workspace: {
            workspaceFolders: true,
            symbol: { dynamicRegistration: false },
          },
          textDocument: {
            definition: { dynamicRegistration: false },
            references: { dynamicRegistration: false },
            hover: {
              dynamicRegistration: false,
              contentFormat: ["markdown", "plaintext"],
            },
            synchronization: { dynamicRegistration: false, didSave: true },
          },
        },
        initializationOptions: this.config.initialization_options ?? undefined,
      },
      handshakeTimeout,
    );
    this.notify("initialized", {});
    this.state = "ready";
  }

  async stop(): Promise<void> {
    if (this.state === "stopped" || this.state === "crashed") return;
    this.state = "stopping";
    const grace = this.settings.shutdown_grace_ms;
    try {
      await this.request("shutdown", null, grace);
    } catch {
      /* server already gone — that's fine */
    }
    try {
      this.notify("exit", null);
    } catch {
      /* */
    }
    await new Promise((r) => setTimeout(r, Math.min(grace, 200)));
    this.transport?.close();
    this.state = "stopped";
  }

  async ensureOpen(filePath: string, languageId: string, text: string): Promise<void> {
    if (this.openFiles.has(filePath)) return;
    this.notify("textDocument/didOpen", {
      textDocument: {
        uri: pathToFileURL(filePath).href,
        languageId,
        version: 1,
        text,
      },
    });
    this.openFiles.add(filePath);
  }

  /** Mark a file closed and re-open on next touch. */
  refreshFile(filePath: string): void {
    this.openFiles.delete(filePath);
  }

  request<R>(method: string, params: unknown, timeout_ms?: number): Promise<R> {
    if (!this.transport || this.state === "stopped" || this.state === "crashed") {
      return Promise.reject(
        new LspError("ELSP_NOT_STARTED", `server '${this.config.name}' not started`),
      );
    }
    const id = this.nextId++;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const ms = timeout_ms ?? this.settings.default_timeout_ms;
    return new Promise<R>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new LspError("ELSP_TIMEOUT", `request '${method}' timed out after ${ms}ms`));
      }, ms);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        method,
      });
      try {
        this.transport!.send(encodeFrame(body));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.transport) throw new LspError("ELSP_NOT_STARTED", "transport missing");
    const body = JSON.stringify({ jsonrpc: "2.0", method, params });
    this.transport.send(encodeFrame(body));
  }

  private onBytes(chunk: Buffer): void {
    this.parser.push(chunk);
    for (const msg of this.parser.drain()) {
      let parsed: {
        id?: number;
        method?: string;
        result?: unknown;
        error?: { code: number; message: string; data?: unknown };
        params?: unknown;
      };
      try {
        parsed = JSON.parse(msg.body);
      } catch {
        continue; // malformed; ignore
      }
      if (parsed.id !== undefined && (parsed.result !== undefined || parsed.error !== undefined)) {
        const entry = this.pending.get(parsed.id);
        if (!entry) continue;
        clearTimeout(entry.timer);
        this.pending.delete(parsed.id);
        if (parsed.error) {
          entry.reject(
            new LspError(
              "ELSP_SERVER_ERROR",
              `${entry.method}: [${parsed.error.code}] ${parsed.error.message}`,
              parsed.error.data,
            ),
          );
        } else {
          entry.resolve(parsed.result);
        }
        continue;
      }
      if (parsed.id !== undefined && parsed.method) {
        // Server→client request. Respond with empty result; we don't need to
        // handle server-initiated requests (configuration, applyEdit, etc) in
        // the S15 scope.
        const reply = JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: null });
        try {
          this.transport?.send(encodeFrame(reply));
        } catch {
          /* */
        }
        continue;
      }
      // Notification from server — ignore in S15 (diagnostics are out of scope).
    }
  }
}

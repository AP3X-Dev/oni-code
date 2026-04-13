#!/usr/bin/env node
// Minimal LSP stdio server for S15 integration tests. Speaks
// Content-Length framed JSON-RPC; recognizes initialize/shutdown/exit and
// a small canned response set for definition/references/hover/workspace_symbol.

import { pathToFileURL } from "node:url";

function readFrames(onMsg) {
  let buf = Buffer.alloc(0);
  process.stdin.on("data", (chunk) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    for (;;) {
      const hdrEnd = buf.indexOf("\r\n\r\n");
      if (hdrEnd < 0) return;
      const headers = buf.slice(0, hdrEnd).toString("ascii");
      const m = /content-length:\s*(\d+)/i.exec(headers);
      if (!m) { buf = buf.slice(hdrEnd + 4); continue; }
      const n = Number(m[1]);
      const start = hdrEnd + 4;
      if (buf.length < start + n) return;
      const body = buf.slice(start, start + n).toString("utf8");
      buf = buf.slice(start + n);
      try {
        onMsg(JSON.parse(body));
      } catch {}
    }
  });
}

function send(obj) {
  const body = JSON.stringify(obj);
  const payload = Buffer.from(body, "utf8");
  const header = Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, "ascii");
  process.stdout.write(Buffer.concat([header, payload]));
}

// Accept an optional fixture-URI from env so tests can control what the
// server responds with per run.
const FIXTURE_URI = process.env.ONI_LSP_FIXTURE_URI || pathToFileURL(process.cwd()).href + "/src/foo.ts";

readFrames((msg) => {
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities: {
          definitionProvider: true,
          referencesProvider: true,
          hoverProvider: true,
          workspaceSymbolProvider: true,
          textDocumentSync: 1,
        },
        serverInfo: { name: "oni-mock-lsp", version: "0.0.1" },
      },
    });
    return;
  }
  if (msg.method === "shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }
  if (msg.method === "exit") {
    setImmediate(() => process.exit(0));
    return;
  }
  if (msg.method === "textDocument/definition") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          uri: FIXTURE_URI,
          range: {
            start: { line: 9, character: 4 },
            end: { line: 9, character: 8 },
          },
        },
      ],
    });
    return;
  }
  if (msg.method === "textDocument/references") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          uri: FIXTURE_URI,
          range: {
            start: { line: 1, character: 0 },
            end: { line: 1, character: 5 },
          },
        },
        {
          uri: FIXTURE_URI,
          range: {
            start: { line: 7, character: 2 },
            end: { line: 7, character: 7 },
          },
        },
      ],
    });
    return;
  }
  if (msg.method === "textDocument/hover") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        contents: { kind: "markdown", value: "**foo**: `number` — the foo value" },
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 3 },
        },
      },
    });
    return;
  }
  if (msg.method === "workspace/symbol") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          name: "FooClass",
          kind: 5,
          location: {
            uri: FIXTURE_URI,
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 7 },
            },
          },
        },
        {
          name: "fooFn",
          kind: 12,
          containerName: "FooClass",
          location: {
            uri: FIXTURE_URI,
            range: {
              start: { line: 4, character: 2 },
              end: { line: 4, character: 7 },
            },
          },
        },
      ],
    });
    return;
  }
  // Client→server notifications (didOpen, initialized) — ignore.
  if (msg.id !== undefined) {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `method not found: ${msg.method}` },
    });
  }
});

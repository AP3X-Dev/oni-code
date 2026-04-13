// Scripted MCP mock server. JSON-RPC 2.0 over stdio, Content-Length framing.
// Behaviour driven by MOCK_MODE env: "normal" | "no-tools" | "fail-init" |
// "slow-call" | "garbage". See stdio-client.test.ts for usage.

function readFrames(chunk, buf, onBody) {
  buf.data = Buffer.concat([buf.data, chunk]);
  for (;;) {
    const headerEnd = buf.data.indexOf("\r\n\r\n");
    if (headerEnd < 0) return;
    const header = buf.data.subarray(0, headerEnd).toString("utf8");
    const m = /Content-Length:\s*(\d+)/i.exec(header);
    if (!m) {
      buf.data = buf.data.subarray(headerEnd + 4);
      continue;
    }
    const len = parseInt(m[1], 10);
    const total = headerEnd + 4 + len;
    if (buf.data.length < total) return;
    const body = buf.data.subarray(headerEnd + 4, total).toString("utf8");
    buf.data = buf.data.subarray(total);
    onBody(body);
  }
}

function send(obj) {
  const body = JSON.stringify(obj);
  const bytes = Buffer.byteLength(body, "utf8");
  process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${body}`);
}

const mode = process.env.MOCK_MODE ?? "normal";
let pendingCall = null;
const eliPending = new Map();

if (mode === "garbage") {
  process.stdout.write("Content-Length: 15\r\n\r\nnot-json-at-all");
  setTimeout(() => process.exit(0), 50);
}

const buf = { data: Buffer.alloc(0) };
process.stdin.on("data", (chunk) => {
  readFrames(chunk, buf, (body) => {
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      return;
    }
    if (msg.method === "initialize") {
      if (mode === "fail-init") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "init refused" } });
        return;
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "mock", version: "0.1.0" },
        },
      });
    } else if (msg.method === "notifications/initialized") {
      // no response
    } else if (msg.method === "tools/list") {
      if (mode === "no-tools") {
        send({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
        return;
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "echo",
              description: "Echoes back its text argument",
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" } },
                required: ["text"],
              },
            },
          ],
        },
      });
    } else if (msg.method === "resources/list") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          resources: [
            {
              uri: "mock://doc/intro",
              name: "intro",
              description: "fixture intro doc",
              mimeType: "text/plain",
            },
            {
              uri: "mock://doc/readme",
              name: "readme",
              mimeType: "text/markdown",
            },
          ],
        },
      });
    } else if (msg.method === "resources/read") {
      const uri = (msg.params ?? {}).uri;
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          contents: [
            {
              uri,
              mimeType: "text/plain",
              text: `body-of:${uri}`,
            },
          ],
        },
      });
    } else if (msg.method === "prompts/list") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          prompts: [
            {
              name: "greet",
              description: "greet someone",
              arguments: [{ name: "who", required: true }],
            },
          ],
        },
      });
    } else if (msg.method === "prompts/get") {
      const args = (msg.params ?? {}).arguments ?? {};
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          description: "greeting template",
          messages: [
            {
              role: "user",
              content: { type: "text", text: `hello ${String(args.who ?? "world")}` },
            },
          ],
        },
      });
    } else if (msg.method === "fixture/exit") {
      // Test-only hook: triggers an unclean transport close so bridge
      // reconnect logic can be exercised. Not an MCP-standard method.
      setTimeout(() => process.exit(7), 20);
      send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    } else if (msg.method === "tools/call") {
      const p = msg.params ?? {};
      const args = p.arguments ?? {};
      const reply = (extra = "") =>
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: `echoed:${String(args.text ?? "")}${extra}` }],
            isError: false,
          },
        });
      if (mode === "slow-call") {
        pendingCall = setTimeout(reply, 15000);
      } else if (mode === "exit-after-call") {
        reply();
        setTimeout(() => process.exit(7), 30);
      } else if (mode === "elicit") {
        // Slice D — server-originated request flow. Issue an
        // `elicitation/create` request to the client, then reply to the
        // tools/call with the elicitation response embedded.
        const elicitId = 9001 + Math.floor(Math.random() * 1000);
        eliPending.set(elicitId, (response) => {
          const payload = response && typeof response === "object" ? JSON.stringify(response) : String(response);
          reply(`|elicited:${payload}`);
        });
        send({
          jsonrpc: "2.0",
          id: elicitId,
          method: "elicitation/create",
          params: { question: "what shall I do?", schema: { type: "object" } },
        });
      } else {
        reply();
      }
    } else if (typeof msg.id === "number" && (msg.result !== undefined || msg.error !== undefined)) {
      // Slice D — incoming response to a server-originated request.
      const cb = eliPending.get(msg.id);
      if (cb) {
        eliPending.delete(msg.id);
        cb(msg.result);
      }
    }
  });
});

process.stdin.on("end", () => {
  if (pendingCall) clearTimeout(pendingCall);
  process.exit(0);
});

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resetConfigForTests } from "../../src/config.js";
import { MockDriver, type DriverEvent, type DriverRequest, type LLMStreamDriver } from "../../src/llm-driver.js";
import { startLocalServer, type LocalServerHandle } from "../../src/http/local-server.js";

const API_KEY = "local-ag3nt-test";

let root: string | null = null;
let handle: LocalServerHandle | null = null;

class CapturingDriver implements LLMStreamDriver {
  private index = 0;
  public readonly calls: DriverRequest[] = [];

  constructor(private readonly scripts: readonly (readonly DriverEvent[])[]) {}

  async *stream(req: DriverRequest): AsyncIterable<DriverEvent> {
    this.calls.push(req);
    const script = this.scripts[this.index] ?? this.scripts[this.scripts.length - 1] ?? [];
    this.index += 1;
    for (const event of script) yield event;
  }
}

async function boot(options: {
  driver?: LLMStreamDriver;
  provider?: string;
  model?: string;
} = {}): Promise<{ base: string; workspace: string }> {
  root = mkdtempSync(join(tmpdir(), "oni-local-ag3nt-"));
  const configRoot = join(root, "config");
  const workspace = "AG3NT UI/projects";
  const projectDir = join(root, workspace, "calculator-fixture");
  mkdirSync(configRoot, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    join(projectDir, "index.html"),
    "<!doctype html><title>Calculator Fixture</title><h1>Calculator</h1>\n",
  );

  handle = await startLocalServer({
    host: "127.0.0.1",
    port: 0,
    apiKey: API_KEY,
    provider: options.provider,
    model: options.model,
    cwd: root,
    configRoot,
    deps: { cwd: root, configRoot, driver: options.driver ?? new MockDriver([]) },
    io: {
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      stdoutIsTTY: false,
    },
  });
  return { base: `http://${handle.host}:${handle.port}`, workspace };
}

afterEach(async () => {
  await handle?.stop();
  handle = null;
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
  resetConfigForTests();
});

async function req(base: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("x-api-key", API_KEY);
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return fetch(`${base}${path}`, { ...init, headers });
}

async function readSseUntil(
  base: string,
  sessionId: string,
  predicate: (events: Array<{ type?: string }>) => boolean,
  timeoutMs = 8000,
): Promise<Array<{ type?: string }>> {
  const res = await req(base, `/v1/session/${sessionId}/events`);
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: Array<{ type?: string }> = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  while (!predicate(events) && Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    const read = await Promise.race([
      reader.read().then(result => ({ kind: "read" as const, result })),
      new Promise<{ kind: "timeout" }>(resolve => {
        setTimeout(() => resolve({ kind: "timeout" }), remaining);
      }),
    ]);
    if (read.kind === "timeout") break;
    const { done, value } = read.result;
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (;;) {
      const idx = buffer.indexOf("\n\n");
      if (idx < 0) break;
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const data = frame
        .split(/\r?\n/)
        .filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      events.push(JSON.parse(data) as { type?: string });
    }
  }
  await reader.cancel().catch(() => {});
  return events;
}

describe("oni serve AG3NT project API", () => {
  it("generates a random local API key when no key is configured", async () => {
    resetConfigForTests({});
    root = mkdtempSync(join(tmpdir(), "oni-local-ag3nt-"));
    const configRoot = join(root, "config");
    mkdirSync(configRoot, { recursive: true });
    handle = await startLocalServer({
      host: "127.0.0.1",
      port: 0,
      cwd: root,
      configRoot,
      deps: { cwd: root, configRoot, driver: new MockDriver([]) },
      io: {
        stdout: { write: () => {} },
        stderr: { write: () => {} },
        stdoutIsTTY: false,
      },
    });

    const base = `http://${handle.host}:${handle.port}`;
    expect(handle.apiKey).toMatch(/^oni-[A-Za-z0-9_-]{20,}$/);
    expect(handle.apiKey).not.toBe("oni-local-dev");
    expect(handle.apiKeySource).toBe("generated");

    const staleDevKey = await fetch(`${base}/v1/ag3nt/projects`, {
      headers: { "x-api-key": "oni-local-dev" },
    });
    expect(staleDevKey.status).toBe(401);

    const generatedKey = await fetch(`${base}/v1/ag3nt/projects`, {
      headers: { "x-api-key": handle.apiKey },
    });
    expect(generatedKey.status).toBe(200);
  });

  it("lists generated projects as typed JSON", async () => {
    const { base, workspace } = await boot();
    const res = await req(base, `/v1/ag3nt/projects?workspace=${encodeURIComponent(workspace)}`);
    expect(res.status).toBe(200);
    const body = await res.json() as {
      projects: Array<{ id: string; name: string; previewPath: string; hasIndex: boolean }>;
    };
    expect(body.projects).toEqual([
      expect.objectContaining({
        id: "calculator-fixture",
        name: "Calculator Fixture",
        previewPath: "index.html",
        hasIndex: true,
      }),
    ]);
  });

  it("defaults the serve model to the selected local CLI provider", async () => {
    const driver = new CapturingDriver([[
      { type: "text_delta", text: "ok" },
      { type: "stop", reason: "end_turn" },
    ]]);
    const { base } = await boot({ provider: "claude-code", driver });

    const post = await req(base, "/v1/task", {
      method: "POST",
      body: JSON.stringify({
        session_id: "sess-claude-default-model",
        text: "smoke",
      }),
    });

    expect(post.status).toBe(202);
    await readSseUntil(
      base,
      "sess-claude-default-model",
      evs => evs.some(e => e.type === "turn_end"),
    );
    expect(driver.calls[0]?.model).toBe("claude-code/default");
  });

  it("stores and reads per-run project results without stale cross-run selection", async () => {
    const { base, workspace } = await boot();
    const result = {
      workspace,
      runId: "run-1",
      route: "open_project",
      action: "open_project",
      projectId: "calculator-fixture",
      projectName: "Calculator Fixture",
      previewPath: "index.html",
      planningUsed: false,
      summary: "Opened calculator.",
    };

    const post = await req(base, "/v1/ag3nt/result", {
      method: "POST",
      body: JSON.stringify(result),
    });
    expect(post.status).toBe(200);

    const current = await req(base, `/v1/ag3nt/result?workspace=${encodeURIComponent(workspace)}&run_id=run-1`);
    expect(current.status).toBe(200);
    await expect(current.json()).resolves.toEqual({
      result: expect.objectContaining({
        runId: "run-1",
        route: "open_project",
        projectId: "calculator-fixture",
        summary: "Opened calculator.",
      }),
    });

    const stale = await req(base, `/v1/ag3nt/result?workspace=${encodeURIComponent(workspace)}&run_id=run-2`);
    expect(stale.status).toBe(200);
    await expect(stale.json()).resolves.toEqual({ result: null });
  });

  it("runs tasks with a fake driver in a request cwd scoped to the local serve root", async () => {
    const driver = new CapturingDriver([
      [
        {
          type: "tool_call",
          id: "read-scoped",
          name: "read_file",
          args: { path: "scoped.txt" },
        },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "read scoped file" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const { base } = await boot({ driver });
    const cwd = "task-workspaces/app-one";
    mkdirSync(join(root!, cwd), { recursive: true });
    writeFileSync(join(root!, cwd, "scoped.txt"), "from scoped cwd");

    const post = await req(base, "/v1/task", {
      method: "POST",
      body: JSON.stringify({
        session_id: "sess-scoped-cwd",
        cwd,
        text: "write a scoped file",
      }),
    });
    expect(post.status).toBe(202);

    const events = await readSseUntil(
      base,
      "sess-scoped-cwd",
      evs => evs.some(e => e.type === "permission_prompt"),
    );
    const permissionPrompt = events.find(e => e.type === "permission_prompt") as
      | ({ type: string; cwd?: string })
      | undefined;

    expect(permissionPrompt?.cwd).toBe(join(root!, cwd));
    expect(driver.calls).toHaveLength(1);
    const abort = await req(base, "/v1/session/sess-scoped-cwd/abort", { method: "POST" });
    expect(abort.status).toBe(202);
  });

  it("rejects request cwd values that escape the local serve root", async () => {
    const driver = new CapturingDriver([[{ type: "text_delta", text: "should not run" }]]);
    const { base } = await boot({ driver });

    const post = await req(base, "/v1/task", {
      method: "POST",
      body: JSON.stringify({
        session_id: "sess-bad-cwd",
        cwd: "../outside-root",
        text: "try to leave the serve root",
      }),
    });

    expect(post.status).toBe(400);
    await expect(post.json()).resolves.toEqual({ error: "invalid_cwd" });
    expect(driver.calls).toHaveLength(0);
  });
});

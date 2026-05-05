import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockDriver } from "../../src/llm-driver.js";
import { startLocalServer, type LocalServerHandle } from "../../src/http/local-server.js";

const API_KEY = "local-ag3nt-test";

let root: string | null = null;
let handle: LocalServerHandle | null = null;

async function boot(): Promise<{ base: string; workspace: string }> {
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
    cwd: root,
    configRoot,
    deps: { cwd: root, configRoot, driver: new MockDriver([]) },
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
});

async function req(base: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("x-api-key", API_KEY);
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return fetch(`${base}${path}`, { ...init, headers });
}

describe("oni serve AG3NT project API", () => {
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
});

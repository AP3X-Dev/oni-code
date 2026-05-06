import { expect, test } from "@playwright/test";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uiRoot = path.resolve(__dirname, "..");
const fixtureProjectsRoot = path.join(__dirname, "fixtures", "projects");
const goodApiKey = "harness-key";

function contentTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".png": "image/png",
  }[ext] || "application/octet-stream";
}

function safeJoin(root, relPath) {
  const fullPath = path.resolve(root, relPath);
  if (fullPath !== root && !fullPath.startsWith(root + path.sep)) {
    throw new Error("Path escapes root");
  }
  return fullPath;
}

function extractRunId(text) {
  return text.match(/Run id:\s*([^\n\r]+)/)?.[1]?.trim() || "unknown-run";
}

function extractUserRequest(text) {
  const marker = "\nUser request:\n";
  const idx = text.lastIndexOf(marker);
  return idx >= 0 ? text.slice(idx + marker.length).trim() : text;
}

function createState() {
  return {
    agentResult: null,
    abortRequests: [],
    eventSubscriptions: [],
    openStreams: new Map(),
    projectListRequests: [],
    resultRequests: [],
    taskAttempts: [],
    taskRequests: [],
  };
}

function writeJson(res, status, body) {
  res.writeHead(status, {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type, x-api-key",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "content-type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function makeAgentResult(prompt, body) {
  const runId = extractRunId(body.text || "");
  const lower = extractUserRequest(prompt).toLowerCase();
  const projectId = "calculator-fixture";
  if (lower.includes("open") && lower.includes("calculator")) {
    return {
      runId,
      route: "open_project",
      action: "open_project",
      projectId,
      projectName: "Calculator Fixture",
      previewPath: "index.html",
      planningUsed: false,
      summary: "Opened the existing calculator fixture.",
    };
  }
  if (lower.includes("polish")) {
    return {
      runId,
      route: "update_project",
      action: "updated_project",
      projectId,
      projectName: "Calculator Fixture",
      previewPath: "index.html",
      planningUsed: false,
      summary: "Applied the requested polish to the active calculator fixture.",
    };
  }
  return {
    runId,
    route: "answer",
    action: "answered",
    projectId: null,
    projectName: null,
    previewPath: "index.html",
    planningUsed: false,
    summary: "Answered without selecting a project.",
  };
}

function createFakeOniServer(state) {
  const sessions = new Map();
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "content-type, x-api-key");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname.startsWith("/v1/ag3nt/") && req.headers["x-api-key"] !== goodApiKey) {
      writeJson(res, 401, { error: "bad api key" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/ag3nt/projects") {
      state.projectListRequests.push(Object.fromEntries(url.searchParams));
      writeJson(res, 200, {
        workspace: url.searchParams.get("workspace") || "AG3NT UI/projects",
        projects: [{
          id: "calculator-fixture",
          name: "Calculator Fixture",
          previewPath: "index.html",
          hasIndex: true,
          createdAt: "2026-05-05T00:00:00.000Z",
          updatedAt: "2026-05-05T00:00:00.000Z",
        }],
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/ag3nt/result") {
      const runId = url.searchParams.get("run_id");
      state.resultRequests.push(Object.fromEntries(url.searchParams));
      writeJson(res, 200, {
        result: state.agentResult?.runId === runId ? state.agentResult : null,
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/task") {
      const body = await readJson(req);
      state.taskAttempts.push({ apiKey: req.headers["x-api-key"], body });
      if (req.headers["x-api-key"] !== goodApiKey) {
        writeJson(res, 401, { error: "bad api key" });
        return;
      }
      const sessionId = body.session_id || `sess-harness-${state.taskRequests.length + 1}`;
      sessions.set(sessionId, body);
      state.taskRequests.push({ sessionId, body });
      writeJson(res, 200, { session_id: sessionId });
      return;
    }

    const abortMatch = url.pathname.match(/^\/v1\/session\/([^/]+)\/abort$/);
    if (req.method === "POST" && abortMatch) {
      const sessionId = decodeURIComponent(abortMatch[1]);
      state.abortRequests.push(sessionId);
      state.openStreams.get(sessionId)?.end();
      state.openStreams.delete(sessionId);
      writeJson(res, 200, { ok: true });
      return;
    }

    const eventsMatch = url.pathname.match(/^\/v1\/session\/([^/]+)\/events$/);
    if (req.method === "GET" && eventsMatch) {
      if (req.headers["x-api-key"] !== goodApiKey) {
        writeJson(res, 401, { error: "bad api key" });
        return;
      }

      const sessionId = decodeURIComponent(eventsMatch[1]);
      const body = sessions.get(sessionId) || {};
      const prompt = String(body.text || "");
      const lower = prompt.toLowerCase();
      state.eventSubscriptions.push(sessionId);
      state.agentResult = makeAgentResult(prompt, body);

      res.writeHead(200, {
        "access-control-allow-origin": "*",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "content-type": "text/event-stream; charset=utf-8",
      });
      state.openStreams.set(sessionId, res);
      req.on("close", () => {
        state.openStreams.delete(sessionId);
      });

      const send = (event) => {
        if (!res.destroyed && state.openStreams.has(sessionId)) {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        }
      };
      send({ type: "turn_start" });
      if (lower.includes("start-only-turn")) {
        return;
      }
      setTimeout(() => send({ type: "message_start" }), 25);
      setTimeout(() => send({
        type: "thinking_delta",
        text: lower.includes("leak-key-event") ? `x-api-key: ${goodApiKey}` : "routing request",
      }), 50);
      setTimeout(() => send({ type: "text_delta", text: state.agentResult.summary }), 75);

      if (lower.includes("slow abort scenario")) {
        return;
      }

      setTimeout(() => {
        send({ type: "turn_end" });
        res.end();
        state.openStreams.delete(sessionId);
      }, 100);
      return;
    }

    writeJson(res, 404, { error: "not found" });
  });
}

async function listFixtureProjects() {
  const entries = await fs.readdir(fixtureProjectsRoot, { withFileTypes: true });
  return entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
}

function createStaticServer(state) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname === "/projects/" || url.pathname === "/projects") {
        const projects = await listFixtureProjects();
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end([
          "<!doctype html><html><body>",
          ...projects.map(project => `<a href="${encodeURIComponent(project)}/">${project}/</a>`),
          "</body></html>",
        ].join(""));
        return;
      }

      if (url.pathname === "/projects/AG3NT_RESULT.json") {
        if (!state.agentResult) {
          res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "no result" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(state.agentResult));
        return;
      }

      let filePath;
      if (url.pathname.startsWith("/projects/")) {
        const relPath = decodeURIComponent(url.pathname.slice("/projects/".length));
        filePath = safeJoin(fixtureProjectsRoot, relPath);
      } else {
        const relPath = decodeURIComponent(url.pathname.slice(1)) || "AG3NT UI.html";
        filePath = safeJoin(uiRoot, relPath);
      }

      const data = await fs.readFile(filePath);
      res.writeHead(200, { "content-type": contentTypeFor(filePath) });
      res.end(data);
    } catch {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
    }
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      resolve({
        port: address.port,
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise(done => server.close(done)),
      });
    });
  });
}

async function startHarness() {
  const state = createState();
  const apiServer = await listen(createFakeOniServer(state));
  const uiServer = await listen(createStaticServer(state));
  return {
    state,
    apiUrl: apiServer.url,
    uiUrl: uiServer.url,
    close: async () => {
      for (const stream of state.openStreams.values()) stream.end();
      await Promise.allSettled([apiServer.close(), uiServer.close()]);
    },
  };
}

async function loadUi(page, harness, overrides = {}) {
  const config = {
    serverUrl: harness.apiUrl,
    apiKey: goodApiKey,
    sessionId: "",
    staticBaseUrl: harness.uiUrl,
    agentRoot: ".",
    workspaceRoot: "AG3NT UI/projects",
    rememberConnection: true,
    ...overrides,
  };
  await page.addInitScript(value => {
    window.localStorage.setItem("ag3nt.oni.connection", JSON.stringify(value));
  }, config);
  await page.goto(`${harness.uiUrl}/AG3NT%20UI.html`, { waitUntil: "domcontentloaded" });
  await expect(page.getByPlaceholder(/Describe a product/)).toBeVisible();
}

async function sendLandingPrompt(page, prompt) {
  await page.getByPlaceholder(/Describe a product/).fill(prompt);
  await page.getByRole("button", { name: "Send" }).click();
}

async function sendWorkspacePrompt(page, prompt) {
  await page.getByPlaceholder(/Message AG3NT/).fill(prompt);
  await page.getByRole("button", { name: "Send" }).click();
}

test("shows a disconnected state when the backend is unavailable", async ({ page }) => {
  const harness = await startHarness();
  try {
    await loadUi(page, harness, { serverUrl: "http://127.0.0.1:9" });
    await sendLandingPrompt(page, "hello");
    await expect(page.getByText("Connection failed", { exact: true })).toBeVisible();
    await expect(page.getByText("AG3NT is running", { exact: true })).toBeVisible();
    await expect(page.getByText("AG3NT is planning", { exact: true })).toHaveCount(0);
  } finally {
    await harness.close();
  }
});

test("bad API keys surface auth errors without retry storms", async ({ page }) => {
  const harness = await startHarness();
  try {
    await loadUi(page, harness, { apiKey: "wrong-key" });
    await sendLandingPrompt(page, "build a tiny app");
    await expect(page.getByText("Connection failed", { exact: true })).toBeVisible();
    await page.waitForTimeout(750);
    expect(harness.state.taskAttempts).toHaveLength(1);
    expect(harness.state.taskRequests).toHaveLength(0);
  } finally {
    await harness.close();
  }
});

test("stored connection settings are opt-in and old keys are ignored", async ({ page }) => {
  const harness = await startHarness();
  try {
    await page.addInitScript(value => {
      window.localStorage.setItem("ag3nt.oni.connection", JSON.stringify(value));
    }, {
      serverUrl: harness.apiUrl,
      apiKey: goodApiKey,
      staticBaseUrl: harness.uiUrl,
      agentRoot: ".",
      workspaceRoot: "AG3NT UI/projects",
    });
    await page.goto(`${harness.uiUrl}/AG3NT%20UI.html`, { waitUntil: "domcontentloaded" });
    await expect(page.getByPlaceholder(/Describe a product/)).toBeVisible();

    await sendLandingPrompt(page, "open the calculator");
    await expect(page.getByText("Settings", { exact: true })).toBeVisible();
    expect(harness.state.taskAttempts).toHaveLength(0);
    await expect.poll(() => page.evaluate(() => window.localStorage.getItem("ag3nt.oni.connection"))).toBeNull();
  } finally {
    await harness.close();
  }
});

test("streamed event logs redact local API keys", async ({ page }) => {
  const harness = await startHarness();
  try {
    await loadUi(page, harness);
    await sendLandingPrompt(page, "leak-key-event");
    await expect(page.getByText(/x-api-key: \[redacted\]/)).toBeVisible();
    await expect(page.getByText(goodApiKey)).toHaveCount(0);
  } finally {
    await harness.close();
  }
});

test("first prompt creates a task, subscribes to events, and opens an existing calculator", async ({ page }) => {
  const harness = await startHarness();
  try {
    await loadUi(page, harness);
    await sendLandingPrompt(page, "open the calculator");

    await expect(page.getByText(/Opened the existing calculator fixture/)).toBeVisible();
    await expect.poll(() => harness.state.taskRequests.length).toBe(1);
    await expect.poll(() => harness.state.eventSubscriptions.length).toBe(1);

    const firstPrompt = harness.state.taskRequests[0].body.text;
    expect(firstPrompt).toContain("AG3NT UI general local agent run");
    expect(firstPrompt).toContain('"route": "answer | open_project | update_project | create_direct | plan_then_build | local_task"');
    expect(firstPrompt).toContain("do not create a new spec");
    expect(firstPrompt).toContain(".ag3nt/results/");
    expect(firstPrompt).not.toContain("AG3NT UI spec-driven planning phase");
    expect(firstPrompt).not.toContain("AG3NT_RESULT.json");
    expect(harness.state.projectListRequests.length).toBeGreaterThanOrEqual(2);
    expect(harness.state.resultRequests).toHaveLength(1);
    expect(harness.state.agentResult.route).toBe("open_project");

    await expect(page.locator("iframe")).toHaveAttribute("src", /calculator-fixture\/index\.html/);
    await page.getByRole("button", { name: /Code/ }).click();
    await expect(page.getByText("index.html").first()).toBeVisible();
    await expect(page.getByText(/Harness Calculator/)).toBeVisible();
  } finally {
    await harness.close();
  }
});

test("run status waits for backend events instead of elapsed-time progress", async ({ page }) => {
  const harness = await startHarness();
  try {
    await loadUi(page, harness);
    await sendLandingPrompt(page, "start-only-turn");

    await expect.poll(() => harness.state.eventSubscriptions.length).toBe(1);
    await expect(page.locator('[data-step-id="inspect"]')).toHaveAttribute("data-step-status", "running");
    await expect(page.locator('[data-step-id="route"]')).toHaveAttribute("data-step-status", "pending");
    await expect(page.locator('[data-step-id="execute"]')).toHaveAttribute("data-step-status", "pending");

    await page.waitForTimeout(3200);
    await expect(page.locator('[data-step-id="inspect"]')).toHaveAttribute("data-step-status", "running");
    await expect(page.locator('[data-step-id="route"]')).toHaveAttribute("data-step-status", "pending");
    await expect(page.locator('[data-step-id="execute"]')).toHaveAttribute("data-step-status", "pending");
  } finally {
    await harness.close();
  }
});

test("follow-up prompts keep the general route and do not force spec planning", async ({ page }) => {
  const harness = await startHarness();
  try {
    await loadUi(page, harness);
    await sendLandingPrompt(page, "open the calculator");
    await expect(page.locator("iframe")).toHaveAttribute("src", /calculator-fixture\/index\.html/);

    await sendWorkspacePrompt(page, "polish this UI");
    await expect(page.getByText(/Applied the requested polish/).first()).toBeVisible();
    await expect.poll(() => harness.state.taskRequests.length).toBe(2);

    const followUpPrompt = harness.state.taskRequests[1].body.text;
    expect(followUpPrompt).toContain("AG3NT UI general local agent run");
    expect(followUpPrompt).toContain("Preserve existing specs/plans");
    expect(followUpPrompt).not.toContain("AG3NT UI spec-driven planning phase");
    expect(harness.state.agentResult.route).toBe("update_project");
  } finally {
    await harness.close();
  }
});

test("abort calls the backend abort endpoint and clears streaming state", async ({ page }) => {
  const harness = await startHarness();
  try {
    await loadUi(page, harness);
    await sendLandingPrompt(page, "slow abort scenario");
    await expect(page.getByRole("button", { name: /Abort/ })).toBeVisible();
    await page.getByRole("button", { name: /Abort/ }).click();
    await expect.poll(() => harness.state.abortRequests.length).toBe(1);
    await expect(page.getByText("aborted")).toBeVisible();
  } finally {
    await harness.close();
  }
});

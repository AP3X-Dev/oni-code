import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";
import { SessionStore } from "../../src/session-store.js";
import { ToolHost } from "../../src/tool-host.js";
import { registerBuiltinTools } from "../../src/tools/index.js";
import { compileCodingAgentGraph } from "../../src/graph.js";
import { AgentRuntime } from "../../src/runtime.js";
import { defaultSettings } from "../../src/defaults.js";
import { createLoopDetector } from "../../src/loop-detector.js";
import { createRollbackLedger } from "../../src/rollback-ledger.js";
import { createBackgroundBashRegistry } from "../../src/tools/background-bash-registry.js";
import { createRpcHandlers, type RpcContext } from "../../src/modes/rpc.js";
import { wireRpcContext } from "../../src/runtime.js";
import {
  makeMonitorTool,
  makeBackgroundBashListTool,
  makeBackgroundBashKillTool,
} from "../../src/tools/background-tasks.js";

/**
 * S17 integration tests — live-path Monitor + BackgroundBashList +
 * BackgroundBashKill. Uses a real AgentRuntime + real BackgroundBashRegistry
 * + real node-process background bash tasks; exercises both the tool-facing
 * wrappers and the `monitor_bash_task` RPC handler.
 */

const NODE = process.execPath;
const IS_WINDOWS = process.platform === "win32";

class ScriptedDriver implements LLMStreamDriver {
  private index = 0;
  constructor(private readonly scripts: readonly (readonly DriverEvent[])[]) {}
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    const script = this.scripts[this.index] ?? this.scripts[this.scripts.length - 1]!;
    this.index += 1;
    for (const ev of script) yield ev;
  }
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-s17-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

async function buildRuntime(opts: { cwd: string; configRoot: string }) {
  const settings = defaultSettings();
  settings.bash.finished_task_retention_sec = 60;
  const rollbackLedger = createRollbackLedger({
    maxBytesPerFile: settings.edit.max_ledger_bytes_per_file,
  });
  const emitted: Array<{ type: string; [k: string]: unknown }> = [];
  const emitFn = (e: { type: string; [k: string]: unknown }): void => {
    emitted.push(e);
  };
  const bashRegistry = createBackgroundBashRegistry({
    maxOutputBytes: settings.bash.max_output_bytes,
    tempDir: tmpdir(),
    finishedRetentionSec: settings.bash.finished_task_retention_sec,
    preserveTempOnKill: settings.bash.preserve_temp_on_kill,
    killGraceMs: settings.bash.kill_grace_ms,
    emit: (event, payload) => emitFn({ type: event, ...(payload as Record<string, unknown>) }),
  });
  const toolHost = new ToolHost();
  const { bashController } = registerBuiltinTools(toolHost, {
    cwd: opts.cwd,
    rollbackLedger,
    bashRegistry,
  });
  const dbPath = join(opts.configRoot, "sessions.db");
  const store = new SessionStore(dbPath);
  const session = store.create({ cwd: opts.cwd, model: "mock" });
  const threadId = session.id;
  const loopDetector = createLoopDetector({
    windowSize: settings.loop.dedup_window,
    repeatThreshold: 3,
    readOnlyTools: new Set(settings.loop.read_only_tools),
  });
  const driver = new ScriptedDriver([
    [
      { type: "text_delta", text: "ready" },
      { type: "stop", reason: "end_turn" },
    ],
  ]);
  const { compiled, checkpointer } = await compileCodingAgentGraph({
    toolHost,
    driver,
    cwd: opts.cwd,
    configRoot: opts.configRoot,
    modelName: "mock",
    thinkingLevel: "off",
    sessionStore: store,
    threadId,
    dbPath,
    loopDetector,
    rollbackLedger,
    bashController,
  });
  const runtime = new AgentRuntime({
    compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
    threadId,
    emit: emitFn,
    settings,
    skills: [],
    sessionStore: store,
    checkpointer,
    loopDetector,
    rollbackLedger,
    cwd: opts.cwd,
    bashRegistry,
  });
  return {
    runtime,
    emitted,
    close: async () => {
      await runtime.destroy();
      checkpointer.close();
      store.close();
    },
  };
}

function spawnSlowLoop(): ReturnType<typeof spawn> {
  const script = IS_WINDOWS
    ? "let i=0; const h=setInterval(()=>{process.stdout.write('tick-'+(i++)+'\\n'); if(i>20){clearInterval(h); process.exit(0);}}, 40)"
    : "process.on('SIGTERM',()=>process.exit(0)); let i=0; const h=setInterval(()=>{process.stdout.write('tick-'+(i++)+'\\n'); if(i>20){clearInterval(h); process.exit(0);}}, 40)";
  return spawn(NODE, ["-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: !IS_WINDOWS,
    windowsHide: true,
  });
}

describe("S17 — Monitor + background tasks (live path)", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("poll Monitor three times → monotonic next_cursor → finished with exit_code 0", async () => {
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
    try {
      const child = spawnSlowLoop();
      bundle.runtime.bashRegistry.register({
        task_id: "s17-poll",
        agent_id: bundle.runtime.agentId,
        cmd: "loop",
        cwd: t.cwd,
        child,
      });
      const tool = makeMonitorTool({ runtime: () => bundle.runtime });

      let cursor = 0;
      const seen: number[] = [];
      let finished = false;
      let lastOutput = "";
      const deadline = Date.now() + 6000;
      while (!finished && Date.now() < deadline) {
        const r = await tool({ task_id: "s17-poll", cursor });
        expect(r.success).toBe(true);
        const p = JSON.parse(r.output as string) as {
          next_cursor: number;
          output: string;
          finished: boolean;
          exit_code: number | null;
          state: string;
        };
        expect(p.next_cursor).toBeGreaterThanOrEqual(cursor);
        seen.push(p.next_cursor);
        cursor = p.next_cursor;
        lastOutput = p.output;
        if (p.finished) {
          expect(p.state).toBe("finished");
          expect(p.exit_code).toBe(0);
          finished = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      expect(finished).toBe(true);
      // At least two distinct cursor advances observed during polling.
      const distinct = new Set(seen);
      expect(distinct.size).toBeGreaterThanOrEqual(2);
      // Task wrote some "tick-" lines somewhere across the observed outputs.
      expect(seen[seen.length - 1]).toBeGreaterThan(0);
      void lastOutput; // silence unused
    } finally {
      await bundle.close();
    }
  }, 15_000);

  it("follow:true returns promptly once the task prints new bytes", async () => {
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
    try {
      const child = spawnSlowLoop();
      bundle.runtime.bashRegistry.register({
        task_id: "s17-follow",
        agent_id: bundle.runtime.agentId,
        cmd: "loop",
        cwd: t.cwd,
        child,
      });
      const tool = makeMonitorTool({ runtime: () => bundle.runtime });
      // First drain anything already printed.
      const r1 = await tool({ task_id: "s17-follow" });
      const p1 = JSON.parse(r1.output as string) as { next_cursor: number };
      // Follow from that cursor with a 2 s ceiling; the ~40 ms tick cadence
      // means we should unblock well inside the window.
      const started = Date.now();
      const r2 = await tool({
        task_id: "s17-follow",
        cursor: p1.next_cursor,
        follow: true,
        timeout_ms: 2000,
      });
      const elapsed = Date.now() - started;
      expect(r2.success).toBe(true);
      const p2 = JSON.parse(r2.output as string) as {
        next_cursor: number;
        output: string;
        state: string;
      };
      // Either we got new bytes, or the task already transitioned.
      const advanced = p2.next_cursor > p1.next_cursor || p2.state !== "running";
      expect(advanced).toBe(true);
      expect(elapsed).toBeLessThan(2500);
      // Kill to avoid orphaning the child.
      await bundle.runtime.bashRegistry.kill("s17-follow");
    } finally {
      await bundle.close();
    }
  }, 15_000);

  it("BackgroundBashList shows task → BackgroundBashKill kills → Monitor reports killed", async () => {
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
    try {
      const child = spawnSlowLoop();
      bundle.runtime.bashRegistry.register({
        task_id: "s17-kill",
        agent_id: bundle.runtime.agentId,
        cmd: "loop",
        cwd: t.cwd,
        child,
      });
      const listTool = makeBackgroundBashListTool({ runtime: () => bundle.runtime });
      const killTool = makeBackgroundBashKillTool({ runtime: () => bundle.runtime });
      const monitorTool = makeMonitorTool({ runtime: () => bundle.runtime });

      const listed = await listTool({}, { agent_id: bundle.runtime.agentId });
      expect(listed.success).toBe(true);
      const lp = JSON.parse(listed.output as string) as {
        tasks: Array<{ task_id: string; state: string }>;
      };
      expect(lp.tasks.find((x) => x.task_id === "s17-kill")?.state).toBe("running");

      const killed = await killTool({ task_id: "s17-kill" });
      expect(killed.success).toBe(true);
      const kp = JSON.parse(killed.output as string) as { killed: boolean };
      expect(kp.killed).toBe(true);

      const mon = await monitorTool({ task_id: "s17-kill" });
      const mp = JSON.parse(mon.output as string) as { state: string; finished: boolean };
      expect(mp.state).toBe("killed");
      expect(mp.finished).toBe(true);
    } finally {
      await bundle.close();
    }
  }, 15_000);

  it("monitor_bash_task RPC end-to-end via scripted caller", async () => {
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
    try {
      const child = spawnSlowLoop();
      bundle.runtime.bashRegistry.register({
        task_id: "s17-rpc",
        agent_id: bundle.runtime.agentId,
        cmd: "loop",
        cwd: t.cwd,
        child,
      });

      const ctx: RpcContext = {
        sessionStore: {} as never,
        currentSessionId: "",
        modelRegistry: [],
        autoCompaction: true,
        autoRetry: true,
        currentModel: null,
        currentThinking: "off",
        emitEvent: () => {},
      };
      wireRpcContext(ctx, bundle.runtime);
      const handlers = createRpcHandlers();

      const r = (await handlers.monitor_bash_task!({ task_id: "s17-rpc" }, ctx)) as {
        task_id: string;
        state: string;
        next_cursor: number;
        finished: boolean;
      };
      expect(r.task_id).toBe("s17-rpc");
      expect(typeof r.next_cursor).toBe("number");
      expect(["running", "finished", "killed", "error"]).toContain(r.state);

      // Unknown task_id surfaces as thrown ETASK_NOT_FOUND.
      await expect(
        handlers.monitor_bash_task!({ task_id: "no-such" }, ctx),
      ).rejects.toThrow(/ETASK_NOT_FOUND/);

      // Missing task_id fails validation.
      await expect(handlers.monitor_bash_task!({}, ctx)).rejects.toThrow(/task_id/);

      await bundle.runtime.bashRegistry.kill("s17-rpc");
    } finally {
      await bundle.close();
    }
  }, 15_000);
});

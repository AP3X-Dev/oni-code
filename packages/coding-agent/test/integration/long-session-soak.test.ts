import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";
import { createAgentSession } from "../../src/sdk.js";

class SoakDriver implements LLMStreamDriver {
  readonly requests: DriverRequest[] = [];

  async *stream(req: DriverRequest): AsyncIterable<DriverEvent> {
    const turn = this.requests.length + 1;
    this.requests.push({ ...req, messages: [...req.messages] });
    yield { type: "text_delta", text: `soak-ok-${turn}` };
    yield { type: "stop", reason: "end_turn" };
  }
}

async function collect(iter: AsyncIterable<unknown>): Promise<unknown[]> {
  const events: unknown[] = [];
  for await (const event of iter) events.push(event);
  return events;
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-long-soak-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return {
    cwd,
    configRoot,
    clean: () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

describe("long-session SDK soak", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;

  beforeEach(async () => {
    t = await tempRoots();
  });

  afterEach(async () => {
    await t.clean();
  });

  it("runs 64 sequential SDK turns with persisted history and queued steering", async () => {
    const driver = new SoakDriver();
    const session = await createAgentSession({
      cwd: t.cwd,
      config_root: t.configRoot,
      driver,
      skills: [],
      model: "mock/long-session-soak",
      thinking: "off",
      onWarning: () => {},
      settings: {
        compaction: {
          enabled: false,
          reserve_tokens: 4096,
          keep_recent_tokens: 16384,
          max_summary_tokens: 800,
          restore_files_top_k: 3,
          restore_file_max_bytes: 16384,
          restore_bytes_budget: 32768,
          escalation_steps: [1.0, 0.75, 0.5],
          subagent_brief_max_tokens: 300,
        },
      },
    });

    try {
      const queuedTurns = new Set([7, 21, 42, 63]);
      for (let turn = 1; turn <= 64; turn += 1) {
        if (queuedTurns.has(turn)) {
          session.steer(`steer-before-turn-${turn}`);
          session.follow_up(`follow-before-turn-${turn}`);
        }

        const events = await collect(session.prompt(`turn-${turn}`));
        expect(events).toContainEqual(
          expect.objectContaining({ type: "text_delta", text: `soak-ok-${turn}` }),
        );
        expect(events).toContainEqual(
          expect.objectContaining({ type: "turn_end", stop_reason: "end_turn" }),
        );
      }

      expect(driver.requests).toHaveLength(64);
      for (const turn of queuedTurns) {
        const request = driver.requests[turn - 1]!;
        const serialized = JSON.stringify(request.messages);
        expect(serialized).toContain(`steer-before-turn-${turn}`);
        expect(serialized).toContain(`follow-before-turn-${turn}`);
        expect(serialized).toContain(`turn-${turn}`);
      }

      const history = await session.history();
      const userMessages = history.filter((message) => message.role === "user");
      const assistantMessages = history.filter((message) => message.role === "assistant");
      expect(userMessages).toHaveLength(64);
      expect(assistantMessages).toHaveLength(64);
      expect(String(userMessages[6]?.content)).toContain("steer-before-turn-7");
      expect(String(userMessages[62]?.content)).toContain("follow-before-turn-63");
      expect(String(assistantMessages.at(-1)?.content)).toContain("soak-ok-64");
    } finally {
      await session.dispose();
    }
  }, 30_000);
});

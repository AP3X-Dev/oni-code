import { join } from "node:path";
import { humanMessage, type Message } from "@oni.bot/core/messages";
import { SessionStore } from "./session-store.js";
import { ToolHost } from "./tool-host.js";
import { registerBuiltinTools } from "./tools/index.js";
import { compileCodingAgentGraph } from "./graph.js";
import { createPermissionManager } from "./permissions/manager.js";
import type { LLMStreamDriver } from "./llm-driver.js";
import { translateEvent, type PregelStreamEvent } from "./modes/print.js";
import { getConfig } from "./config.js";
import { defaultSettings } from "./defaults.js";
import { defaultSkillDirs, loadSkills } from "./skills.js";
import {
  graphRecursionLimitForCheckpointStep,
  restartThreadForNextTurn,
} from "./thread-ops.js";
import { makeSystemPromptCache } from "./system-prompt-cache.js";
import type { AgentEvent, SessionMeta, Settings, Skill, ThinkingLevel } from "./types.js";

export type CreateAgentSessionOptions = {
  session_id?: string;
  settings?: Partial<Settings>;
  /**
   * Explicit skill list. When omitted, the SDK loads skills from
   * `defaultSkillDirs(cwd)` (project `.oni/skills/` + global `<configRoot>/skills/`).
   * Pass `[]` to opt out of disk loading entirely.
   */
  skills?: Skill[];
  extensions_dir?: string;
  config_root?: string;
  cwd?: string;
  model?: string;
  thinking?: ThinkingLevel;
  /**
   * Optional driver override. When omitted, a stub driver is used that
   * errors on any stream call — callers that drive real turns must supply
   * a working driver (Anthropic / OpenAI / OpenRouter come from G12a, or
   * a MockDriver for tests).
   */
  driver?: LLMStreamDriver;
  /** Optional pre-opened session store (used by fork() to avoid re-opening the DB). */
  _store?: SessionStore;
  /**
   * Receives one-line diagnostic warnings from the SDK (e.g. when a
   * `PromptOptions` field is declared but not yet implemented). Defaults to
   * writing to `process.stderr` with an `oni-sdk:` prefix. Pass `() => {}` to
   * silence entirely.
   */
  onWarning?: (msg: string) => void;
};

/**
 * Options on each `session.prompt()` call. Fields marked as "not implemented"
 * are declared so that callers' type-checks don't break, but the runtime
 * logs a warning (once per session) when they're passed — they have NO
 * effect yet. Wiring is a follow-up (Item #10 triage).
 */
export type PromptOptions = {
  /** NOT IMPLEMENTED (v0.1.1). Vision input is deferred (PRP C1/C12–C13). */
  images?: unknown[];
  /**
   * NOT IMPLEMENTED (v0.1.1). Selects how mid-turn prompts are integrated:
   * `steer` (prepend to next turn) vs `follow_up` (queue for after current).
   * Today the SDK always treats a prompt during an in-flight turn as a
   * follow-up via `queue`. Item #10 documents the gap.
   */
  streaming_behavior?: "steer" | "follow_up";
};

export interface AgentSession {
  readonly id: string;
  prompt(text: string, opts?: PromptOptions): AsyncIterable<AgentEvent>;
  steer(text: string): void;
  follow_up(text: string): void;
  abort(): void;
  fork(entry_id: string): Promise<AgentSession>;
  history(): Promise<Message[]>;
  sessions(): Promise<SessionMeta[]>;
  dispose(): Promise<void>;
}

class StubDriver implements LLMStreamDriver {
  async *stream(): AsyncGenerator<never, void, unknown> {
    throw new Error(
      "createAgentSession() was called without a driver. Supply a MockDriver for tests or a provider driver (see G12a) for production.",
    );
  }
}

/**
 * Collect pending steer / follow_up messages so the next turn can consume
 * them in order. Mid-turn injection (steer arriving during an active stream)
 * is wired in G15a.
 */
class Queue {
  steering: Array<{ id: string; text: string }> = [];
  follow_up: Array<{ id: string; text: string }> = [];
  private counter = 0;

  pushSteer(text: string): void {
    this.counter += 1;
    this.steering.push({ id: `s-${this.counter}`, text });
  }

  pushFollowUp(text: string): void {
    this.counter += 1;
    this.follow_up.push({ id: `f-${this.counter}`, text });
  }

  drain(): string[] {
    const out = [...this.steering, ...this.follow_up].map((i) => i.text);
    this.steering = [];
    this.follow_up = [];
    return out;
  }
}

async function* promptStream(
  compiled: Awaited<ReturnType<typeof compileCodingAgentGraph>>["compiled"],
  threadId: string,
  initial: Message[],
  abortSignal: AbortSignal,
  sessionContext: {
    settings: Settings;
    skills: readonly Skill[];
    agentId: string;
    /** Session store (when provided) lets the SDK persist the user entry pre-stream. */
    store?: SessionStore;
    /** The raw user text to persist (may differ from initial[0].content if queued items are prepended). */
    userText?: string;
    /**
     * Optional checkpointer used to reset execution pointer between turns.
     * Without this, second `prompt()` calls on the same thread yield no events
     * (the Pregel checkpoint has nextNodes=[] after END — Item #2a).
     */
    checkpointer?: Awaited<ReturnType<typeof compileCodingAgentGraph>>["checkpointer"];
    /** Shared ref cleared by this generator's finally so stale signals don't linger (Item #4c). */
    signalRef?: { signal: AbortSignal | undefined };
  },
): AsyncGenerator<AgentEvent> {
  yield { type: "agent_start", session_id: threadId };
  yield { type: "turn_start", turn_index: 0 };

  // Between turns, the Pregel checkpointer holds nextNodes=[] (END reached).
  // Reset the execution pointer so `compiled.stream()` re-enters the graph.
  // Best-effort — a checkpointer failure must not kill the turn.
  let checkpointStep: number | null = null;
  if (sessionContext.checkpointer) {
    try {
      checkpointStep = (
        await restartThreadForNextTurn(
          sessionContext.checkpointer as unknown as import("@oni.bot/core").ONICheckpointer<import("./state.js").CodingAgentState>,
          threadId,
        )
      ).checkpointStep;
    } catch {
      /* best-effort */
    }
  }

  // Persist the user message entry before streaming so downstream nodes (and
  // llm-call's assistant append) can use it as parent. Best-effort.
  if (sessionContext.store && typeof sessionContext.userText === "string") {
    try {
      sessionContext.store.appendEntry({
        thread_id: threadId,
        parent_id: sessionContext.store.getLeaf(threadId),
        kind: "message",
        payload: { role: "user", content: sessionContext.userText },
      });
    } catch {
      /* best-effort */
    }
  }
  let stopReason = "end_turn";
  try {
    for await (const raw of compiled.stream(
      {
        messages: initial,
        settings: sessionContext.settings,
        skills: [...sessionContext.skills],
        agent_id: sessionContext.agentId,
        agent_role: "root",
        parent_agent_id: null,
        compact_escalation_level: 0,
      } as Partial<import("./state.js").CodingAgentState>,
      {
        threadId,
        streamMode: "custom",
        recursionLimit: graphRecursionLimitForCheckpointStep(checkpointStep),
      },
    )) {
      if (abortSignal.aborted) break;
      const mapped = translateEvent(raw as PregelStreamEvent);
      if (!mapped) continue;
      if (mapped.type === "message_end" && typeof mapped.stop_reason === "string") {
        stopReason = mapped.stop_reason;
      }
      yield mapped as AgentEvent;
    }
  } finally {
    if (sessionContext.signalRef) sessionContext.signalRef.signal = undefined;
    yield { type: "turn_end", turn_index: 0, stop_reason: stopReason };
    yield { type: "agent_end", session_id: threadId };
  }
}

export async function createAgentSession(
  options: CreateAgentSessionOptions = {},
): Promise<AgentSession> {
  const cwd = options.cwd ?? process.cwd();
  const configRoot = options.config_root ?? getConfig().configRoot;
  const dbPath = join(configRoot, "sessions.db");

  const store = options._store ?? new SessionStore(dbPath);
  const ownsStore = options._store === undefined;

  const toolHost = new ToolHost();
  registerBuiltinTools(toolHost, { cwd });

  const driver = options.driver ?? new StubDriver();
  const modelName = options.model ?? "mock-model";
  const thinkingLevel: ThinkingLevel = options.thinking ?? "off";

  const settings = { ...defaultSettings(), ...(options.settings ?? {}) } as Settings;
  const permissionManager = options.settings?.permissions
    ? createPermissionManager({
        getSettings: () => settings,
        writeLocalRule: async () => {},
        removeLocalRule: async () => false,
      })
    : undefined;

  // Skills: explicit option wins; otherwise auto-load from project + global dirs.
  // Pass [] to opt out entirely. Disk-load warnings are swallowed here — the CLI
  // logger surfaces them separately.
  let skills: Skill[];
  if (options.skills !== undefined) {
    skills = options.skills;
  } else {
    const loaded = await loadSkills(defaultSkillDirs(cwd));
    skills = loaded.skills;
  }

  const existing = options.session_id ? store.get(options.session_id) : null;
  const meta = existing ?? store.create({ cwd, model: modelName });
  const sessionId = meta.id;

  const signalRef: { signal: AbortSignal | undefined } = { signal: undefined };
  const systemPromptCache = makeSystemPromptCache();
  const { compiled, checkpointer } = await compileCodingAgentGraph({
    toolHost,
    driver,
    cwd,
    configRoot,
    modelName,
    thinkingLevel,
    dbPath,
    sessionStore: store,
    threadId: sessionId,
    signalRef,
    systemPromptCache,
    ...(permissionManager ? {
      permissionManager,
      awaitPrompt: async () => ({
        effect: "deny",
        reason: "no_prompt_transport",
        source: "prompt",
      }),
      emitDirect: () => {},
    } : {}),
  });

  const queue = new Queue();
  let abortController = new AbortController();

  // Once-per-session warning sinks for NOT IMPLEMENTED PromptOptions fields.
  // Default sink writes to process.stderr with an `oni-sdk:` prefix; callers
  // can pass `onWarning: () => {}` to silence, or capture for testing.
  const warn = options.onWarning ?? ((msg: string) => process.stderr.write(`oni-sdk: ${msg}\n`));
  const warnedFields = new Set<string>();
  const warnOnce = (field: keyof PromptOptions) => {
    if (warnedFields.has(field)) return;
    warnedFields.add(field);
    warn(
      `PromptOptions.${field} is declared but not implemented in v0.1.1 — the value is ignored. (tracked as Item #10 follow-up)`,
    );
  };

  return {
    id: sessionId,

    prompt(text: string, opts?: PromptOptions): AsyncIterable<AgentEvent> {
      // NOT IMPLEMENTED — Item #10 triage. Silent drop would hide the gap;
      // instead warn once per field per session so callers notice.
      if (opts?.images !== undefined) warnOnce("images");
      if (opts?.streaming_behavior !== undefined) warnOnce("streaming_behavior");

      abortController = new AbortController();
      // Publish to the shared signalRef so llm-call threads it into driver.stream()
      // (Item #4c). Cleared in promptStream's finally block.
      signalRef.signal = abortController.signal;
      const queued = queue.drain();
      const merged = queued.length > 0 ? `${queued.join("\n")}\n${text}` : text;
      return promptStream(
        compiled,
        sessionId,
        [humanMessage(merged)],
        abortController.signal,
        { settings, skills, agentId: sessionId, store, userText: merged, checkpointer, signalRef },
      );
    },

    steer(text: string): void {
      queue.pushSteer(text);
    },

    follow_up(text: string): void {
      queue.pushFollowUp(text);
    },

    abort(): void {
      abortController.abort();
    },

    async fork(entry_id: string): Promise<AgentSession> {
      const { new_thread_id } = store.branch(sessionId, entry_id);
      return createAgentSession({ ...options, session_id: new_thread_id, _store: store });
    },

    async history(): Promise<Message[]> {
      const entries = store.entries(sessionId);
      return entries
        .filter((e) => e.kind === "message")
        .map((e) => {
          const role = (e.payload.role as Message["role"]) ?? "user";
          const content = typeof e.payload.content === "string" ? e.payload.content : JSON.stringify(e.payload.content);
          return { id: e.id, role, content } as Message;
        });
    },

    async sessions(): Promise<SessionMeta[]> {
      return store.list();
    },

    async dispose(): Promise<void> {
      abortController.abort();
      checkpointer.close();
      if (ownsStore) store.close();
    },
  };
}

/** Re-exports so SDK consumers don't need to reach into subpaths. */
export { MockDriver } from "./llm-driver.js";
export type { LLMStreamDriver, DriverEvent } from "./llm-driver.js";

// v0.3-ready HTTP transport seams. Consumers embedding this package
// plug in their own durable / distributed impls through these.
export type {
  SessionOwnershipStore,
  ClaimResult,
} from "./http/ownership-store.js";
export type {
  RateLimitStore,
  BucketSnapshot,
  RateLimitConfig,
} from "./http/rate-limit-store.js";
export type { ConnectionRegistry } from "./http/connection-registry.js";
export type {
  StorageHealth,
  StorageHealthEvent,
  StorageHealthContext,
} from "./http/storage-health.js";

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, extname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Message } from "@oni.bot/core/messages";
import type {
  DriverEvent,
  DriverRequest,
  LLMStreamDriver,
} from "../llm-driver.js";
import { getProcessEnvSnapshot } from "../config.js";

export type ClaudeCodePermissionMode =
  | "default"
  | "acceptEdits"
  | "plan"
  | "auto"
  | "dontAsk"
  | "bypassPermissions";

export type ClaudeCodeDriverOptions = {
  command?: string;
  cwd?: string;
  extraArgs?: string[];
  includePartialMessages?: boolean;
  verbose?: boolean;
  permissionMode?: ClaudeCodePermissionMode;
};

type ClaudeCodeJsonEvent = {
  type?: string;
  subtype?: string;
  message?: Record<string, unknown>;
  event?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
  is_error?: boolean;
  usage?: { input_tokens?: number; output_tokens?: number };
  input_tokens?: number;
  output_tokens?: number;
  [key: string]: unknown;
};

export type ClaudeCodeMapOptions = {
  suppressAssistantText?: boolean;
  suppressResultText?: boolean;
};

export type ClaudeCodeSpawnCommand = {
  command: string;
  argsPrefix: string[];
  shell?: boolean;
};

export class ClaudeCodeDriver implements LLMStreamDriver {
  private readonly command: string;
  private readonly cwd: string;
  private readonly extraArgs: string[];
  private readonly includePartialMessages: boolean;
  private readonly verbose: boolean;
  private readonly permissionMode: ClaudeCodePermissionMode | undefined;

  constructor(options: ClaudeCodeDriverOptions = {}) {
    this.command = options.command ?? "claude";
    this.cwd = options.cwd ?? process.cwd();
    this.extraArgs = options.extraArgs ?? [];
    this.includePartialMessages = options.includePartialMessages ?? true;
    this.verbose = options.verbose ?? true;
    this.permissionMode = options.permissionMode;
  }

  async *stream(req: DriverRequest): AsyncGenerator<DriverEvent> {
    const args = this.buildArgs(req);
    const env = {
      ...getProcessEnvSnapshot(),
      NO_COLOR: "1",
    };
    const spawnCommand = resolveClaudeCodeSpawnCommand(this.command, env);
    const child = spawn(spawnCommand.command, [...spawnCommand.argsPrefix, ...args], {
      cwd: this.cwd,
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      ...(spawnCommand.shell ? { shell: true } : {}),
    });
    const exitPromise = waitForExit(child);

    const stderr: string[] = [];
    child.stderr.on("data", (chunk) => {
      stderr.push(String(chunk));
      if (stderr.join("").length > 16_384) {
        stderr.splice(0, stderr.length, stderr.join("").slice(-16_384));
      }
    });

    const abort = () => killChild(child);
    req.signal?.addEventListener("abort", abort, { once: true });

    child.stdin.end(buildClaudeCodePrompt(req), "utf8");

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let sawStop = false;
    let sawText = false;
    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let parsed: ClaudeCodeJsonEvent;
        try {
          parsed = JSON.parse(line) as ClaudeCodeJsonEvent;
        } catch {
          yield { type: "thinking_delta", text: line + "\n" };
          continue;
        }
        for (const event of mapClaudeCodeJsonEvent(parsed, {
          suppressAssistantText: sawText,
          suppressResultText: sawText,
        })) {
          if (event.type === "text_delta" && event.text.length > 0) sawText = true;
          if (event.type === "stop") sawStop = true;
          yield event;
        }
      }
    } finally {
      req.signal?.removeEventListener("abort", abort);
    }

    const exit = await exitPromise;
    if (req.signal?.aborted) {
      yield { type: "stop", reason: "error" };
      return;
    }
    if (exit.error) {
      throw new Error(`failed to start claude code: ${exit.error.message}`);
    }
    if (exit.code !== 0) {
      const detail = stderr.join("").trim();
      throw new Error(
        `claude code exited with code ${exit.code}` +
          (detail ? `: ${detail.slice(-4000)}` : ""),
      );
    }
    if (!sawStop) {
      yield { type: "stop", reason: "end_turn" };
    }
  }

  private buildArgs(req: DriverRequest): string[] {
    const args = ["-p", "--output-format", "stream-json"];
    if (this.verbose) args.push("--verbose");
    if (this.includePartialMessages) args.push("--include-partial-messages");
    if (this.permissionMode) args.push("--permission-mode", this.permissionMode);
    const model = normalizeClaudeCodeModel(req.model);
    if (model && model !== "default") {
      args.push("--model", model);
    }
    args.push(...this.extraArgs);
    return args;
  }
}

export function resolveClaudeCodeSpawnCommand(
  command = "claude",
  env: Record<string, string | undefined> = getProcessEnvSnapshot(),
  platform: NodeJS.Platform = process.platform,
): ClaudeCodeSpawnCommand {
  const resolved = resolveOnPath(command, env, platform) ?? command;
  const lower = resolved.toLowerCase();
  const shell = platform === "win32" && (lower.endsWith(".cmd") || lower.endsWith(".bat"));
  return { command: resolved, argsPrefix: [], ...(shell ? { shell: true } : {}) };
}

export function mapClaudeCodeJsonEvent(
  event: ClaudeCodeJsonEvent,
  options: ClaudeCodeMapOptions = {},
): DriverEvent[] {
  switch (event.type) {
    case "assistant":
      return mapMessageContent(event.message ?? event, {
        suppressText: options.suppressAssistantText === true,
      });
    case "user":
      return mapMessageContent(event.message ?? event, { suppressText: true });
    case "stream_event":
      return mapStreamEvent(event.event);
    case "result":
      return mapResultEvent(event, options.suppressResultText === true);
    case "error":
      return [
        {
          type: "thinking_delta",
          text: `Claude Code error: ${extractErrorText(event) ?? "unknown error"}\n`,
        },
        { type: "stop", reason: "error" },
      ];
    default:
      return [];
  }
}

function mapMessageContent(
  message: Record<string, unknown> | undefined,
  opts: { suppressText: boolean },
): DriverEvent[] {
  if (!message) return [];
  const content = message.content;
  if (typeof content === "string") {
    return opts.suppressText || content.length === 0
      ? []
      : [{ type: "text_delta", text: content }];
  }
  if (!Array.isArray(content)) return [];

  const events: DriverEvent[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    const blockType = asString(block.type);
    switch (blockType) {
      case "text": {
        const text = asString(block.text);
        if (!opts.suppressText && text) events.push({ type: "text_delta", text });
        break;
      }
      case "thinking": {
        const text = asString(block.thinking) ?? asString(block.text);
        if (text) events.push({ type: "thinking_delta", text: text + "\n" });
        break;
      }
      case "tool_use": {
        const name = asString(block.name) ?? "tool";
        const input = formatToolInput(block.input);
        events.push({
          type: "thinking_delta",
          text: `[claude:tool_use] ${name}${input ? ` ${input}` : ""}\n`,
        });
        break;
      }
      case "tool_result": {
        const id = asString(block.tool_use_id);
        const summary = summarizeContent(block.content);
        events.push({
          type: "thinking_delta",
          text: `[claude:tool_result]${id ? ` ${id}` : ""}${summary ? ` ${summary}` : ""}\n`,
        });
        break;
      }
      default:
        break;
    }
  }
  return events;
}

function mapStreamEvent(event: Record<string, unknown> | undefined): DriverEvent[] {
  if (!event) return [];
  const eventType = asString(event.type);
  if (eventType === "content_block_start") {
    const block = asRecord(event.content_block);
    if (asString(block?.type) === "tool_use") {
      const name = asString(block?.name) ?? "tool";
      const input = formatToolInput(block?.input);
      return [{
        type: "thinking_delta",
        text: `[claude:tool_use] ${name}${input ? ` ${input}` : ""}\n`,
      }];
    }
    return [];
  }

  if (eventType !== "content_block_delta") return [];
  const delta = asRecord(event.delta);
  const deltaType = asString(delta?.type);
  if (deltaType === "text_delta") {
    const text = asString(delta?.text);
    return text ? [{ type: "text_delta", text }] : [];
  }
  if (deltaType === "thinking_delta") {
    const text = asString(delta?.thinking) ?? asString(delta?.text);
    return text ? [{ type: "thinking_delta", text: text + "\n" }] : [];
  }
  return [];
}

function mapResultEvent(event: ClaudeCodeJsonEvent, suppressResultText: boolean): DriverEvent[] {
  const isError = event.is_error === true || event.subtype === "error" || event.subtype === "failed";
  if (isError) {
    return [
      {
        type: "text_delta",
        text: `Claude Code failed: ${extractErrorText(event) ?? "turn failed"}`,
      },
      { type: "stop", reason: "error" },
    ];
  }

  const events: DriverEvent[] = [];
  const resultText = typeof event.result === "string" ? event.result : "";
  if (resultText && !suppressResultText) {
    events.push({ type: "text_delta", text: resultText });
  }
  const usage = readUsage(event);
  events.push({
    type: "stop",
    reason: "end_turn",
    ...(usage ? { usage } : {}),
  });
  return events;
}

function resolveOnPath(
  command: string,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): string | undefined {
  if (command.includes("/") || command.includes("\\")) {
    return existsSync(command) ? command : undefined;
  }
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  const dirs = pathValue.split(delimiter).filter(Boolean);
  const hasExt = extname(command).length > 0;
  const extensions =
    platform === "win32" && !hasExt
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD;.PS1")
          .split(";")
          .map((ext) => ext.trim())
          .filter(Boolean)
      : [""];
  for (const dir of dirs) {
    const base = join(dir, command);
    const candidates =
      platform === "win32" && !hasExt
        ? [
            ...extensions.map((ext) => base + ext.toLowerCase()),
            ...extensions.map((ext) => base + ext.toUpperCase()),
            base,
          ]
        : [base];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function normalizeClaudeCodeModel(model: string): string {
  const slash = model.indexOf("/");
  return slash > 0 && model.slice(0, slash) === "claude-code"
    ? model.slice(slash + 1)
    : model;
}

export function buildClaudeCodePrompt(req: DriverRequest): string {
  const sections: string[] = [
    "You are running as the subscription-backed Claude Code worker for Oni.",
    "Complete the user's request directly. If repository inspection or edits are needed, use your local Claude Code tools. Do not ask for an Anthropic API key.",
  ];
  if (req.system.trim()) {
    sections.push("System instructions:\n" + req.system.trim());
  }
  if (req.tools.length > 0) {
    sections.push(
      "Outer Oni tool surface available to the host runtime:\n" +
        req.tools.map((tool) => `- ${tool.name}: ${tool.description ?? ""}`).join("\n"),
    );
  }
  sections.push("Conversation:\n" + req.messages.map(formatMessage).join("\n\n"));
  sections.push("Reply with the final assistant response after completing any necessary work.");
  return sections.join("\n\n");
}

function formatMessage(message: Message): string {
  const role = message.role.toUpperCase();
  const content = typeof message.content === "string"
    ? message.content
    : JSON.stringify(message.content);
  return `${role}: ${content}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readUsage(event: ClaudeCodeJsonEvent): { input_tokens: number; output_tokens: number } | undefined {
  const input = event.usage?.input_tokens ?? event.input_tokens;
  const output = event.usage?.output_tokens ?? event.output_tokens;
  if (typeof input !== "number" && typeof output !== "number") return undefined;
  return { input_tokens: asNumber(input), output_tokens: asNumber(output) };
}

function extractErrorText(event: ClaudeCodeJsonEvent): string | undefined {
  if (typeof event.error === "string") return event.error;
  if (isRecord(event.error) && typeof event.error.message === "string") return event.error.message;
  if (typeof event.result === "string" && event.is_error === true) return event.result;
  return undefined;
}

function formatToolInput(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (isRecord(input)) {
    const command = asString(input.command);
    if (command) return truncateInline(`command=${command}`);
    const path = asString(input.file_path) ?? asString(input.path);
    if (path) return truncateInline(`path=${path}`);
  }
  try {
    const serialized = JSON.stringify(input);
    return typeof serialized === "string" ? truncateInline(serialized) : "";
  } catch {
    return "";
  }
}

function summarizeContent(content: unknown): string {
  if (typeof content === "string") return truncateInline(content);
  if (Array.isArray(content)) {
    const text = content
      .map((item) => isRecord(item) ? asString(item.text) : undefined)
      .filter((item): item is string => Boolean(item))
      .join(" ");
    return truncateInline(text);
  }
  return formatToolInput(content);
}

function truncateInline(text: string): string {
  const normalized = text.trim().replace(/\s+/g, " ");
  return normalized.length > 180 ? normalized.slice(0, 177) + "..." : normalized;
}

function waitForExit(
  child: ChildProcessWithoutNullStreams,
): Promise<{ code: number | null; error?: Error }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exit: { code: number | null; error?: Error }) => {
      if (settled) return;
      settled = true;
      resolve(exit);
    };
    child.once("error", (error) => finish({ code: null, error }));
    child.once("close", (code) => finish({ code }));
  });
}

function killChild(child: ChildProcessWithoutNullStreams): void {
  try {
    if (process.platform === "win32" && child.pid) {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      return;
    }
    child.kill();
  } catch {
    /* best effort */
  }
}
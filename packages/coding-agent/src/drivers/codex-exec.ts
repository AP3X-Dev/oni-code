import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, extname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Message } from "@oni.bot/core/messages";
import type {
  DriverEvent,
  DriverRequest,
  LLMStreamDriver,
} from "../llm-driver.js";
import { getProcessEnvSnapshot } from "../config.js";

export type CodexExecDriverOptions = {
  command?: string;
  cwd?: string;
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  extraArgs?: string[];
};

type CodexJsonEvent = {
  type?: string;
  item?: Record<string, unknown>;
  error?: { message?: string };
  usage?: { input_tokens?: number; output_tokens?: number };
  [key: string]: unknown;
};

export type CodexSpawnCommand = {
  command: string;
  argsPrefix: string[];
};

export class CodexExecDriver implements LLMStreamDriver {
  private readonly command: string;
  private readonly cwd: string;
  private readonly sandbox: NonNullable<CodexExecDriverOptions["sandbox"]>;
  private readonly extraArgs: string[];

  constructor(options: CodexExecDriverOptions = {}) {
    this.command = options.command ?? "codex";
    this.cwd = options.cwd ?? process.cwd();
    this.sandbox = options.sandbox ?? "danger-full-access";
    this.extraArgs = options.extraArgs ?? [];
  }

  async *stream(req: DriverRequest): AsyncGenerator<DriverEvent> {
    const args = this.buildArgs(req);
    const env = {
      ...getProcessEnvSnapshot(),
      NO_COLOR: "1",
    };
    const spawnCommand = resolveCodexSpawnCommand(this.command, env);
    const child = spawn(spawnCommand.command, [...spawnCommand.argsPrefix, ...args], {
      cwd: this.cwd,
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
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

    child.stdin.end(buildCodexPrompt(req), "utf8");

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let sawStop = false;
    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let parsed: CodexJsonEvent;
        try {
          parsed = JSON.parse(line) as CodexJsonEvent;
        } catch {
          yield { type: "thinking_delta", text: line + "\n" };
          continue;
        }
        for (const event of mapCodexExecJsonEvent(parsed)) {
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
      throw new Error(`failed to start codex exec: ${exit.error.message}`);
    }
    if (exit.code !== 0) {
      const detail = stderr.join("").trim();
      throw new Error(
        `codex exec exited with code ${exit.code}` +
          (detail ? `: ${detail.slice(-4000)}` : ""),
      );
    }
    if (!sawStop) {
      yield { type: "stop", reason: "end_turn" };
    }
  }

  private buildArgs(req: DriverRequest): string[] {
    const args = [
      "exec",
      "--json",
      "--color",
      "never",
      "--skip-git-repo-check",
      "--sandbox",
      this.sandbox,
      "--cd",
      this.cwd,
      ...this.extraArgs,
    ];
    const model = normalizeCodexModel(req.model);
    if (model && model !== "default") {
      args.push("--model", model);
    }
    args.push("-");
    return args;
  }
}

export function resolveCodexSpawnCommand(
  command = "codex",
  env: Record<string, string | undefined> = getProcessEnvSnapshot(),
  platform: NodeJS.Platform = process.platform,
): CodexSpawnCommand {
  const resolved = resolveOnPath(command, env, platform) ?? command;
  if (platform === "win32") {
    const codexEntry = resolveNpmCodexEntrypoint(resolved);
    if (codexEntry) {
      return { command: process.execPath, argsPrefix: [codexEntry] };
    }
  }
  return { command: resolved, argsPrefix: [] };
}

export function mapCodexExecJsonEvent(event: CodexJsonEvent): DriverEvent[] {
  switch (event.type) {
    case "turn.completed":
      return [
        {
          type: "stop",
          reason: "end_turn",
          usage: {
            input_tokens: asNumber(event.usage?.input_tokens),
            output_tokens: asNumber(event.usage?.output_tokens),
          },
        },
      ];
    case "turn.failed":
      return [
        {
          type: "text_delta",
          text: `Codex failed: ${event.error?.message ?? "turn failed"}`,
        },
        { type: "stop", reason: "error" },
      ];
    case "error":
      return [
        {
          type: "thinking_delta",
          text: `Codex error: ${event.message ?? event.error?.message ?? "unknown error"}\n`,
        },
      ];
    case "item.started":
    case "item.updated":
    case "item.completed":
      return mapItemEvent(event.type, event.item);
    default:
      return [];
  }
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
        ? [...extensions.map((ext) => base + ext.toLowerCase()), ...extensions.map((ext) => base + ext.toUpperCase()), base]
        : [base];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function resolveNpmCodexEntrypoint(commandPath: string): string | undefined {
  const lower = commandPath.toLowerCase();
  if (
    !lower.endsWith("\\codex.cmd") &&
    !lower.endsWith("\\codex.ps1") &&
    !lower.endsWith("\\codex")
  ) {
    return undefined;
  }
  const entrypoint = join(dirname(commandPath), "node_modules", "@openai", "codex", "bin", "codex.js");
  return existsSync(entrypoint) ? entrypoint : undefined;
}

function normalizeCodexModel(model: string): string {
  const slash = model.indexOf("/");
  return slash > 0 && model.slice(0, slash) === "codex"
    ? model.slice(slash + 1)
    : model;
}


function mapItemEvent(type: string, item: Record<string, unknown> | undefined): DriverEvent[] {
  if (!item || typeof item.type !== "string") return [];
  const status = type === "item.completed" ? "completed" : type === "item.updated" ? "updated" : "started";
  switch (item.type) {
    case "agent_message": {
      if (typeof item.text !== "string" || item.text.length === 0 || type !== "item.completed") {
        return [];
      }
      return [{ type: "text_delta", text: item.text }];
    }
    case "reasoning": {
      const text = typeof item.text === "string" ? item.text.trim() : "";
      return text ? [{ type: "thinking_delta", text: text + "\n" }] : [];
    }
    case "command_execution": {
      const command = typeof item.command === "string" ? item.command : "command";
      const exit = typeof item.exit_code === "number" ? ` exit=${item.exit_code}` : "";
      return [{ type: "thinking_delta", text: `[codex:${status}] ${command}${exit}\n` }];
    }
    case "file_change": {
      const changes = Array.isArray(item.changes)
        ? item.changes
            .map((c) => {
              if (!c || typeof c !== "object") return undefined;
              const path = (c as { path?: unknown }).path;
              const kind = (c as { kind?: unknown }).kind;
              return typeof path === "string" ? `${String(kind ?? "change")}:${path}` : undefined;
            })
            .filter(Boolean)
            .join(", ")
        : "files";
      return [{ type: "thinking_delta", text: `[codex:${status}] ${changes}\n` }];
    }
    case "todo_list": {
      const items = Array.isArray(item.items)
        ? item.items
            .map((todo) => {
              if (!todo || typeof todo !== "object") return undefined;
              const text = (todo as { text?: unknown }).text;
              const completed = (todo as { completed?: unknown }).completed;
              return typeof text === "string" ? `${completed ? "[x]" : "[ ]"} ${text}` : undefined;
            })
            .filter(Boolean)
            .join("\n")
        : "";
      return items ? [{ type: "thinking_delta", text: items + "\n" }] : [];
    }
    case "error": {
      const message = typeof item.message === "string" ? item.message : "Codex item error";
      return [{ type: "thinking_delta", text: `${message}\n` }];
    }
    default:
      return [];
  }
}

function buildCodexPrompt(req: DriverRequest): string {
  const sections: string[] = [
    "You are running as the subscription-backed model worker for Oni.",
    "Complete the user's request directly. If repository inspection or edits are needed, use your local Codex tools. Do not ask for an OpenAI API key.",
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

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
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
    child.kill();
  } catch {
    /* best effort */
  }
}

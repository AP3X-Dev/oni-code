import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Subcommand } from "../cli-args.js";
import type { SessionStore } from "../session-store.js";
import type { SessionMeta, SessionEntry } from "../types.js";
import { getConfig } from "../config.js";

export type NpmRunnerResult = { code: number; stdout: string; stderr: string };

export type NpmRunner = (args: string[], cwd: string) => Promise<NpmRunnerResult>;

export type SubcommandContext = {
  cwd: string;
  configRoot: string;
  sessionStore: SessionStore;
  /** Injectable npm runner — default uses real child_process.spawn. */
  npm?: NpmRunner;
  /** Where prints go (defaults to process.stdout). */
  stdout?: { write: (s: string) => unknown };
  /** Where errors go (defaults to process.stderr). */
  stderr?: { write: (s: string) => unknown };
};

export type SubcommandResult = {
  exitCode: 0 | 1 | 2;
  /** Text emitted to stdout (when applicable). */
  output?: string;
  /** Text emitted to stderr (errors + warnings). */
  error?: string;
};

/** Resolve the packages install dir — project-local or global. */
export function packagesDir(ctx: SubcommandContext, local: boolean): string {
  return local ? join(ctx.cwd, ".oni", "packages") : join(ctx.configRoot, "packages");
}

async function defaultNpm(args: string[], cwd: string): Promise<NpmRunnerResult> {
  const { spawn } = await import("node:child_process");
  return await new Promise<NpmRunnerResult>((resolve) => {
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const child = spawn(npmCmd, args, { cwd, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b) => (stdout += b.toString()));
    child.stderr.on("data", (b) => (stderr += b.toString()));
    child.on("error", (e) => resolve({ code: 1, stdout, stderr: stderr + (e as Error).message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function ensureDir(path: string): Promise<void> {
  await fs.mkdir(path, { recursive: true });
}

async function ensurePackageJson(dir: string): Promise<void> {
  const file = join(dir, "package.json");
  try {
    await fs.access(file);
  } catch {
    await fs.writeFile(file, JSON.stringify({ name: "oni-packages", private: true, dependencies: {} }, null, 2));
  }
}

async function listInstalledPackages(dir: string): Promise<string[]> {
  const nodeModules = join(dir, "node_modules");
  try {
    const entries = await fs.readdir(nodeModules, { withFileTypes: true });
    const out: string[] = [];
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name.startsWith("@")) {
        // Scoped: descend one level.
        const scopeDir = join(nodeModules, e.name);
        try {
          const inner = await fs.readdir(scopeDir, { withFileTypes: true });
          for (const child of inner) {
            if (child.isDirectory()) out.push(`${e.name}/${child.name}`);
          }
        } catch {
          /* ignore */
        }
        continue;
      }
      if (e.name.startsWith(".")) continue;
      out.push(e.name);
    }
    return out.sort();
  } catch {
    return [];
  }
}

// -----------------------------------------------------------------------------
// Handlers
// -----------------------------------------------------------------------------

async function runInstall(cmd: Extract<Subcommand, { kind: "install" }>, ctx: SubcommandContext): Promise<SubcommandResult> {
  if (!cmd.source) return { exitCode: 1, error: "install: missing <source>\n" };
  const dir = packagesDir(ctx, cmd.local);
  await ensureDir(dir);
  await ensurePackageJson(dir);
  const npm = ctx.npm ?? defaultNpm;
  const result = await npm(["install", cmd.source], dir);
  if (result.code !== 0) {
    return {
      exitCode: 2,
      error: `install failed (exit ${result.code}): ${result.stderr.trim().slice(0, 400)}\n`,
    };
  }
  return { exitCode: 0, output: `installed ${cmd.source} -> ${dir}\n${result.stdout}` };
}

async function runRemove(cmd: Extract<Subcommand, { kind: "remove" }>, ctx: SubcommandContext): Promise<SubcommandResult> {
  if (!cmd.source) return { exitCode: 1, error: "remove: missing <source>\n" };
  const dir = packagesDir(ctx, cmd.local);
  const npm = ctx.npm ?? defaultNpm;
  const result = await npm(["uninstall", cmd.source], dir);
  if (result.code !== 0) {
    return {
      exitCode: 2,
      error: `remove failed (exit ${result.code}): ${result.stderr.trim().slice(0, 400)}\n`,
    };
  }
  return { exitCode: 0, output: `removed ${cmd.source}\n` };
}

async function runUpdate(cmd: Extract<Subcommand, { kind: "update" }>, ctx: SubcommandContext): Promise<SubcommandResult> {
  const dir = packagesDir(ctx, false); // default to global; future: honor --local
  try {
    await fs.access(join(dir, "package.json"));
  } catch {
    return { exitCode: 0, output: "no packages installed — nothing to update\n" };
  }
  const npm = ctx.npm ?? defaultNpm;
  const args = cmd.source ? ["update", cmd.source] : ["update"];
  const result = await npm(args, dir);
  if (result.code !== 0) {
    return {
      exitCode: 2,
      error: `update failed (exit ${result.code}): ${result.stderr.trim().slice(0, 400)}\n`,
    };
  }
  return { exitCode: 0, output: result.stdout || "update complete\n" };
}

async function runList(ctx: SubcommandContext): Promise<SubcommandResult> {
  const global = await listInstalledPackages(packagesDir(ctx, false));
  const local = await listInstalledPackages(packagesDir(ctx, true));
  const lines: string[] = [];
  if (global.length > 0) {
    lines.push("global:");
    for (const name of global) lines.push(`  ${name}`);
  }
  if (local.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("project (.oni/packages):");
    for (const name of local) lines.push(`  ${name}`);
  }
  const output = lines.length > 0 ? lines.join("\n") + "\n" : "no packages installed\n";
  return { exitCode: 0, output };
}

function formatSessionRow(meta: SessionMeta): string {
  const when = new Date(meta.updated_at).toISOString().replace("T", " ").slice(0, 16);
  return `  ${meta.id.slice(0, 8)}  ${when}  ${meta.message_count.toString().padStart(4, " ")}m  ${meta.name}`;
}

async function runSessions(ctx: SubcommandContext): Promise<SubcommandResult> {
  const sessions = ctx.sessionStore.list();
  if (sessions.length === 0) return { exitCode: 0, output: "no sessions\n" };
  const header = "  id        updated            msgs  name\n";
  return { exitCode: 0, output: header + sessions.map(formatSessionRow).join("\n") + "\n" };
}

async function runFork(cmd: Extract<Subcommand, { kind: "fork" }>, ctx: SubcommandContext): Promise<SubcommandResult> {
  if (!cmd.session || !cmd.entry) {
    return { exitCode: 1, error: "fork: expected <session> <entry>\n" };
  }
  // Accept id prefixes for both session and entry.
  const sessions = ctx.sessionStore.list();
  const session = sessions.find((s) => s.id.startsWith(cmd.session));
  if (!session) return { exitCode: 1, error: `fork: no session matching prefix "${cmd.session}"\n` };
  const entries = ctx.sessionStore.entries(session.id);
  const entry = entries.find((e) => e.id.startsWith(cmd.entry));
  if (!entry) return { exitCode: 1, error: `fork: no entry matching prefix "${cmd.entry}" on session ${session.id.slice(0, 8)}\n` };
  const result = ctx.sessionStore.branch(session.id, entry.id);
  void (0 as unknown as SessionEntry);
  return {
    exitCode: 0,
    output: `forked ${session.id.slice(0, 8)} -> ${result.new_thread_id}\n`,
  };
}

async function runConfig(ctx: SubcommandContext): Promise<SubcommandResult> {
  // For now: print config paths so the user can open them in their own editor.
  const out: string = [
    "config root: " + ctx.configRoot,
    "global settings: " + join(ctx.configRoot, "settings.json"),
    "auth: " + join(ctx.configRoot, "auth.json"),
    "models: " + join(ctx.configRoot, "models.json"),
    "keybindings: " + join(ctx.configRoot, "keybindings.json"),
    "project settings: " + join(ctx.cwd, ".oni", "settings.json"),
  ].join("\n") + "\n";
  return { exitCode: 0, output: out };
}

// -----------------------------------------------------------------------------
// Dispatcher
// -----------------------------------------------------------------------------

export async function runSubcommand(cmd: Subcommand, ctxIn: SubcommandContext): Promise<SubcommandResult> {
  const ctx: SubcommandContext = {
    ...ctxIn,
    configRoot: ctxIn.configRoot ?? getConfig().configRoot,
  };
  switch (cmd.kind) {
    case "serve":
      return { exitCode: 2, error: "serve is handled by the CLI entry point\n" };
    case "install":
      return runInstall(cmd, ctx);
    case "remove":
      return runRemove(cmd, ctx);
    case "update":
      return runUpdate(cmd, ctx);
    case "list":
      return runList(ctx);
    case "sessions":
      return runSessions(ctx);
    case "fork":
      return runFork(cmd, ctx);
    case "config":
      return runConfig(ctx);
  }
}

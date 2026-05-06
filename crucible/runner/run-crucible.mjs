#!/usr/bin/env node
// Oni Crucible runner — executes a manifest's phases/gates and writes a
// timestamped report directory. Designed to run on plain Node 20+ with no
// transitive dependencies. Importable from tests via named exports.

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRootDefault = path.resolve(__dirname, "..", "..");

const ALLOWED_GATE_KINDS = new Set(["command"]);
const ALLOWED_RATINGS = new Set(["R0", "R1", "R2", "R3", "R4"]);

export class CrucibleManifestError extends Error {}

export function parseArgs(argv) {
  const opts = {
    manifestPath: null,
    reportBase: null,
    reportDir: null,
    skipOptional: false,
    skipGateIds: new Set(),
    onlyPhaseIds: new Set(),
    repoRoot: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--report-dir") { opts.reportDir = argv[++i]; continue; }
    if (arg === "--report-base") { opts.reportBase = argv[++i]; continue; }
    if (arg === "--skip-optional") { opts.skipOptional = true; continue; }
    if (arg === "--skip-gate") { opts.skipGateIds.add(argv[++i]); continue; }
    if (arg === "--only-phase") { opts.onlyPhaseIds.add(argv[++i]); continue; }
    if (arg === "--repo-root") { opts.repoRoot = argv[++i]; continue; }
    if (arg.startsWith("--")) {
      throw new CrucibleManifestError(`Unknown flag: ${arg}`);
    }
    if (!opts.manifestPath) { opts.manifestPath = arg; continue; }
    throw new CrucibleManifestError(`Unexpected positional argument: ${arg}`);
  }
  if (!opts.manifestPath) {
    throw new CrucibleManifestError("Usage: run-crucible <manifest.json> [--report-dir DIR] [--report-base DIR] [--skip-optional] [--skip-gate ID]... [--only-phase ID]... [--repo-root DIR]");
  }
  return opts;
}

export async function loadManifest(manifestPath) {
  const raw = await fs.readFile(manifestPath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CrucibleManifestError(`Manifest is not valid JSON: ${err.message}`);
  }
  validateManifest(parsed, manifestPath);
  return parsed;
}

export function validateManifest(manifest, source = "<inline>") {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new CrucibleManifestError(`${source}: manifest must be a JSON object.`);
  }
  for (const field of ["id", "name", "targetRating"]) {
    if (typeof manifest[field] !== "string" || manifest[field].length === 0) {
      throw new CrucibleManifestError(`${source}: missing or empty string field "${field}".`);
    }
  }
  if (!ALLOWED_RATINGS.has(manifest.targetRating)) {
    throw new CrucibleManifestError(`${source}: targetRating must be one of ${[...ALLOWED_RATINGS].join(", ")}.`);
  }
  if (!Array.isArray(manifest.phases) || manifest.phases.length === 0) {
    throw new CrucibleManifestError(`${source}: phases must be a non-empty array.`);
  }
  const seenPhaseIds = new Set();
  for (const phase of manifest.phases) {
    if (!phase || typeof phase !== "object") {
      throw new CrucibleManifestError(`${source}: each phase must be an object.`);
    }
    for (const field of ["id", "name"]) {
      if (typeof phase[field] !== "string" || phase[field].length === 0) {
        throw new CrucibleManifestError(`${source}: phase missing required string "${field}".`);
      }
    }
    if (seenPhaseIds.has(phase.id)) {
      throw new CrucibleManifestError(`${source}: duplicate phase id "${phase.id}".`);
    }
    seenPhaseIds.add(phase.id);
    if (!Array.isArray(phase.gates) || phase.gates.length === 0) {
      throw new CrucibleManifestError(`${source}: phase "${phase.id}" gates must be a non-empty array.`);
    }
    const seenGateIds = new Set();
    for (const gate of phase.gates) {
      if (!gate || typeof gate !== "object") {
        throw new CrucibleManifestError(`${source}: phase "${phase.id}" has a non-object gate.`);
      }
      for (const field of ["id", "description", "kind", "command"]) {
        if (typeof gate[field] !== "string" || gate[field].length === 0) {
          throw new CrucibleManifestError(`${source}: phase "${phase.id}" gate missing required string "${field}".`);
        }
      }
      if (!ALLOWED_GATE_KINDS.has(gate.kind)) {
        throw new CrucibleManifestError(`${source}: gate "${gate.id}" has unsupported kind "${gate.kind}".`);
      }
      if (seenGateIds.has(gate.id)) {
        throw new CrucibleManifestError(`${source}: phase "${phase.id}" has duplicate gate id "${gate.id}".`);
      }
      seenGateIds.add(gate.id);
      if (gate.expectStdoutMatches !== undefined && typeof gate.expectStdoutMatches !== "string") {
        throw new CrucibleManifestError(`${source}: gate "${gate.id}" expectStdoutMatches must be a string.`);
      }
    }
  }
}

async function detectGitMetadata(cwd) {
  const out = { available: false, commit: null, dirty: null, branch: null };
  try {
    const head = await runQuiet("git rev-parse HEAD", { cwd });
    if (head.exitCode !== 0) return out;
    out.available = true;
    out.commit = head.stdout.trim();
    const status = await runQuiet("git status --porcelain", { cwd });
    out.dirty = status.exitCode === 0 ? status.stdout.length > 0 : null;
    const branch = await runQuiet("git rev-parse --abbrev-ref HEAD", { cwd });
    if (branch.exitCode === 0) out.branch = branch.stdout.trim();
  } catch {
    // git may be missing; leave defaults
  }
  return out;
}

async function detectNpmVersion() {
  const result = await runQuiet("npm --version");
  return result.exitCode === 0 ? result.stdout.trim() : null;
}

function runQuiet(command, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, [], { shell: true, cwd: opts.cwd, env: process.env });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", () => resolve({ exitCode: -1, stdout: "", stderr: "" }));
    child.on("close", (code) => resolve({
      exitCode: typeof code === "number" ? code : -1,
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
    }));
  });
}

export async function buildEnvironment(repoRoot) {
  const git = await detectGitMetadata(repoRoot);
  const npmVersion = await detectNpmVersion();
  return {
    capturedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    osType: os.type(),
    nodeVersion: process.version,
    npmVersion,
    cwd: repoRoot,
    pathSep: path.sep,
    git,
  };
}

function isoTimestampForDir() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

async function writeJson(filePath, data) {
  await fs.writeFile(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function runCommandGate(gate, opts) {
  const start = Date.now();
  const env = { ...process.env, ...(gate.env ?? {}) };
  const cwd = gate.cwd ? path.resolve(opts.repoRoot, gate.cwd) : opts.repoRoot;
  return new Promise((resolve) => {
    const child = spawn(gate.command, [], {
      cwd,
      env,
      shell: true,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    const timeoutMs = typeof gate.timeoutMs === "number" ? gate.timeoutMs : 600_000;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* noop */ }
    }, timeoutMs);

    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        exitCode: -1,
        timedOut: false,
        durationMs: Date.now() - start,
        stdout: "",
        stderr: String(err?.message || err),
        spawnError: true,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        ok: !timedOut && code === (gate.expectExitCode ?? 0),
        exitCode: typeof code === "number" ? code : -1,
        timedOut,
        durationMs: Date.now() - start,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        spawnError: false,
      });
    });
  });
}

function applyExpectations(gate, raw) {
  const reasons = [];
  if (raw.spawnError) {
    reasons.push("Command failed to spawn.");
    return { passed: false, reasons };
  }
  if (raw.timedOut) {
    reasons.push(`Timed out after ${gate.timeoutMs ?? 600_000}ms.`);
  }
  const expected = gate.expectExitCode ?? 0;
  if (raw.exitCode !== expected) {
    reasons.push(`Expected exit code ${expected}, got ${raw.exitCode}.`);
  }
  if (typeof gate.expectStdoutContains === "string" && !raw.stdout.includes(gate.expectStdoutContains)) {
    reasons.push(`Expected stdout to contain ${JSON.stringify(gate.expectStdoutContains)}.`);
  }
  if (typeof gate.expectStderrContains === "string" && !raw.stderr.includes(gate.expectStderrContains)) {
    reasons.push(`Expected stderr to contain ${JSON.stringify(gate.expectStderrContains)}.`);
  }
  if (typeof gate.expectStdoutMatches === "string") {
    let regex;
    try {
      regex = new RegExp(gate.expectStdoutMatches);
    } catch (err) {
      reasons.push(`Invalid expectStdoutMatches regex: ${err.message}`);
    }
    if (regex && !regex.test(raw.stdout)) {
      reasons.push(`Expected stdout to match /${gate.expectStdoutMatches}/.`);
    }
  }
  return { passed: reasons.length === 0, reasons };
}

function tail(text, max = 8000) {
  if (typeof text !== "string" || text.length <= max) return text;
  return `…\n[truncated ${text.length - max} earlier characters]\n${text.slice(-max)}`;
}

async function writeLogFile(reportDir, phaseId, gateId, raw) {
  const logDir = path.join(reportDir, "logs", phaseId);
  await ensureDir(logDir);
  await fs.writeFile(path.join(logDir, `${gateId}.stdout.log`), raw.stdout, "utf8");
  await fs.writeFile(path.join(logDir, `${gateId}.stderr.log`), raw.stderr, "utf8");
}

export async function runCrucible(options) {
  const repoRoot = path.resolve(options.repoRoot ?? repoRootDefault);
  const manifest = options.manifest ?? await loadManifest(path.resolve(repoRoot, options.manifestPath));
  const startedAt = new Date();
  const reportDir = options.reportDir
    ? path.resolve(options.reportDir)
    : path.resolve(repoRoot, options.reportBase ?? "crucible-reports", `${manifest.id}-${isoTimestampForDir()}`);

  await ensureDir(reportDir);
  await ensureDir(path.join(reportDir, "logs"));

  const environment = await buildEnvironment(repoRoot);
  await writeJson(path.join(reportDir, "manifest.json"), manifest);
  await writeJson(path.join(reportDir, "environment.json"), environment);

  const gateResults = [];
  const failures = [];

  for (const phase of manifest.phases) {
    if (options.onlyPhaseIds && options.onlyPhaseIds.size > 0 && !options.onlyPhaseIds.has(phase.id)) {
      continue;
    }
    for (const gate of phase.gates) {
      const skipped = (options.skipGateIds?.has(gate.id))
        || (options.skipOptional && gate.optional === true);
      if (skipped) {
        gateResults.push({
          phaseId: phase.id,
          gateId: gate.id,
          description: gate.description,
          status: "skipped",
          optional: gate.optional === true,
          startedAt: new Date().toISOString(),
          durationMs: 0,
          exitCode: null,
          reasons: ["Skipped by runner options."],
        });
        continue;
      }
      const gateStart = new Date();
      options.onGateStart?.(phase, gate);
      const raw = await runCommandGate(gate, { repoRoot });
      const verdict = applyExpectations(gate, raw);
      await writeLogFile(reportDir, phase.id, gate.id, raw);
      const status = verdict.passed
        ? "passed"
        : (gate.optional === true ? "failed-optional" : "failed");
      const result = {
        phaseId: phase.id,
        gateId: gate.id,
        description: gate.description,
        command: gate.command,
        cwd: gate.cwd ?? null,
        optional: gate.optional === true,
        status,
        startedAt: gateStart.toISOString(),
        durationMs: raw.durationMs,
        exitCode: raw.exitCode,
        timedOut: raw.timedOut,
        spawnError: raw.spawnError,
        reasons: verdict.reasons,
        stdoutTail: tail(raw.stdout),
        stderrTail: tail(raw.stderr),
      };
      gateResults.push(result);
      if (status === "failed") failures.push(result);
      options.onGateEnd?.(phase, gate, result);
    }
  }

  const finishedAt = new Date();
  const summary = {
    manifestId: manifest.id,
    manifestName: manifest.name,
    targetRating: manifest.targetRating,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    counts: {
      total: gateResults.length,
      passed: gateResults.filter(r => r.status === "passed").length,
      failed: failures.length,
      failedOptional: gateResults.filter(r => r.status === "failed-optional").length,
      skipped: gateResults.filter(r => r.status === "skipped").length,
    },
    overall: failures.length === 0 ? "pass" : "fail",
    gates: gateResults,
  };
  await writeJson(path.join(reportDir, "gate-results.json"), summary);
  await fs.writeFile(path.join(reportDir, "failures.md"), renderFailuresMarkdown(manifest, summary), "utf8");

  return { reportDir, summary };
}

export function renderFailuresMarkdown(manifest, summary) {
  const lines = [];
  lines.push(`# Crucible Failures — ${manifest.name}`);
  lines.push("");
  lines.push(`- Manifest id: \`${manifest.id}\``);
  lines.push(`- Target rating: \`${manifest.targetRating}\``);
  lines.push(`- Started: ${summary.startedAt}`);
  lines.push(`- Finished: ${summary.finishedAt}`);
  lines.push(`- Duration: ${(summary.durationMs / 1000).toFixed(2)}s`);
  lines.push(`- Overall: **${summary.overall.toUpperCase()}**`);
  lines.push(`- Gates: ${summary.counts.passed} passed, ${summary.counts.failed} failed, ${summary.counts.failedOptional} failed-optional, ${summary.counts.skipped} skipped (of ${summary.counts.total}).`);
  lines.push("");
  const failed = summary.gates.filter(g => g.status === "failed");
  if (failed.length === 0) {
    lines.push("No required gate failures.");
  } else {
    lines.push("## Failed required gates");
    lines.push("");
    for (const gate of failed) {
      lines.push(`### \`${gate.phaseId}/${gate.gateId}\` — ${gate.description}`);
      lines.push("");
      lines.push(`- Command: \`${gate.command}\``);
      lines.push(`- Exit code: ${gate.exitCode}`);
      lines.push(`- Duration: ${(gate.durationMs / 1000).toFixed(2)}s`);
      if (gate.timedOut) lines.push("- **Timed out.**");
      for (const reason of gate.reasons) lines.push(`- Reason: ${reason}`);
      lines.push("");
      lines.push(`<details><summary>stderr tail</summary>\n\n\`\`\`\n${gate.stderrTail || "(empty)"}\n\`\`\`\n</details>`);
      lines.push("");
    }
  }
  const optional = summary.gates.filter(g => g.status === "failed-optional");
  if (optional.length > 0) {
    lines.push("## Optional gates that failed (not blocking)");
    lines.push("");
    for (const gate of optional) {
      lines.push(`- \`${gate.phaseId}/${gate.gateId}\`: exit ${gate.exitCode} — ${gate.reasons.join("; ")}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

const isDirectInvocation = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectInvocation) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const { reportDir, summary } = await runCrucible(opts);
    const overall = summary.overall.toUpperCase();
    process.stdout.write(`\nCrucible ${overall}: ${summary.counts.passed}/${summary.counts.total} gates passed (${summary.counts.failed} required failures, ${summary.counts.failedOptional} optional failures, ${summary.counts.skipped} skipped).\n`);
    process.stdout.write(`Report: ${reportDir}\n`);
    process.exit(summary.overall === "pass" ? 0 : 1);
  } catch (err) {
    process.stderr.write(`crucible: ${err?.message ?? err}\n`);
    process.exit(2);
  }
}

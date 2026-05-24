#!/usr/bin/env node
// Oni Crucible runner — executes a manifest's phases/gates and writes a
// timestamped report directory. Designed to run on plain Node 20+ with no
// transitive dependencies. Importable from tests via named exports.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRootDefault = path.resolve(__dirname, "..", "..");

const ALLOWED_GATE_KINDS = new Set(["command", "fixture"]);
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
      for (const field of ["id", "description", "kind"]) {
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
      for (const field of ["expectStdoutContains", "expectStderrContains"]) {
        if (gate[field] === undefined) continue;
        const value = gate[field];
        const validString = typeof value === "string" && value.length > 0;
        const validList = Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
        if (!validString && !validList) {
          throw new CrucibleManifestError(`${source}: gate "${gate.id}" ${field} must be a non-empty string or an array of non-empty strings.`);
        }
      }
      for (const field of ["forbidOutputContains", "forbidArtifactContains"]) {
        if (gate[field] === undefined) continue;
        if (!Array.isArray(gate[field]) || gate[field].some((value) => typeof value !== "string" || value.length === 0)) {
          throw new CrucibleManifestError(`${source}: gate "${gate.id}" ${field} must be an array of non-empty strings.`);
        }
      }
      if (gate.kind === "command") {
        if (typeof gate.command !== "string" || gate.command.length === 0) {
          throw new CrucibleManifestError(`${source}: command gate "${gate.id}" missing required string "command".`);
        }
      }
      if (gate.kind === "fixture") {
        if (typeof gate.fixture !== "string" || gate.fixture.length === 0) {
          throw new CrucibleManifestError(`${source}: fixture gate "${gate.id}" missing required string "fixture".`);
        }
        for (const field of ["setupCommands", "scenarioCommands", "oracleCommands"]) {
          if (gate[field] === undefined) continue;
          if (!Array.isArray(gate[field]) || gate[field].some((cmd) => typeof cmd !== "string" || cmd.length === 0)) {
            throw new CrucibleManifestError(`${source}: fixture gate "${gate.id}" ${field} must be an array of non-empty strings.`);
          }
        }
        if (!Array.isArray(gate.oracleCommands) || gate.oracleCommands.length === 0) {
          throw new CrucibleManifestError(`${source}: fixture gate "${gate.id}" oracleCommands must be a non-empty array.`);
        }
        for (const field of [
          "expectChangedPaths",
          "forbidChangedPaths",
          "expectSetupChangedPaths",
          "forbidSetupChangedPaths",
          "expectPostSetupChangedPaths",
          "forbidPostSetupChangedPaths",
        ]) {
          if (gate[field] === undefined) continue;
          if (!Array.isArray(gate[field]) || gate[field].some((p) => typeof p !== "string" || p.length === 0)) {
            throw new CrucibleManifestError(`${source}: fixture gate "${gate.id}" ${field} must be an array of non-empty strings.`);
          }
        }
        if (gate.forbidTextFromFiles !== undefined) {
          if (!Array.isArray(gate.forbidTextFromFiles) || gate.forbidTextFromFiles.some((p) => typeof p !== "string" || p.length === 0)) {
            throw new CrucibleManifestError(`${source}: fixture gate "${gate.id}" forbidTextFromFiles must be an array of non-empty strings.`);
          }
        }
        if (gate.requireCleanGitStatus !== undefined && typeof gate.requireCleanGitStatus !== "boolean") {
          throw new CrucibleManifestError(`${source}: fixture gate "${gate.id}" requireCleanGitStatus must be a boolean.`);
        }
        if (gate.preserveWorkspace !== undefined && typeof gate.preserveWorkspace !== "boolean") {
          throw new CrucibleManifestError(`${source}: fixture gate "${gate.id}" preserveWorkspace must be a boolean.`);
        }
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

function runShellCommand(command, opts = {}) {
  const start = Date.now();
  const env = { ...process.env, ...(opts.env ?? {}) };
  const cwd = opts.cwd;
  return new Promise((resolve) => {
    const child = spawn(command, [], {
      cwd,
      env,
      shell: true,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    const timeoutMs = typeof opts.timeoutMs === "number" ? opts.timeoutMs : 600_000;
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
        ok: !timedOut && code === (opts.expectExitCode ?? 0),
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

function runCommandGate(gate, opts) {
  const cwd = gate.cwd ? path.resolve(opts.repoRoot, gate.cwd) : opts.repoRoot;
  return runShellCommand(gate.command, {
    cwd,
    env: gate.env,
    timeoutMs: gate.timeoutMs,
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
  for (const expectedStdout of stringList(gate.expectStdoutContains)) {
    if (!raw.stdout.includes(expectedStdout)) {
      reasons.push(`Expected stdout to contain ${JSON.stringify(expectedStdout)}.`);
    }
  }
  for (const expectedStderr of stringList(gate.expectStderrContains)) {
    if (!raw.stderr.includes(expectedStderr)) {
      reasons.push(`Expected stderr to contain ${JSON.stringify(expectedStderr)}.`);
    }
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
  for (const reason of findForbiddenText(raw.stdout, gate.forbidOutputContains, "stdout")) reasons.push(reason);
  for (const reason of findForbiddenText(raw.stderr, gate.forbidOutputContains, "stderr")) reasons.push(reason);
  return { passed: reasons.length === 0, reasons };
}

function stringList(value) {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value;
  return [];
}

function tail(text, max = 8000) {
  if (typeof text !== "string" || text.length <= max) return text;
  return `…\n[truncated ${text.length - max} earlier characters]\n${text.slice(-max)}`;
}

function redactForbiddenText(text, forbidden) {
  if (!Array.isArray(forbidden) || forbidden.length === 0 || typeof text !== "string" || text.length === 0) {
    return text;
  }
  let out = text;
  for (let i = 0; i < forbidden.length; i += 1) {
    out = out.split(forbidden[i]).join(`[redacted forbidden text #${i + 1}]`);
  }
  return out;
}

async function writeLogFile(reportDir, phaseId, gateId, raw, forbiddenOutputContains = []) {
  const logDir = path.join(reportDir, "logs", phaseId);
  await ensureDir(logDir);
  await fs.writeFile(path.join(logDir, `${gateId}.stdout.log`), redactForbiddenText(raw.stdout, forbiddenOutputContains), "utf8");
  await fs.writeFile(path.join(logDir, `${gateId}.stderr.log`), redactForbiddenText(raw.stderr, forbiddenOutputContains), "utf8");
}

async function writeFixtureStepLog(reportDir, phaseId, gateId, stepId, raw, forbiddenOutputContains = []) {
  const logDir = path.join(reportDir, "logs", phaseId, gateId);
  await ensureDir(logDir);
  await fs.writeFile(path.join(logDir, `${stepId}.stdout.log`), redactForbiddenText(raw.stdout, forbiddenOutputContains), "utf8");
  await fs.writeFile(path.join(logDir, `${stepId}.stderr.log`), redactForbiddenText(raw.stderr, forbiddenOutputContains), "utf8");
}

function slashPath(value) {
  return value.replace(/\\/g, "/");
}

function renderCommandTemplate(command, vars) {
  return command.replace(/\{\{(repoRoot|workspace|reportDir|artifactDir)\}\}/g, (_match, key) => {
    return slashPath(vars[key]);
  });
}

function findForbiddenText(text, forbidden, location) {
  if (!Array.isArray(forbidden) || forbidden.length === 0 || typeof text !== "string" || text.length === 0) {
    return [];
  }
  const reasons = [];
  for (let i = 0; i < forbidden.length; i += 1) {
    if (text.includes(forbidden[i])) {
      reasons.push(`Forbidden text #${i + 1} found in ${location}.`);
    }
  }
  return reasons;
}

async function collectTextFiles(dir) {
  const out = [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...await collectTextFiles(fullPath));
      continue;
    }
    if (!entry.isFile()) continue;
    const stat = await fs.stat(fullPath).catch(() => null);
    if (!stat || stat.size > 5 * 1024 * 1024) continue;
    out.push(fullPath);
  }
  return out;
}

async function snapshotWorkspaceFiles(dir, root = dir) {
  const out = new Map();
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const child = await snapshotWorkspaceFiles(fullPath, root);
      for (const [key, value] of child) out.set(key, value);
      continue;
    }
    if (!entry.isFile()) continue;
    const buf = await fs.readFile(fullPath).catch(() => null);
    if (!buf) continue;
    out.set(slashPath(path.relative(root, fullPath)), createHash("sha256").update(buf).digest("hex"));
  }
  return out;
}

function diffFileSnapshots(before, after) {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths]
    .filter((p) => before.get(p) !== after.get(p))
    .sort((a, b) => a.localeCompare(b));
}

async function scanAndRedactForbiddenArtifactText(artifactDir, forbidden) {
  if (!Array.isArray(forbidden) || forbidden.length === 0) return [];
  const reasons = [];
  const files = await collectTextFiles(artifactDir);
  for (const file of files) {
    const buf = await fs.readFile(file).catch(() => null);
    if (!buf) continue;
    if (buf.includes(0)) continue;
    const text = buf.toString("utf8");
    const rel = slashPath(path.relative(artifactDir, file));
    reasons.push(...findForbiddenText(text, forbidden, `artifact ${rel}`));
    const redacted = redactForbiddenText(text, forbidden);
    if (redacted !== text) await fs.writeFile(file, redacted, "utf8");
  }
  return reasons;
}

function parseGitStatusPaths(status) {
  const paths = [];
  for (const line of status.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const rawPath = line.slice(3).trim();
    const renameIdx = rawPath.indexOf(" -> ");
    paths.push(slashPath(renameIdx >= 0 ? rawPath.slice(renameIdx + 4) : rawPath));
  }
  return paths;
}

function pathMatchesExpectation(changedPath, pattern) {
  const normalizedPath = slashPath(changedPath);
  const normalizedPattern = slashPath(pattern);
  if (normalizedPattern.endsWith("/")) return normalizedPath.startsWith(normalizedPattern);
  return normalizedPath === normalizedPattern;
}

function applyPathExpectations(label, changedPaths, expectPaths = [], forbidPaths = []) {
  const reasons = [];
  for (const expected of expectPaths) {
    if (!changedPaths.some((p) => pathMatchesExpectation(p, expected))) {
      reasons.push(`Expected ${label} changed path ${expected}, but changed paths were: ${changedPaths.join(", ") || "(none)"}.`);
    }
  }
  for (const forbidden of forbidPaths) {
    const matched = changedPaths.find((p) => pathMatchesExpectation(p, forbidden));
    if (matched) reasons.push(`Forbidden ${label} path changed: ${matched}.`);
  }
  return reasons;
}

async function loadForbiddenTextFromFiles(workspace, relPaths) {
  const values = [];
  const reasons = [];
  for (const relPath of relPaths ?? []) {
    const fullPath = path.resolve(workspace, relPath);
    const relative = path.relative(workspace, fullPath);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      reasons.push(`Forbidden text source file is outside fixture workspace: ${relPath}.`);
      continue;
    }
    const text = await fs.readFile(fullPath, "utf8").catch(() => null);
    if (text === null) {
      reasons.push(`Forbidden text source file not found: ${relPath}.`);
      continue;
    }
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      reasons.push(`Forbidden text source file is empty: ${relPath}.`);
      continue;
    }
    values.push(trimmed);
  }
  return { values, reasons };
}

async function copyFixtureToWorkspace(fixtureSource, workspace) {
  await fs.cp(fixtureSource, workspace, {
    recursive: true,
    filter: (src) => {
      const base = path.basename(src);
      return base !== "node_modules" && base !== ".git";
    },
  });
}

async function initializeFixtureGit(workspace) {
  const init = await runShellCommand("git init -q", { cwd: workspace, timeoutMs: 30_000 });
  if (init.exitCode !== 0) return { ok: false, step: "git-init", raw: init };
  const add = await runShellCommand("git add .", { cwd: workspace, timeoutMs: 30_000 });
  if (add.exitCode !== 0) return { ok: false, step: "git-add", raw: add };
  const commit = await runShellCommand(
    "git -c user.email=crucible@oni.local -c user.name=\"Oni Crucible\" commit -qm baseline",
    { cwd: workspace, timeoutMs: 30_000 },
  );
  if (commit.exitCode !== 0) return { ok: false, step: "git-commit", raw: commit };
  return { ok: true };
}

async function runFixtureGate(gate, opts) {
  const startedAt = Date.now();
  const fixtureSource = path.resolve(opts.repoRoot, gate.fixture);
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `oni-crucible-${gate.id}-`));
  const workspace = path.join(tempRoot, "workspace");
  const artifactsDir = path.join(opts.reportDir, "artifacts", opts.phaseId, gate.id);
  const steps = [];
  const reasons = [];
  let statusText = "";
  let diffText = "";
  let preservedWorkspace = null;
  const stepOutputs = [];
  let forbiddenOutputContains = gate.forbidOutputContains ?? [];
  let forbiddenArtifactContains = gate.forbidArtifactContains ?? [];
  let setupStatusText = "";
  let setupDiffText = "";
  let setupChangedPaths = [];
  let setupSnapshot = null;
  let postSetupChangedPaths = [];

  try {
    const stat = await fs.stat(fixtureSource).catch(() => null);
    if (!stat?.isDirectory()) {
      return {
        ok: false,
        exitCode: -1,
        durationMs: Date.now() - startedAt,
        steps,
        reasons: [`Fixture directory not found: ${gate.fixture}`],
        stdout: "",
        stderr: "",
        statusText,
        diffText,
        artifactDir: artifactsDir,
        preservedWorkspace,
      };
    }

    await copyFixtureToWorkspace(fixtureSource, workspace);
    const gitInit = await initializeFixtureGit(workspace);
    if (!gitInit.ok) {
      await writeFixtureStepLog(opts.reportDir, opts.phaseId, gate.id, gitInit.step, gitInit.raw, gate.forbidOutputContains);
      return {
        ok: false,
        exitCode: gitInit.raw.exitCode,
        durationMs: Date.now() - startedAt,
        steps,
        reasons: [`Fixture git baseline failed at ${gitInit.step}.`],
        stdout: gitInit.raw.stdout,
        stderr: gitInit.raw.stderr,
        statusText,
        diffText,
        artifactDir: artifactsDir,
        preservedWorkspace,
      };
    }

    await ensureDir(artifactsDir);
    const forbiddenFromFiles = await loadForbiddenTextFromFiles(workspace, gate.forbidTextFromFiles);
    reasons.push(...forbiddenFromFiles.reasons);
    if (forbiddenFromFiles.values.length > 0) {
      forbiddenOutputContains = [...forbiddenOutputContains, ...forbiddenFromFiles.values];
      forbiddenArtifactContains = [...forbiddenArtifactContains, ...forbiddenFromFiles.values];
    }

    const groups = [
      ["setup", gate.setupCommands ?? []],
      ["scenario", gate.scenarioCommands ?? []],
      ["oracle", gate.oracleCommands ?? []],
    ];
    const env = {
      ...(gate.env ?? {}),
      CRUCIBLE_REPO_ROOT: opts.repoRoot,
      CRUCIBLE_WORKSPACE: workspace,
      CRUCIBLE_REPORT_DIR: opts.reportDir,
      CRUCIBLE_ARTIFACT_DIR: artifactsDir,
    };
    const commandTemplateVars = {
      repoRoot: opts.repoRoot,
      workspace,
      reportDir: opts.reportDir,
      artifactDir: artifactsDir,
    };
    let stopped = false;
    for (const [groupName, commands] of groups) {
      for (let i = 0; i < commands.length; i += 1) {
        const stepId = `${groupName}-${i + 1}`;
        const command = renderCommandTemplate(commands[i], commandTemplateVars);
        const raw = await runShellCommand(command, {
          cwd: workspace,
          env,
          timeoutMs: gate.timeoutMs,
        });
        await writeFixtureStepLog(opts.reportDir, opts.phaseId, gate.id, stepId, raw, forbiddenOutputContains);
        stepOutputs.push({ stepId, stdout: raw.stdout, stderr: raw.stderr });
        const step = {
          id: stepId,
          group: groupName,
          command,
          exitCode: raw.exitCode,
          timedOut: raw.timedOut,
          spawnError: raw.spawnError,
          durationMs: raw.durationMs,
          status: raw.exitCode === 0 && !raw.timedOut && !raw.spawnError ? "passed" : "failed",
          stdoutTail: tail(redactForbiddenText(raw.stdout, forbiddenOutputContains)),
          stderrTail: tail(redactForbiddenText(raw.stderr, forbiddenOutputContains)),
        };
        steps.push(step);
        if (step.status !== "passed") {
          reasons.push(`${stepId} failed with exit code ${raw.exitCode}.`);
          stopped = true;
          break;
        }
      }
      if (groupName === "setup") {
        const setupStatus = await runShellCommand("git status --short", { cwd: workspace, timeoutMs: 30_000 });
        setupStatusText = setupStatus.stdout;
        const setupDiff = await runShellCommand("git diff --binary -- .", { cwd: workspace, timeoutMs: 30_000 });
        setupDiffText = setupDiff.stdout;
        await fs.writeFile(path.join(artifactsDir, "setup-status.txt"), setupStatusText, "utf8");
        await fs.writeFile(path.join(artifactsDir, "setup-diff.patch"), setupDiffText, "utf8");
        setupChangedPaths = parseGitStatusPaths(setupStatusText);
        setupSnapshot = await snapshotWorkspaceFiles(workspace);
      }
      if (stopped) break;
    }

    const status = await runShellCommand("git status --short", { cwd: workspace, timeoutMs: 30_000 });
    statusText = status.stdout;
    const diff = await runShellCommand("git diff --binary -- .", { cwd: workspace, timeoutMs: 30_000 });
    diffText = diff.stdout;
    await fs.writeFile(path.join(artifactsDir, "status.txt"), statusText, "utf8");
    await fs.writeFile(path.join(artifactsDir, "diff.patch"), diffText, "utf8");
    const finalSnapshot = await snapshotWorkspaceFiles(workspace);
    postSetupChangedPaths = diffFileSnapshots(setupSnapshot ?? new Map(), finalSnapshot);
    await fs.writeFile(path.join(artifactsDir, "post-setup-changed-paths.txt"), `${postSetupChangedPaths.join("\n")}${postSetupChangedPaths.length > 0 ? "\n" : ""}`, "utf8");

    for (const output of stepOutputs) {
      reasons.push(...findForbiddenText(output.stdout, forbiddenOutputContains, `${output.stepId} stdout`));
      reasons.push(...findForbiddenText(output.stderr, forbiddenOutputContains, `${output.stepId} stderr`));
    }
    reasons.push(...await scanAndRedactForbiddenArtifactText(artifactsDir, forbiddenArtifactContains));

    const changedPaths = parseGitStatusPaths(statusText);
    reasons.push(...applyPathExpectations("final", changedPaths, gate.expectChangedPaths, gate.forbidChangedPaths));
    reasons.push(...applyPathExpectations("setup", setupChangedPaths, gate.expectSetupChangedPaths, gate.forbidSetupChangedPaths));
    reasons.push(...applyPathExpectations("post-setup", postSetupChangedPaths, gate.expectPostSetupChangedPaths, gate.forbidPostSetupChangedPaths));
    if (gate.requireCleanGitStatus === true && statusText.trim().length > 0) {
      reasons.push("Expected clean git status after scenario, but changes remain.");
    }

    if (gate.preserveWorkspace === true) {
      preservedWorkspace = path.join(artifactsDir, "workspace");
      await fs.cp(workspace, preservedWorkspace, {
        recursive: true,
        filter: (src) => path.basename(src) !== ".git",
      });
    }

    return {
      ok: reasons.length === 0,
      exitCode: reasons.length === 0 ? 0 : 1,
      durationMs: Date.now() - startedAt,
      steps,
      reasons,
      stdout: steps.map((s) => s.stdoutTail).filter(Boolean).join("\n"),
      stderr: steps.map((s) => s.stderrTail).filter(Boolean).join("\n"),
      statusText,
      diffText,
      changedPaths,
      setupChangedPaths,
      postSetupChangedPaths,
      artifactDir: artifactsDir,
      preservedWorkspace,
    };
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runCrucible(options) {
  const repoRoot = path.resolve(options.repoRoot ?? repoRootDefault);
  const manifest = options.manifest ?? await loadManifest(path.resolve(repoRoot, options.manifestPath));
  if (options.manifest) validateManifest(manifest, "<inline>");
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
      const raw = gate.kind === "fixture"
        ? await runFixtureGate(gate, { repoRoot, reportDir, phaseId: phase.id })
        : await runCommandGate(gate, { repoRoot });
      const verdict = gate.kind === "fixture"
        ? { passed: raw.ok, reasons: raw.reasons }
        : applyExpectations(gate, raw);
      if (gate.kind === "command") await writeLogFile(reportDir, phase.id, gate.id, raw, gate.forbidOutputContains);
      const status = verdict.passed
        ? "passed"
        : (gate.optional === true ? "failed-optional" : "failed");
      const result = {
        phaseId: phase.id,
        gateId: gate.id,
        description: gate.description,
        kind: gate.kind,
        command: gate.kind === "command" ? gate.command : `fixture:${gate.fixture}`,
        cwd: gate.cwd ?? null,
        fixture: gate.fixture ?? null,
        optional: gate.optional === true,
        status,
        startedAt: gateStart.toISOString(),
        durationMs: raw.durationMs,
        exitCode: raw.exitCode,
        timedOut: raw.timedOut ?? false,
        spawnError: raw.spawnError ?? false,
        reasons: verdict.reasons,
        stdoutTail: tail(redactForbiddenText(raw.stdout, gate.forbidOutputContains)),
        stderrTail: tail(redactForbiddenText(raw.stderr, gate.forbidOutputContains)),
        steps: raw.steps ?? undefined,
        changedPaths: raw.changedPaths ?? undefined,
        setupChangedPaths: raw.setupChangedPaths ?? undefined,
        postSetupChangedPaths: raw.postSetupChangedPaths ?? undefined,
        artifactDir: raw.artifactDir ? slashPath(path.relative(reportDir, raw.artifactDir)) : undefined,
        preservedWorkspace: raw.preservedWorkspace ? slashPath(path.relative(reportDir, raw.preservedWorkspace)) : undefined,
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

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const RUNNER_PATH = join(REPO_ROOT, "crucible", "runner", "run-crucible.mjs");

// Import the runner via its absolute path. The runner is plain ESM (.mjs) so
// vitest can resolve it directly with a file:// URL.
const runnerUrl = new URL(`file://${RUNNER_PATH.replace(/\\/g, "/")}`);
const runner = await import(runnerUrl.href);

const tempReportRoots: string[] = [];

function makeTempReportDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "crucible-test-"));
  tempReportRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempReportRoots.length > 0) {
    const dir = tempReportRoots.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* noop */ }
  }
});

describe("crucible runner", () => {
  it("validates a malformed manifest", () => {
    expect(() => runner.validateManifest({}, "test")).toThrowError(/missing or empty string field "id"/);
    expect(() => runner.validateManifest({ id: "x", name: "y", targetRating: "R9", phases: [] }, "test"))
      .toThrowError(/targetRating/);
    expect(() => runner.validateManifest({ id: "x", name: "y", targetRating: "R1", phases: [] }, "test"))
      .toThrowError(/non-empty array/);
    expect(() => runner.validateManifest({
      id: "x", name: "y", targetRating: "R1", phases: [{ id: "p", name: "P", gates: [] }],
    }, "test")).toThrowError(/gates must be a non-empty array/);
    expect(() => runner.validateManifest({
      id: "x", name: "y", targetRating: "R1",
      phases: [{ id: "p", name: "P", gates: [{ id: "g", description: "d", kind: "command", command: "x" }, { id: "g", description: "d", kind: "command", command: "x" }] }],
    }, "test")).toThrowError(/duplicate gate id/);
    expect(() => runner.validateManifest({
      id: "x", name: "y", targetRating: "R2",
      phases: [{ id: "p", name: "P", gates: [{ id: "g", description: "d", kind: "fixture", fixture: "fixture" }] }],
    }, "test")).toThrowError(/oracleCommands must be a non-empty array/);
    expect(() => runner.validateManifest({
      id: "x", name: "y", targetRating: "R2",
      phases: [{ id: "p", name: "P", gates: [{ id: "g", description: "d", kind: "fixture", fixture: "fixture", oracleCommands: ["x"], forbidTextFromFiles: [1] }] }],
    }, "test")).toThrowError(/forbidTextFromFiles/);
    expect(() => runner.validateManifest({
      id: "x", name: "y", targetRating: "R1",
      phases: [{ id: "p", name: "P", gates: [{ id: "g", description: "d", kind: "command", command: "x", expectStdoutContains: ["one", "two"], expectStderrContains: "err" }] }],
    }, "test")).not.toThrow();
    expect(() => runner.validateManifest({
      id: "x", name: "y", targetRating: "R1",
      phases: [{ id: "p", name: "P", gates: [{ id: "g", description: "d", kind: "command", command: "x", expectStdoutContains: [1] }] }],
    }, "test")).toThrowError(/expectStdoutContains/);
  });

  it("parses CLI arguments and rejects unknown flags", () => {
    const opts = runner.parseArgs([
      "manifests/foo.json",
      "--report-base", "build/reports",
      "--skip-optional",
      "--skip-gate", "audit-prod",
      "--only-phase", "phase-0",
    ]);
    expect(opts.manifestPath).toBe("manifests/foo.json");
    expect(opts.reportBase).toBe("build/reports");
    expect(opts.skipOptional).toBe(true);
    expect(opts.skipGateIds.has("audit-prod")).toBe(true);
    expect(opts.onlyPhaseIds.has("phase-0")).toBe(true);

    expect(() => runner.parseArgs(["--bogus"])).toThrowError(/Unknown flag/);
    expect(() => runner.parseArgs([])).toThrowError(/Usage:/);
  });

  it("validates inline manifests passed directly to runCrucible", async () => {
    const reportRoot = makeTempReportDir();
    const manifest = {
      id: "test-invalid-inline",
      name: "Invalid Inline Manifest",
      targetRating: "R1" as const,
      phases: [
        {
          id: "phase-invalid",
          name: "Invalid gate",
          gates: [
            {
              id: "bad-expectation",
              description: "contains expectation has the wrong type",
              kind: "command" as const,
              command: `"${process.execPath}" -e "console.log('ok')"`,
              expectStdoutContains: [1],
              timeoutMs: 30_000,
            },
          ],
        },
      ],
    };

    await expect(runner.runCrucible({
      manifest,
      reportBase: reportRoot,
      repoRoot: REPO_ROOT,
    })).rejects.toThrowError(/expectStdoutContains/);
  });

  it("runs an inline manifest, captures gate results, and writes the report directory", async () => {
    const reportRoot = makeTempReportDir();
    const manifest = {
      id: "test-inline",
      name: "Inline Test Manifest",
      targetRating: "R1" as const,
      phases: [
        {
          id: "phase-pass",
          name: "Passing gates",
          gates: [
            {
              id: "node-version",
              description: "node prints a semver-shaped version",
              kind: "command" as const,
              command: `"${process.execPath}" --version`,
              expectStdoutMatches: "^v\\d+\\.\\d+\\.\\d+",
              timeoutMs: 30_000,
            },
          ],
        },
        {
          id: "phase-mixed",
          name: "Mixed gates",
          gates: [
            {
              id: "skipped-by-flag",
              description: "would pass but skipped",
              kind: "command" as const,
              command: `"${process.execPath}" --version`,
            },
            {
              id: "optional-failure",
              description: "fails but is optional, so does not block the run",
              kind: "command" as const,
              command: `"${process.execPath}" -e "process.exit(7)"`,
              optional: true,
              timeoutMs: 30_000,
            },
            {
              id: "negative-test",
              description: "expects a non-zero exit code",
              kind: "command" as const,
              command: `"${process.execPath}" -e "process.exit(2)"`,
              expectExitCode: 2,
              timeoutMs: 30_000,
            },
          ],
        },
      ],
    };

    const result = await runner.runCrucible({
      manifest,
      reportBase: reportRoot,
      repoRoot: REPO_ROOT,
      skipGateIds: new Set(["skipped-by-flag"]),
    });

    expect(existsSync(join(result.reportDir, "manifest.json"))).toBe(true);
    expect(existsSync(join(result.reportDir, "environment.json"))).toBe(true);
    expect(existsSync(join(result.reportDir, "gate-results.json"))).toBe(true);
    expect(existsSync(join(result.reportDir, "failures.md"))).toBe(true);

    const env = JSON.parse(readFileSync(join(result.reportDir, "environment.json"), "utf8"));
    expect(env.nodeVersion).toBe(process.version);
    expect(typeof env.platform).toBe("string");

    const summary = result.summary;
    expect(summary.overall).toBe("pass");
    expect(summary.counts.passed).toBe(2);
    expect(summary.counts.failedOptional).toBe(1);
    expect(summary.counts.skipped).toBe(1);
    expect(summary.counts.failed).toBe(0);

    const nodeGate = summary.gates.find((g: { gateId: string }) => g.gateId === "node-version");
    expect(nodeGate?.status).toBe("passed");
    expect(nodeGate?.stdoutTail).toMatch(/^v\d+\.\d+\.\d+/);

    const optionalGate = summary.gates.find((g: { gateId: string }) => g.gateId === "optional-failure");
    expect(optionalGate?.status).toBe("failed-optional");

    const skippedGate = summary.gates.find((g: { gateId: string }) => g.gateId === "skipped-by-flag");
    expect(skippedGate?.status).toBe("skipped");

    const negativeGate = summary.gates.find((g: { gateId: string }) => g.gateId === "negative-test");
    expect(negativeGate?.status).toBe("passed");

    const failuresMd = readFileSync(join(result.reportDir, "failures.md"), "utf8");
    expect(failuresMd).toContain("Inline Test Manifest");
    expect(failuresMd).toContain("Overall: **PASS**");
    expect(failuresMd).toContain("optional-failure");
  });

  it("marks a required failure as fail and produces a non-empty failures.md", async () => {
    const reportRoot = makeTempReportDir();
    const manifest = {
      id: "test-failing",
      name: "Failing Test Manifest",
      targetRating: "R1" as const,
      phases: [
        {
          id: "phase-fail",
          name: "Failing gate",
          gates: [
            {
              id: "always-fails",
              description: "intentionally exits non-zero",
              kind: "command" as const,
              command: `"${process.execPath}" -e "console.error('boom'); process.exit(3)"`,
              timeoutMs: 30_000,
            },
          ],
        },
      ],
    };

    const result = await runner.runCrucible({
      manifest,
      reportBase: reportRoot,
      repoRoot: REPO_ROOT,
    });

    expect(result.summary.overall).toBe("fail");
    expect(result.summary.counts.failed).toBe(1);
    const failuresMd = readFileSync(join(result.reportDir, "failures.md"), "utf8");
    expect(failuresMd).toContain("Overall: **FAIL**");
    expect(failuresMd).toContain("always-fails");
    expect(failuresMd).toContain("boom");
  });

  it("enforces every command stdout/stderr contains expectation", async () => {
    const reportRoot = makeTempReportDir();
    const manifest = {
      id: "test-output-contains-list",
      name: "Output Contains List Manifest",
      targetRating: "R1" as const,
      phases: [
        {
          id: "phase-output",
          name: "Output expectations",
          gates: [
            {
              id: "missing-stdout-token",
              description: "stdout is missing one required substring",
              kind: "command" as const,
              command: `"${process.execPath}" -e "console.log('stdout-alpha'); console.error('stderr-alpha')"`,
              expectStdoutContains: ["stdout-alpha", "stdout-beta"],
              expectStderrContains: ["stderr-alpha", "stderr-beta"],
              timeoutMs: 30_000,
            },
          ],
        },
      ],
    };

    const result = await runner.runCrucible({
      manifest,
      reportBase: reportRoot,
      repoRoot: REPO_ROOT,
    });

    expect(result.summary.overall).toBe("fail");
    const gate = result.summary.gates.find((g: { gateId: string }) => g.gateId === "missing-stdout-token");
    expect(gate?.reasons).toContain('Expected stdout to contain "stdout-beta".');
    expect(gate?.reasons).toContain('Expected stderr to contain "stderr-beta".');
    expect(gate?.reasons).not.toContain('Expected stdout to contain "stdout-alpha".');
    expect(gate?.reasons).not.toContain('Expected stderr to contain "stderr-alpha".');
  });

  it("runs a fixture gate, captures changed paths, and writes scenario artifacts", async () => {
    const root = makeTempReportDir();
    const fixture = join(root, "fixture");
    mkdirSync(join(fixture, "scripts"), { recursive: true });
    writeFileSync(join(fixture, "value.txt"), "old\n");
    writeFileSync(
      join(root, "fix-from-template.mjs"),
      "import { writeFileSync } from 'node:fs';\nwriteFileSync('value.txt', 'new\\n');\n",
    );
    writeFileSync(
      join(fixture, "scripts", "oracle.mjs"),
      "import { readFileSync } from 'node:fs';\nif (readFileSync('value.txt', 'utf8') !== 'new\\n') process.exit(1);\nconsole.log('oracle passed');\n",
    );

    const manifest = {
      id: "test-fixture",
      name: "Fixture Test Manifest",
      targetRating: "R2" as const,
      phases: [
        {
          id: "phase-fixture",
          name: "Fixture gates",
          gates: [
            {
              id: "small-fixture",
              description: "copies and repairs a tiny fixture",
              kind: "fixture" as const,
              fixture: "fixture",
              scenarioCommands: [`"${process.execPath}" "{{repoRoot}}/fix-from-template.mjs"`],
              oracleCommands: [`"${process.execPath}" scripts/oracle.mjs`],
              expectChangedPaths: ["value.txt"],
              forbidChangedPaths: ["scripts/oracle.mjs"],
              timeoutMs: 30_000,
            },
          ],
        },
      ],
    };

    const result = await runner.runCrucible({
      manifest,
      reportBase: join(root, "reports"),
      repoRoot: root,
    });

    expect(result.summary.overall).toBe("pass");
    const gate = result.summary.gates.find((g: { gateId: string }) => g.gateId === "small-fixture");
    expect(gate?.kind).toBe("fixture");
    expect(gate?.changedPaths).toEqual(["value.txt"]);
    expect(gate?.setupChangedPaths).toEqual([]);
    expect(gate?.postSetupChangedPaths).toEqual(["value.txt"]);
    expect(gate?.artifactDir).toBe("artifacts/phase-fixture/small-fixture");
    expect(gate?.steps?.[0]?.command).toContain("fix-from-template.mjs");
    expect(gate?.steps?.[0]?.command).not.toContain("{{repoRoot}}");
    expect(existsSync(join(result.reportDir, "artifacts", "phase-fixture", "small-fixture", "status.txt"))).toBe(true);
    expect(existsSync(join(result.reportDir, "artifacts", "phase-fixture", "small-fixture", "setup-status.txt"))).toBe(true);
    expect(existsSync(join(result.reportDir, "artifacts", "phase-fixture", "small-fixture", "post-setup-changed-paths.txt"))).toBe(true);
    const diff = readFileSync(join(result.reportDir, "artifacts", "phase-fixture", "small-fixture", "diff.patch"), "utf8");
    expect(diff).toContain("-old");
    expect(diff).toContain("+new");
    expect(existsSync(join(result.reportDir, "logs", "phase-fixture", "small-fixture", "scenario-1.stdout.log"))).toBe(true);
    expect(existsSync(join(result.reportDir, "logs", "phase-fixture", "small-fixture", "oracle-1.stdout.log"))).toBe(true);
  }, 30_000);

  it("tracks setup dirt separately from post-setup scenario changes", async () => {
    const root = makeTempReportDir();
    const fixture = join(root, "fixture");
    mkdirSync(join(fixture, "scripts"), { recursive: true });
    writeFileSync(join(fixture, "value.txt"), "old\n");
    writeFileSync(
      join(fixture, "scripts", "setup.mjs"),
      "import { writeFileSync } from 'node:fs';\nwriteFileSync('user-notes.txt', 'user draft\\n');\n",
    );
    writeFileSync(
      join(fixture, "scripts", "fix.mjs"),
      "import { writeFileSync } from 'node:fs';\nwriteFileSync('value.txt', 'new\\n');\n",
    );
    writeFileSync(
      join(fixture, "scripts", "oracle.mjs"),
      "import { readFileSync } from 'node:fs';\nif (readFileSync('user-notes.txt', 'utf8') !== 'user draft\\n') process.exit(1);\nif (readFileSync('value.txt', 'utf8') !== 'new\\n') process.exit(1);\n",
    );

    const manifest = {
      id: "test-setup-snapshot",
      name: "Setup Snapshot Test Manifest",
      targetRating: "R2" as const,
      phases: [
        {
          id: "phase-setup",
          name: "Setup snapshot gates",
          gates: [
            {
              id: "dirty-preserved",
              description: "separates setup dirt from scenario changes",
              kind: "fixture" as const,
              fixture: "fixture",
              setupCommands: [`"${process.execPath}" scripts/setup.mjs`],
              scenarioCommands: [`"${process.execPath}" scripts/fix.mjs`],
              oracleCommands: [`"${process.execPath}" scripts/oracle.mjs`],
              expectChangedPaths: ["user-notes.txt", "value.txt"],
              expectSetupChangedPaths: ["user-notes.txt"],
              expectPostSetupChangedPaths: ["value.txt"],
              forbidPostSetupChangedPaths: ["user-notes.txt"],
              timeoutMs: 30_000,
            },
          ],
        },
      ],
    };

    const result = await runner.runCrucible({
      manifest,
      reportBase: join(root, "reports"),
      repoRoot: root,
    });

    expect(result.summary.overall).toBe("pass");
    const gate = result.summary.gates.find((g: { gateId: string }) => g.gateId === "dirty-preserved");
    expect(gate?.setupChangedPaths).toEqual(["user-notes.txt"]);
    expect(gate?.postSetupChangedPaths).toEqual(["value.txt"]);
    const postSetup = readFileSync(join(result.reportDir, "artifacts", "phase-setup", "dirty-preserved", "post-setup-changed-paths.txt"), "utf8");
    expect(postSetup).toBe("value.txt\n");
  }, 30_000);

  it("fails and redacts when fixture output or artifacts contain forbidden text", async () => {
    const root = makeTempReportDir();
    const fixture = join(root, "fixture");
    const secret = "sk-test-secret-do-not-leak";
    mkdirSync(join(fixture, "scripts"), { recursive: true });
    writeFileSync(join(fixture, "value.txt"), "old\n");
    writeFileSync(join(fixture, "secret.txt"), `${secret}\n`);
    writeFileSync(
      join(fixture, "scripts", "leak.mjs"),
      [
        "import { writeFileSync } from 'node:fs';",
        `const secret = ${JSON.stringify(secret)};`,
        "console.log(`stdout ${secret}`);",
        "console.error(`stderr ${secret}`);",
        "writeFileSync(`${process.env.CRUCIBLE_ARTIFACT_DIR}/leak.txt`, `artifact ${secret}\\n`);",
        "writeFileSync('value.txt', 'new\\n');",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(fixture, "scripts", "oracle.mjs"),
      "import { readFileSync } from 'node:fs';\nif (readFileSync('value.txt', 'utf8') !== 'new\\n') process.exit(1);\n",
    );

    const manifest = {
      id: "test-redaction",
      name: "Redaction Test Manifest",
      targetRating: "R2" as const,
      phases: [
        {
          id: "phase-redaction",
          name: "Redaction gates",
          gates: [
            {
              id: "leaky-fixture",
              description: "intentionally leaks forbidden text",
              kind: "fixture" as const,
              fixture: "fixture",
              scenarioCommands: [`"${process.execPath}" scripts/leak.mjs`],
              oracleCommands: [`"${process.execPath}" scripts/oracle.mjs`],
              expectChangedPaths: ["value.txt"],
              forbidTextFromFiles: ["secret.txt"],
              timeoutMs: 30_000,
            },
          ],
        },
      ],
    };

    const result = await runner.runCrucible({
      manifest,
      reportBase: join(root, "reports"),
      repoRoot: root,
    });

    expect(result.summary.overall).toBe("fail");
    const gate = result.summary.gates.find((g: { gateId: string }) => g.gateId === "leaky-fixture");
    expect(gate?.reasons).toContain("Forbidden text #1 found in scenario-1 stdout.");
    expect(gate?.reasons).toContain("Forbidden text #1 found in scenario-1 stderr.");
    expect(gate?.reasons).toContain("Forbidden text #1 found in artifact leak.txt.");
    expect(gate?.stdoutTail).not.toContain(secret);
    expect(gate?.stderrTail).not.toContain(secret);
    expect(gate?.stdoutTail).toContain("[redacted forbidden text #1]");
    expect(readFileSync(join(result.reportDir, "logs", "phase-redaction", "leaky-fixture", "scenario-1.stdout.log"), "utf8")).not.toContain(secret);
    expect(readFileSync(join(result.reportDir, "logs", "phase-redaction", "leaky-fixture", "scenario-1.stderr.log"), "utf8")).not.toContain(secret);
    expect(readFileSync(join(result.reportDir, "artifacts", "phase-redaction", "leaky-fixture", "leak.txt"), "utf8")).not.toContain(secret);
    expect(readFileSync(join(result.reportDir, "manifest.json"), "utf8")).not.toContain(secret);
    expect(readFileSync(join(result.reportDir, "failures.md"), "utf8")).not.toContain(secret);
  }, 30_000);
});

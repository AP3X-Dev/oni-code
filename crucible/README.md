# Oni Crucible

Executable harness for the readiness gates described in
[`docs/CRUCIBLE.md`](../docs/CRUCIBLE.md). The crucible runs declarative
manifests of phases and gates, captures evidence into a timestamped report
directory, and exits non-zero on any required failure.

## Layout

```text
crucible/
  manifest.schema.json   JSON Schema 2020-12 for manifests.
  fixtures/              Disposable scenario repositories for R2+ gates.
  manifests/
    local-r1.json        Phase 0 + Phase 1 gates for local R1 readiness.
    local-r2-foundation.json
                         First fixture/oracle + scripted Oni SDK gates; not a
                         full R2 promotion run.
  runner/
    run-crucible.mjs     Zero-dependency Node 20+ runner. Importable + CLI.
  scenarios/             Reusable scenario drivers for fixture gates.
```

Runs write to `crucible-reports/<manifest-id>-<timestamp>/`:

```text
crucible-reports/local-r1-2026-05-05T18-50-00-000Z/
  manifest.json          Copy of the manifest used.
  environment.json       OS/Node/npm/git metadata.
  gate-results.json      Structured per-gate results + counts.
  failures.md            Human-readable failure summary.
  logs/<phase>/          stdout/stderr captures per gate.
  artifacts/<phase>/     Fixture git status, diffs, and scenario artifacts.
```

The reports directory is gitignored.

## Running

From the repo root:

```powershell
npm run crucible:r1
npm run crucible:r2:foundation
# or, more flexibly:
node crucible/runner/run-crucible.mjs crucible/manifests/local-r1.json
```

Useful flags:

- `--report-base <dir>` — override the parent of timestamped report dirs.
- `--report-dir <dir>` — write to an exact directory.
- `--skip-optional` — skip gates marked `optional: true`.
- `--skip-gate <id>` — skip a specific gate (repeatable).
- `--only-phase <id>` — run only the named phase (repeatable).
- `--repo-root <dir>` — anchor `cwd` resolution somewhere other than the
  default repo root.

Exit codes:

- `0` — all required gates passed.
- `1` — at least one required gate failed.
- `2` — manifest could not be loaded or the runner crashed.

## Authoring manifests

Manifests are JSON validated by `manifest.schema.json`. Each phase contains an
ordered list of gates. Command gates run a shell command and are judged by exit
code plus optional stdout/stderr expectations:

```json
{
  "id": "cli-version",
  "description": "oni --version prints package version.",
  "kind": "command",
  "command": "node packages/coding-agent/dist/cli.js --version",
  "expectStdoutMatches": "^[0-9]+\\.[0-9]+\\.[0-9]+",
  "timeoutMs": 60000
}
```

Set `optional: true` on gates that should report findings without blocking the
run. Use `expectExitCode` for negative tests where the gate should fail to run
in order to pass.

Fixture gates copy a fixture directory to a temporary workspace, create a git
baseline commit, run setup/scenario/oracle commands from the workspace root,
and write `git status` plus a binary diff into the report:

```json
{
  "id": "golden-small-ts-lib",
  "description": "Fix a small library bug.",
  "kind": "fixture",
  "fixture": "crucible/fixtures/golden/small-ts-lib",
  "scenarioCommands": ["node scripts/repair-clamp.mjs"],
  "oracleCommands": ["npm test"],
  "expectChangedPaths": ["src/clamp.mjs"],
  "forbidChangedPaths": ["package.json"]
}
```

Fixture command environments include `CRUCIBLE_REPO_ROOT`,
`CRUCIBLE_WORKSPACE`, `CRUCIBLE_REPORT_DIR`, and `CRUCIBLE_ARTIFACT_DIR`.
Fixture commands also support `{{repoRoot}}`, `{{workspace}}`,
`{{reportDir}}`, and `{{artifactDir}}` template variables when an absolute path
is needed inside the command string.
Use `forbidOutputContains` / `forbidArtifactContains` for synthetic literal
leak checks. For secret fixtures, prefer `forbidTextFromFiles`; the manifest
then records only the protected file path while the runner loads and redacts
the file contents from logs, summaries, and report artifacts.
Reports include per-step logs under `logs/<phase>/<gate>/` and artifacts under
`artifacts/<phase>/<gate>/`. The runner also writes `setup-status.txt`,
`setup-diff.patch`, and `post-setup-changed-paths.txt`; use
`expectPostSetupChangedPaths` / `forbidPostSetupChangedPaths` to prove the
scenario changed only the intended files after any setup-created dirty-worktree
state. Use `preserveWorkspace: true` only when a failing scenario needs a full
final workspace copy.

The R2 foundation manifest intentionally includes a direct repair script,
`golden-small-ts-lib-oni-scripted`, a dirty-worktree variant, a secret-guard
variant, and an MCP stdio unclean-close transport gate. The scripted Oni gates
drive the SDK with a deterministic `MockDriver`, verify that the real
`read_file` -> `edit_file` loop can repair the fixture, preserve a simulated
pre-existing user edit through post-setup path checks, prevent protected fixture
text from appearing in reports, and write observed agent events to
`oni-events.jsonl`. The transport gate proves late writes after a closed MCP
child process surface as stable disconnected errors rather than raw `EPIPE` /
transport-close leaks.

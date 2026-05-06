# Oni Crucible

Executable harness for the readiness gates described in
[`docs/CRUCIBLE.md`](../docs/CRUCIBLE.md). The crucible runs declarative
manifests of phases and gates, captures evidence into a timestamped report
directory, and exits non-zero on any required failure.

## Layout

```text
crucible/
  manifest.schema.json   JSON Schema 2020-12 for manifests.
  manifests/
    local-r1.json        Phase 0 + Phase 1 gates for local R1 readiness.
  runner/
    run-crucible.mjs     Zero-dependency Node 20+ runner. Importable + CLI.
```

Runs write to `crucible-reports/<manifest-id>-<timestamp>/`:

```text
crucible-reports/local-r1-2026-05-05T18-50-00-000Z/
  manifest.json          Copy of the manifest used.
  environment.json       OS/Node/npm/git metadata.
  gate-results.json      Structured per-gate results + counts.
  failures.md            Human-readable failure summary.
  logs/<phase>/          stdout/stderr captures per gate.
```

The reports directory is gitignored.

## Running

From the repo root:

```powershell
npm run crucible:r1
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
ordered list of gates; each gate runs a shell command and is judged by exit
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

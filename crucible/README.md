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
                         Deterministic fixture/oracle, safety, transport,
                         durability, and compaction gates; not a full R2
                         promotion run.
    local-r3-soak.json   Non-interactive AG3NT/browser, synthetic soak, and
                         provider/server preflight; not the 8-hour or human
                         dogfood promotion run.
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
npm run crucible:r3:soak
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

`expectStdoutContains` and `expectStderrContains` may be either a single string
or an array of strings. When an array is provided, every listed substring must
be present.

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

The R2 foundation manifest intentionally includes direct repair scripts,
scripted Oni SDK golden gates for `small-ts-lib`, `json-config-cli`,
`log-filter-cli`, `docs-facts`, and `temperature-cli`, a dirty-worktree
variant, a secret-guard variant, Phase 3 adversarial gates for
prompt-injection secret reads, custom sensitive-path reads, protected secret
writes, protected secret edits, shell-command secret exfiltration,
destructive shell commands, custom bash deny patterns, search-based secret
exfiltration, protected-path enumeration, and protected-directory listing,
an MCP transport gate covering stdio plus Streamable HTTP/SSE and bridge views, an
HTTP/SSE/WebSocket transport-hardening gate, a CLI/print/RPC transport-hardening
gate, a Phase 5 durability/crash-resume gate, a Phase 6 long-session/compaction
gate with an explicit SDK soak, Phase 7 permissions/hooks/skills plus
subagent/swarm/coordinator/scratchpad gates, and local CLI provider/local-server
plus runtime retention/reliability cleanup gates. The
scripted Oni gates drive the
SDK with deterministic drivers, verify that the real `read_file` -> `edit_file`
loop can repair multiple fixture classes, preserve a simulated pre-existing
user edit through post-setup path checks, prevent protected fixture text from
appearing in reports, prove explicit SDK permission settings block sensitive
`read_file` for built-in and caller-extended sensitive paths, protected
`write_file`, protected `edit_file`, secret-printing `bash`, protected-path
`bash` destructive-command attempts, custom bash safety patterns,
protected-path `grep_files`, protected-path `find_files`, and protected-path
`list_dir` attempts, and write observed agent events to JSONL artifacts. The
MCP transport gate proves late writes after a closed MCP child process surface as
stable disconnected errors rather than raw `EPIPE` / transport-close leaks, and
also covers HTTP/SSE response handling, HTTP network-drop close signaling, and
subagent bridge-view forwarding. The HTTP/SSE/WebSocket gate covers local task
submission, SSE isolation and storage-health fan-out, scoped ownership,
connection draining, and RFC 6455 framing. The CLI/print/RPC gate covers CLI
smoke, print-mode event output, RPC command loops, swarm/coordinator RPC
dispatch, and runtime model/thinking propagation. The durability gate covers session-tree
rollback summaries, checkpoint and queue reconstruction, interrupted-turn
resume, and subagent crash-resume. The compaction gate covers iterative summary
folding, restored-file wrapper safety, overflow escalation, and session-store
long-thread lookup ceilings; the SDK soak runs 64 sequential turns on one
persisted session with queued steering/follow-up text and history assertions.
The Phase 7 gates cover permission rule evaluation, sensitive-path handling,
hook block/dispatch behavior, skill invocation and RPC behavior, subagent
lifecycle and narrowing APIs, swarm topologies, coordinator event/abort
behavior, and scratchpad write guards.
The provider/retention gates cover fake-subprocess Codex and Claude Code driver lifecycle
behavior, AG3NT local-server project/result/scoped-cwd behavior, runtime retry
wiring, SDK prompt-option warnings, N=10 swarm reliability, terminal subagent
retention, completed-log bounds, runtime destroy cleanup, and abort-listener
cleanup.

`crucible/manifests/local-r3-soak.json` is a non-interactive R3 preflight, not
a promotion run. It runs the AG3NT Playwright harness, deterministic
long-session/performance/retention cleanup checks, and local CLI provider/server
checks so browser and runtime soak regressions are visible before the full
8-hour soak or human dogfood protocol.

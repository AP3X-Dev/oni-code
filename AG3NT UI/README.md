# AG3NT UI Local Connection

This UI talks to the local Oni HTTP/SSE server.

Build the browser assets from the repository root before serving the UI:

```powershell
npm run ag3nt:build
```

The production shell in `AG3NT UI.html` loads prebuilt files from
`AG3NT UI/assets/build/`. It does not use the Tailwind CDN or in-browser Babel.

Start the backend from the repository root:

```powershell
npm run build
node packages/coding-agent/dist/cli.js serve --host 127.0.0.1 --port 8787 --provider codex --model codex/default
```

The server prints a generated local `x-api-key` on startup. To connect from
AG3NT, you have two options:

1. **One-click handshake (recommended).** Open `AG3NT UI.html`, type any
   prompt and hit Send. Settings will open because no key is configured.
   Click **Connect to local oni serve**. A consent popup is served from
   `oni serve` itself at `GET /v1/connect`; click **Authorize this AG3NT
   instance** in that popup and the URL + key are sent back via
   `postMessage` and filled in for you. The popup only renders for
   localhost requests and only sends the key when the requesting AG3NT
   origin is also on localhost.

2. **Manual paste.** Copy the `oni serve` startup output and paste it into
   the "Or paste oni serve output" textarea, or fill the URL and key
   fields directly.

```text
oni serve listening on http://127.0.0.1:8787
x-api-key: oni-...
```

For repeatable local development only, you can still pass `--api-key <key>` or
set `ONI_HTTP_API_KEY`. Do not use the old `oni-local-dev` key for production
or shared machines.

For generated app previews and code loading, serve this directory too:

```powershell
cd "AG3NT UI"
python -m http.server 8788 --bind 127.0.0.1
```

Then open:

```text
http://127.0.0.1:8788/AG3NT%20UI.html
```

AG3NT writes generated static apps under `AG3NT UI/projects/<project-id>/`.
Prompts now start as a general local agent run, not an automatic spec/build
pipeline. The agent can open an existing project, inspect files, apply a
change, answer directly, create a new app, or choose a spec-driven planning
stage when the task is complex enough to need one.

Runs report an explicit route in their typed result:
`answer`, `open_project`, `update_project`, `create_direct`,
`plan_then_build`, or `local_task`. The planning UI is a possible route, not
the default first step.

When the agent selects or creates a project, it writes a per-run result file
under `AG3NT UI/projects/.ag3nt/results/<run-id>.json`. The UI reads that
through the typed local `/v1/ag3nt/result` API, so stale global result files
cannot select the wrong project.

The Preview tab iframes the selected project's real `index.html`, the Code tab
reads real files from that project, and the Planning tab shows either the
general agent route or generated phases/tasks/subtasks plus the live Oni SSE
event stream.

Project discovery uses the typed local `/v1/ag3nt/projects` API. The UI no
longer scrapes the static `/projects/` directory listing.

The browser never receives your ChatGPT/OpenAI subscription token. The local
server calls the installed `codex` CLI, which uses the existing ChatGPT login
stored under your local Codex configuration.

Connection settings are kept in memory by default. Settings has an explicit
"Remember connection on this browser" option; when enabled, the local server
URL and `x-api-key` are stored in browser `localStorage`. Treat that as a local
developer convenience, not a secure shared-browser posture.

The preview iframe runs sandboxed by default — `allow-scripts allow-forms
allow-modals allow-popups`, but **not** `allow-same-origin`. The preview chrome
shows a `sandboxed` badge so the posture is visible. Generated apps that need
real same-origin access (for example, to read this page's `localStorage`) can be
opted in via the Settings "Trust generated app preview (allow same-origin)"
toggle. The toggle defaults to off, the badge flips to `trusted` (amber) when
on, and the toggle should only be used for previews you fully trust because
combining `allow-scripts` with `allow-same-origin` lets the iframe read AG3NT's
DOM and storage.

Streamed event logs are filtered through a redactor before they reach the chat
panel. The redactor masks the configured local API key, common header forms
(`x-api-key:`, `authorization:`, `bearer ...`), `oni-` and `sk-` style keys,
GitHub `ghp_/gho_/ghu_/ghs_/ghr_` tokens, AWS `AKIA...` access keys, JWTs
(`eyJ...`.`eyJ...`.`...`), and PEM private-key blocks. Redaction happens in
the browser before the text is rendered, so no leaked secret survives in the
DOM.

## Browser Harness

Run the AG3NT browser integration harness from the repository root:

```powershell
npm run ag3nt:harness
```

The harness builds AG3NT first, starts a fake Oni HTTP/SSE backend and a static
AG3NT server, then drives the real browser UI with Playwright. It currently
covers the production shell, disconnected state, bad API keys, task creation,
SSE subscription, open-calculator project loading, follow-up routing without
forced spec planning, phase-worker orchestration and merge-policy blocks, and
abort behavior.

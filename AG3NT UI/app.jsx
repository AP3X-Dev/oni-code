// Top-level app: state, Oni HTTP/SSE wiring, planning timeline, Tweaks
const TWEAK_DEFAULS = /*EDITMODE-BEGIN*/{
  "logoVariant": "both"
}/*EDITMODE-END*/;

const BACKEND_STORAGE_KEY = "ag3nt.oni.connection";
const DEFAULT_BACKEND = {
  serverUrl: "http://127.0.0.1:8787",
  apiKey: "",
  sessionId: "",
  staticBaseUrl: "http://127.0.0.1:8788",
  agentRoot: ".",
  workspaceRoot: "AG3NT UI/projects",
  rememberConnection: false,
  trustedPreview: false,
};

const PLANNING_BASE = [
  {
    id: "intake",
    title: "Project intake",
    description: "Interpret the prompt, audience, scope, and likely constraints",
    estimatedTime: "plan",
  },
  {
    id: "spec",
    title: "Write product spec",
    description: "Generate SPEC.md with goals, UX, architecture, data, and acceptance criteria",
    estimatedTime: "plan",
    substeps: [
      { id: "spec-product", title: "Product goals and user workflows", status: "pending" },
      { id: "spec-ux", title: "UI states and interaction model", status: "pending" },
      { id: "spec-architecture", title: "Technical architecture and file plan", status: "pending" },
      { id: "spec-acceptance", title: "Acceptance criteria", status: "pending" },
    ],
  },
  {
    id: "breakdown",
    title: "Break down implementation",
    description: "Generate TASKS.md and PROJECT_PLAN.json with tasks, sub-tasks, and phases",
    estimatedTime: "plan",
  },
];

const DEFAULT_BUILD_PHASE = {
  id: "implementation",
  title: "Implement from spec",
  description: "Build the app from the generated spec and task breakdown",
  estimatedTime: "build",
};

const VERIFY_STEP = {
  id: "verification",
  title: "Verify generated app",
  description: "Load generated files, preview index.html, and surface remaining work",
  estimatedTime: "verify",
};

const AGENT_RUN_STEPS = [
  {
    id: "intake",
    title: "Understand request",
    description: "Classify whether this is an open, inspect, edit, build, plan, or local task",
    estimatedTime: "agent",
  },
  {
    id: "inspect",
    title: "Inspect local context",
    description: "Use the current project, known projects, and filesystem context before acting",
    estimatedTime: "agent",
  },
  {
    id: "route",
    title: "Choose execution route",
    description: "Decide whether planning is needed or whether to act directly",
    estimatedTime: "agent",
  },
  {
    id: "execute",
    title: "Execute request",
    description: "Open, update, create, answer, or run the requested local task",
    estimatedTime: "agent",
  },
  {
    id: "verification",
    title: "Refresh result",
    description: "Load the selected project and preview when the run produces one",
    estimatedTime: "verify",
  },
];

const PHASE_WORKER_IDS = ["planner", "implementer", "reviewer", "tester"];
const PHASE_WORKER_LABELS = {
  planner: "Planner worker",
  implementer: "Implementer worker",
  reviewer: "Reviewer worker",
  tester: "Tester worker",
};

const PHASE_WORKER_FILE_OWNERS = {
  planner: ["SPEC.md", "TASKS.md", "PROJECT_PLAN.json", "README.md"],
  implementer: ["index.html", "styles.css", "app.js", "README.md", "TASKS.md", "package.json"],
  reviewer: ["REVIEW.md"],
  tester: ["TEST_REPORT.md"],
};

const REVIEW_STATUS_PATTERN = /AG3NT_REVIEW_STATUS:\s*(pass|reject|unresolved)/i;
const TEST_STATUS_PATTERN = /AG3NT_TEST_STATUS:\s*(pass|fail|not_run|unresolved)/i;

const PHASE_WORKER_STEPS = [
  {
    id: "route",
    title: "Route selected",
    description: "AG3NT selected spec-driven development for this request",
    estimatedTime: "agent",
  },
  {
    id: "planner",
    title: "Planner worker",
    description: "Create the product spec, task plan, and project plan artifacts",
    estimatedTime: "worker",
  },
  {
    id: "implementer",
    title: "Implementer worker",
    description: "Build the application from the written spec and task breakdown",
    estimatedTime: "worker",
  },
  {
    id: "reviewer",
    title: "Reviewer worker",
    description: "Review the implementation and write findings without hiding unresolved risks",
    estimatedTime: "worker",
  },
  {
    id: "tester",
    title: "Tester worker",
    description: "Run local checks where possible and record the release-readiness result",
    estimatedTime: "worker",
  },
  {
    id: "merge",
    title: "Merge results",
    description: "Refresh files, preview the app, and surface the final worker output",
    estimatedTime: "verify",
  },
];

const buildPlanning = (dynamicPhases = []) => [
  ...PLANNING_BASE,
  ...(dynamicPhases.length > 0 ? dynamicPhases : [DEFAULT_BUILD_PHASE]),
  VERIFY_STEP,
].map(s => ({
  ...s,
  status: s.status || "pending",
  progress: s.progress,
  substeps: s.substeps?.map(ss => ({ ...ss, status: ss.status || "pending" })),
}));

const buildAgentRun = () => AGENT_RUN_STEPS.map(s => ({
  ...s,
  status: "pending",
  progress: s.progress,
}));

const buildPhaseWorkerRun = () => PHASE_WORKER_STEPS.map(s => ({
  ...s,
  status: s.id === "route" ? "completed" : "pending",
  progress: s.id === "route" ? 100 : undefined,
}));

const GENERATED_FILES = [
  "SPEC.md",
  "TASKS.md",
  "PROJECT_PLAN.json",
  "ARCHITECTURE.md",
  "index.html",
  "styles.css",
  "app.js",
  "README.md",
  "REVIEW.md",
  "TEST_REPORT.md",
  "package.json",
];

function loadBackendConfig() {
  try {
    const raw = window.localStorage.getItem(BACKEND_STORAGE_KEY);
    if (!raw) return DEFAULT_BACKEND;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.rememberConnection !== true) return DEFAULT_BACKEND;
    return { ...DEFAULT_BACKEND, ...parsed, rememberConnection: true };
  } catch {
    return DEFAULT_BACKEND;
  }
}

function redactText(value, secrets = []) {
  let text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  if (typeof text !== "string") text = String(value ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      text = text.split(secret).join("[redacted]");
    }
  }
  return text
    .replace(/((?:x-api-key|api[_ -]?key|authorization|bearer)\s*[:=]\s*)(["']?)[^"'\s,}]+/gi, "$1$2[redacted]")
    .replace(/\boni-[A-Za-z0-9_-]{16,}\b/g, "[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[redacted]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[redacted]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/-----BEGIN [A-Z][A-Z ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z][A-Z ]+ PRIVATE KEY-----/g, "[redacted]");
}

function parseConnectionPaste(value) {
  const text = value || "";
  const patch = {};
  const url = text.match(/https?:\/\/[^\s)]+/i)?.[0]?.replace(/[.,;]+$/, "");
  const key = text.match(/x-api-key:\s*([^\s]+)/i)?.[1]
    || text.match(/api-key:\s*([^\s]+)/i)?.[1]
    || text.match(/api key:\s*([^\s]+)/i)?.[1];
  if (url) patch.serverUrl = url;
  if (key) patch.apiKey = key.replace(/[.,;]+$/, "");
  return patch;
}

function normalizeBaseUrl(value) {
  return (value || DEFAULT_BACKEND.serverUrl).replace(/\/+$/, "");
}

function normalizeStaticBaseUrl(value) {
  return (value || DEFAULT_BACKEND.staticBaseUrl).replace(/\/+$/, "");
}

function normalizeWorkspacePath(value) {
  return (value || ".").replace(/[\\/]+$/, "") || ".";
}

function makeProjectId(text) {
  const slug = (text || "app")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36) || "app";
  return `${slug}-${Date.now().toString(36)}`;
}

function makeRunSessionId(projectId, phase) {
  const base = `${projectId}-${phase}-${Date.now().toString(36)}`
    .replace(/[^A-Za-z0-9_-]/g, "-")
    .slice(0, 96);
  return `sess-${base}`;
}

function isPhaseWorker(phase) {
  return PHASE_WORKER_IDS.includes(phase);
}

function phaseLabel(phase) {
  return PHASE_WORKER_LABELS[phase] || (
    phase === "agent" ? "Agent"
    : phase === "planning" ? "Planning"
    : phase === "updating" ? "Update"
    : phase === "building" ? "Build"
    : "Worker"
  );
}

function makePolicyError(message) {
  const error = new Error(message);
  error.name = "Ag3ntPolicyError";
  return error;
}

function snapshotFiles(files = []) {
  return new Map(files.map(file => [file.path, file.content]));
}

function changedGeneratedPaths(beforeFiles = [], afterFiles = []) {
  const before = snapshotFiles(beforeFiles);
  const after = snapshotFiles(afterFiles);
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter(path => before.get(path) !== after.get(path))
    .sort();
}

function validateWorkerOwnership(workerId, beforeFiles = [], afterFiles = []) {
  const allowed = new Set(PHASE_WORKER_FILE_OWNERS[workerId] || []);
  const changed = changedGeneratedPaths(beforeFiles, afterFiles);
  const unauthorized = changed.filter(path => !allowed.has(path));
  return {
    ok: unauthorized.length === 0,
    changed,
    unauthorized,
  };
}

function fileContent(files = [], path) {
  return files.find(file => file.path === path)?.content || "";
}

function parseReviewStatus(files = []) {
  const content = fileContent(files, "REVIEW.md");
  const match = content.match(REVIEW_STATUS_PATTERN);
  return {
    status: match?.[1]?.toLowerCase() || (content ? "missing" : "missing_file"),
    content,
  };
}

function parseTestStatus(files = []) {
  const content = fileContent(files, "TEST_REPORT.md");
  const match = content.match(TEST_STATUS_PATTERN);
  return {
    status: match?.[1]?.toLowerCase() || (content ? "missing" : "missing_file"),
    content,
  };
}

function joinWorkspacePath(root, projectId) {
  return `${(root || DEFAULT_BACKEND.workspaceRoot).replace(/[\\/]+$/, "")}/${projectId}`;
}

function projectFileUrl(config, projectId, path) {
  const cleanPath = path.split("/").map(encodeURIComponent).join("/");
  return `${normalizeStaticBaseUrl(config.staticBaseUrl)}/projects/${encodeURIComponent(projectId)}/${cleanPath}`;
}

function ag3ntApiPath(path, params = {}) {
  const query = new URLSearchParams(params);
  const qs = query.toString();
  return `/v1/ag3nt/${path}${qs ? `?${qs}` : ""}`;
}

function buildSpecPrompt(prompt) {
  return [
    "AG3NT UI spec-driven planning phase.",
    "You are planning a brand new software project before implementation.",
    "Do not vibe-code. Do not create the final app yet except for tiny placeholder scaffolding if needed.",
    "Make reasonable assumptions when the prompt is underspecified and document those assumptions.",
    "Keep all edits inside the current working directory.",
    "",
    "Create these planning artifacts:",
    "1. SPEC.md — full product spec with goals, target users, user flows, UI states, data/state model, architecture, edge cases, and acceptance criteria.",
    "2. TASKS.md — Markdown checklist with phases, tasks, and sub-tasks. Use nested checkboxes.",
    "3. PROJECT_PLAN.json — machine-readable plan with this shape:",
    "{",
    '  "name": "Project name",',
    '  "summary": "One paragraph",',
    '  "assumptions": ["..."],',
    '  "phases": [',
    '    { "id": "phase-1", "title": "Phase title", "description": "Goal", "tasks": [',
    '      { "id": "task-1", "title": "Task title", "description": "What to do", "subtasks": ["Subtask"] }',
    "    ] }",
    "  ]",
    "}",
    "4. README.md — short local run notes.",
    "",
    "User request:",
    prompt,
    "",
    "End with a concise summary of the planned phases and files created.",
  ].join("\n");
}

function buildImplementationPrompt(prompt) {
  return [
    "AG3NT UI spec-driven implementation phase.",
    "Read SPEC.md, TASKS.md, and PROJECT_PLAN.json from the current working directory.",
    "Implement the project according to that written plan. Favor the spec over improvisation.",
    "Build a real, self-contained static web app that runs directly in a browser.",
    "Use index.html, styles.css, app.js, and README.md unless the spec calls for more files.",
    "Update TASKS.md checkboxes to reflect completed work.",
    "Keep all edits inside the current working directory.",
    "",
    "Original user request:",
    prompt,
    "",
    "When finished, briefly describe what you implemented, what remains, and the files changed.",
  ].join("\n");
}

function buildReviewerPrompt(prompt) {
  return [
    "AG3NT UI reviewer phase.",
    "You are a separate Oni worker reviewing the project in the current working directory.",
    "Read SPEC.md, TASKS.md, PROJECT_PLAN.json, README.md, index.html, styles.css, and app.js when present.",
    "Do not edit application files in this phase. Record required fixes in REVIEW.md instead.",
    "Write REVIEW.md with: summary, correctness findings, UX/accessibility findings, security/local-file concerns, and unresolved risks.",
    "The first non-heading line of REVIEW.md must be exactly one of: AG3NT_REVIEW_STATUS: pass, AG3NT_REVIEW_STATUS: reject, or AG3NT_REVIEW_STATUS: unresolved.",
    "Use reject for blocking correctness/security/runtime issues. Use unresolved only when finalization can proceed with a clearly documented residual risk.",
    "Keep all edits inside the current working directory.",
    "",
    "Original user request:",
    prompt,
  ].join("\n");
}

function buildTesterPrompt(prompt) {
  return [
    "AG3NT UI tester phase.",
    "You are a separate Oni worker validating the project in the current working directory.",
    "Inspect the generated app files and run lightweight local checks that fit this project. For a static app, at minimum validate that index.html exists and that referenced local CSS/JS files exist.",
    "Do not invent passing results. If a check cannot be run, record it as not run with a reason.",
    "Write TEST_REPORT.md with checks run, pass/fail/not-run status, defects found, and release notes.",
    "The first non-heading line of TEST_REPORT.md must be exactly one of: AG3NT_TEST_STATUS: pass, AG3NT_TEST_STATUS: fail, AG3NT_TEST_STATUS: not_run, or AG3NT_TEST_STATUS: unresolved.",
    "Do not edit application files in this phase. Record failures in TEST_REPORT.md so the merge policy can decide whether to finalize.",
    "Keep all edits inside the current working directory.",
    "",
    "Original user request:",
    prompt,
  ].join("\n");
}

function buildPhaseWorkerPrompt(workerId, prompt) {
  if (workerId === "planner") return buildSpecPrompt(prompt);
  if (workerId === "implementer") return buildImplementationPrompt(prompt);
  if (workerId === "reviewer") return buildReviewerPrompt(prompt);
  if (workerId === "tester") return buildTesterPrompt(prompt);
  return prompt;
}

function buildChangePrompt(prompt) {
  return [
    "AG3NT UI change request phase.",
    "This is an update to an existing project in the current working directory.",
    "Read the existing files first, especially SPEC.md, TASKS.md, PROJECT_PLAN.json, index.html, styles.css, and app.js when present.",
    "Do not restart the project plan.",
    "Do not rewrite SPEC.md or PROJECT_PLAN.json unless the user explicitly asks to change the product spec or plan.",
    "Apply the requested change directly to the application files.",
    "Update TASKS.md only where it helps reflect completed or changed implementation work.",
    "Keep all edits inside the current working directory.",
    "",
    "User change request:",
    prompt,
    "",
    "When finished, briefly describe what changed, any files touched, and anything still remaining.",
  ].join("\n");
}

function buildAgentPrompt(prompt, context) {
  const knownProjects = context.knownProjects.length > 0
    ? context.knownProjects.map(p => {
        if (typeof p === "string") return `- ${p}`;
        const label = p.name && p.name !== p.id ? `${p.id} (${p.name})` : p.id;
        return `- ${label}`;
      }).join("\n")
    : "- none detected";
  const activeProject = context.activeProjectId
    ? `${context.activeProjectId}${context.activeProjectName ? ` (${context.activeProjectName})` : ""}`
    : "none";
  const activeFiles = context.activeFiles.length > 0
    ? context.activeFiles.map(f => `- ${f.path}`).join("\n")
    : "- none loaded";

  return [
    "AG3NT UI general local agent run.",
    "You are running through Oni/Codex on the user's local machine. Do not assume every request is a new software project.",
    "First decide what the user is asking for, then act directly.",
    "",
    "Valid routes include:",
    "- answer: answer conversationally when no filesystem action is needed.",
    "- open_project: open an existing generated app by selecting the matching project folder.",
    "- update_project: modify the active project or another requested project.",
    "- create_direct: create a new small app or file directly without planning artifacts.",
    "- plan_then_build: use a spec/planning stage for broad, ambiguous, high-risk, or explicitly spec-driven builds.",
    "- local_task: run or inspect something on the local machine that is not a generated app workflow.",
    "",
    "Important behavior:",
    "- If the user asks to open something like the calculator, find the best matching existing project and select it; do not create a new spec.",
    "- If the user asks for a direct small build, you may create and implement it directly without planning artifacts.",
    "- If you choose planning for a complex build, create SPEC.md, TASKS.md, and PROJECT_PLAN.json inside the chosen project folder, then continue implementation only if the plan is clear enough.",
    "- Keep generated app projects under the configured project workspace.",
    "- Preserve existing specs/plans unless the request explicitly changes them.",
    "",
    `Run id: ${context.runId}`,
    `Agent cwd: ${context.agentRoot}`,
    `Project workspace: ${context.workspaceRoot}`,
    `Active project: ${activeProject}`,
    "",
    "Known project folders:",
    knownProjects,
    "",
    "Active project files already loaded in the UI:",
    activeFiles,
    "",
    "When you select, create, update, or plan a project, write this per-run JSON file:",
    `${context.workspaceRoot}/.ag3nt/results/${context.runId}.json`,
    "Create the .ag3nt/results directory if it does not exist.",
    "Do not write any global result file; the UI reads the typed local result API for this run id.",
    "",
    "Use this exact shape:",
    "{",
    `  "runId": "${context.runId}",`,
    '  "route": "answer | open_project | update_project | create_direct | plan_then_build | local_task",',
    '  "action": "open_project | created_project | updated_project | planned_project | answered | local_task",',
    '  "projectId": "folder-name-or-null",',
    '  "projectName": "Human readable name or null",',
    '  "previewPath": "index.html",',
    '  "planningUsed": false,',
    '  "summary": "Short summary for the UI"',
    "}",
    "",
    "User request:",
    prompt,
  ].join("\n");
}

function hasExistingProject(files) {
  return files.some(f => ["SPEC.md", "TASKS.md", "PROJECT_PLAN.json", "index.html", "app.js", "styles.css"].includes(f.path));
}

function normalizeProjectResultId(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null") return "";
  if (/[\\/]/.test(trimmed) || trimmed.includes("..")) return "";
  return trimmed;
}

function stripJsonFence(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return (fenced ? fenced[1] : text).trim();
}

function slugId(value, fallback) {
  const slug = String(value || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || fallback;
}

function parseGeneratedPhases(files) {
  const plan = files.find(f => f.path === "PROJECT_PLAN.json");
  if (plan?.content) {
    try {
      const parsed = JSON.parse(stripJsonFence(plan.content));
      if (Array.isArray(parsed.phases)) {
        return parsed.phases.slice(0, 8).map((phase, i) => {
          const tasks = Array.isArray(phase.tasks) ? phase.tasks : [];
          return {
            id: `phase-${slugId(phase.id || phase.title, String(i + 1))}`,
            title: String(phase.title || phase.name || `Phase ${i + 1}`),
            description: String(phase.description || phase.goal || "Planned implementation phase"),
            estimatedTime: "planned",
            substeps: tasks.slice(0, 12).map((task, j) => ({
              id: `task-${slugId(task.id || task.title, `${i + 1}-${j + 1}`)}`,
              title: String(task.title || task.name || `Task ${j + 1}`),
              description: Array.isArray(task.subtasks)
                ? task.subtasks.slice(0, 4).join(" · ")
                : String(task.description || ""),
              status: "pending",
            })),
          };
        });
      }
    } catch {}
  }

  const tasks = files.find(f => f.path === "TASKS.md")?.content || "";
  const lines = tasks.split(/\r?\n/);
  const phases = [];
  let current = null;
  for (const raw of lines) {
    const heading = raw.match(/^#{1,3}\s+(.+)/);
    if (heading) {
      current = {
        id: `phase-${slugId(heading[1], String(phases.length + 1))}`,
        title: heading[1].trim(),
        description: "Planned implementation phase",
        estimatedTime: "planned",
        substeps: [],
      };
      phases.push(current);
      continue;
    }
    const checkbox = raw.match(/^\s*[-*]\s+\[[ xX]\]\s+(.+)/);
    if (checkbox) {
      if (!current) {
        current = {
          id: "phase-implementation",
          title: "Implementation",
          description: "Generated task breakdown",
          estimatedTime: "planned",
          substeps: [],
        };
        phases.push(current);
      }
      current.substeps.push({
        id: `task-${slugId(checkbox[1], String(current.substeps.length + 1))}`,
        title: checkbox[1].trim(),
        status: raw.includes("[x]") || raw.includes("[X]") ? "completed" : "pending",
      });
    }
  }
  return phases.filter(p => p.substeps.length > 0).slice(0, 8);
}

async function loadProjectFiles(config, projectId) {
  const stamp = Date.now();
  const out = [];
  for (const path of GENERATED_FILES) {
    try {
      const res = await fetch(`${projectFileUrl(config, projectId, path)}?t=${stamp}`, { cache: "no-store" });
      if (res.ok) {
        out.push({ path, content: await res.text(), lang: path.split(".").pop() || "txt" });
      }
    } catch {}
  }
  return out;
}

async function loadProjectIndex(config) {
  const data = await getOniJson(config, ag3ntApiPath("projects", {
    workspace: normalizeWorkspacePath(config.workspaceRoot),
    t: String(Date.now()),
  }));
  return Array.isArray(data.projects) ? data.projects : [];
}

async function loadAgentResult(config, runId) {
  try {
    const data = await getOniJson(config, ag3ntApiPath("result", {
      workspace: normalizeWorkspacePath(config.workspaceRoot),
      run_id: runId,
      t: String(Date.now()),
    }));
    return data.result && data.result.runId === runId ? data.result : null;
  } catch {
    return null;
  }
}

async function getOniJson(config, path, signal) {
  const res = await fetch(`${normalizeBaseUrl(config.serverUrl)}${path}`, {
    headers: { "x-api-key": config.apiKey },
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Oni HTTP ${res.status}: ${text || res.statusText}`);
  }
  return res.json();
}

async function postOniJson(config, path, body, signal) {
  const res = await fetch(`${normalizeBaseUrl(config.serverUrl)}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": config.apiKey,
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Oni HTTP ${res.status}: ${text || res.statusText}`);
  }
  return res.json();
}

async function streamOniEvents(config, sessionId, signal, onEvent) {
  const res = await fetch(`${normalizeBaseUrl(config.serverUrl)}/v1/session/${sessionId}/events`, {
    headers: { "x-api-key": config.apiKey },
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new Error(`Oni SSE ${res.status}: ${text || res.statusText}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let idx = buffer.indexOf("\n\n");
    while (idx >= 0) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const data = frame
        .split(/\r?\n/)
        .filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart())
        .join("\n");
      if (data) {
        const keepGoing = onEvent(JSON.parse(data));
        if (keepGoing === false) {
          await reader.cancel().catch(() => {});
          return;
        }
      }
      idx = buffer.indexOf("\n\n");
    }
  }
}

function App() {
  const [hasStarted, setHasStarted] = React.useState(false);
  const [chatInput, setChatInput] = React.useState("");
  const [messages, setMessages] = React.useState([]);
  const [isStreaming, setIsStreaming] = React.useState(false);
  const [activeTab, setActiveTab] = React.useState("preview");
  const [isPlanning, setIsPlanning] = React.useState(false);
  const [planningSteps, setPlanningSteps] = React.useState(buildPlanning());
  const [showCompactPlanning, setShowCompactPlanning] = React.useState(false);
  const [previewPhase, setPreviewPhase] = React.useState("idle");
  const [previewProgress, setPreviewProgress] = React.useState(0);
  const [projectName, setProjectName] = React.useState("");
  const [projectId, setProjectId] = React.useState("");
  const [previewUrl, setPreviewUrl] = React.useState("");
  const [projectFiles, setProjectFiles] = React.useState([]);
  const [runEvents, setRunEvents] = React.useState([]);
  const [runMode, setRunMode] = React.useState("idle");
  const [tweaks, setTweaks] = React.useState(TWEAK_DEFAULS);
  const [tweaksOpen, setTweaksOpen] = React.useState(false);
  const [backendConfig, setBackendConfig] = React.useState(loadBackendConfig);
  const [connectionPaste, setConnectionPaste] = React.useState("");
  const [connectionStatus, setConnectionStatus] = React.useState("idle");
  const [sessionId, setSessionId] = React.useState(backendConfig.sessionId || "");
  const streamAbortRef = React.useRef(null);
  const fileSnapshotRef = React.useRef(new Map());
  const phaseWorkerProjectRef = React.useRef("");

  React.useEffect(() => {
    try {
      if (backendConfig.rememberConnection) {
        window.localStorage.setItem(
          BACKEND_STORAGE_KEY,
          JSON.stringify({ ...backendConfig, sessionId }),
        );
      } else {
        window.localStorage.removeItem(BACKEND_STORAGE_KEY);
      }
    } catch {}
  }, [backendConfig, sessionId]);

  // sidebar resize
  const [sidebarWidth, setSidebarWidth] = React.useState(420);
  React.useEffect(() => {
    if (typeof window !== "undefined") {
      setSidebarWidth(Math.max(360, Math.min(520, Math.floor((window.innerWidth - 48) / 3))));
    }
  }, []);
  const resizingRef = React.useRef(false);
  const onResizeStart = React.useCallback((e) => { resizingRef.current = true; e.preventDefault(); }, []);
  React.useEffect(() => {
    const move = (e) => {
      if (!resizingRef.current) return;
      const w = e.clientX - 16;
      setSidebarWidth(Math.max(320, Math.min(720, w)));
    };
    const up = () => { resizingRef.current = false; };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
  }, []);

  // Tweaks: register edit-mode handler
  React.useEffect(() => {
    const onMsg = (e) => {
      const d = e.data || {};
      if (d.type === "__activate_edit_mode") setTweaksOpen(true);
      if (d.type === "__deactivate_edit_mode") setTweaksOpen(false);
    };
    window.addEventListener("message", onMsg);
    try { window.parent.postMessage({ type: "__edit_mode_available" }, "*"); } catch {}
    return () => window.removeEventListener("message", onMsg);
  }, []);

  const setTweak = (k, v) => {
    setTweaks(prev => {
      const next = { ...prev, [k]: v };
      try { window.parent.postMessage({ type: "__edit_mode_set_keys", edits: { [k]: v } }, "*"); } catch {}
      return next;
    });
  };

  const updateBackendConfig = (patch) => {
    setBackendConfig(prev => ({ ...prev, ...patch }));
  };

  const importConnectionPaste = (value) => {
    setConnectionPaste(value);
    const patch = parseConnectionPaste(value);
    if (Object.keys(patch).length > 0) updateBackendConfig(patch);
  };

  const [connectStatus, setConnectStatus] = React.useState({ kind: "idle", message: "" });

  const startConnectFlow = React.useCallback(() => {
    const candidateUrl = (backendConfig.serverUrl || "").trim().replace(/\/+$/, "");
    if (!candidateUrl) {
      setConnectStatus({ kind: "error", message: "Set the Oni server URL first (default http://127.0.0.1:8787)." });
      return;
    }
    let candidateOrigin;
    try {
      candidateOrigin = new URL(candidateUrl).origin;
    } catch {
      setConnectStatus({ kind: "error", message: "Server URL is not a valid URL." });
      return;
    }
    setConnectStatus({ kind: "pending", message: "Authorize this AG3NT instance in the popup window." });

    const handshakeUrl = `${candidateUrl}/v1/connect?origin=${encodeURIComponent(window.location.origin)}`;
    const popup = window.open(handshakeUrl, "oni-connect", "width=520,height=620");
    if (!popup) {
      setConnectStatus({ kind: "error", message: "Popup was blocked. Allow popups for this page or paste the connection details manually." });
      return;
    }

    let resolved = false;
    const onMessage = (event) => {
      if (event.origin !== candidateOrigin) return;
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "oni-connect-result") {
        if (typeof data.url === "string" && typeof data.apiKey === "string" && data.apiKey.length >= 8) {
          updateBackendConfig({ serverUrl: data.url, apiKey: data.apiKey });
          setConnectStatus({ kind: "ok", message: "Connected. Connection details have been filled in below." });
          resolved = true;
        } else {
          setConnectStatus({ kind: "error", message: "Handshake response was malformed." });
        }
        cleanup();
      } else if (data.type === "oni-connect-cancelled") {
        setConnectStatus({ kind: "idle", message: "" });
        cleanup();
      }
    };
    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      window.clearInterval(pollHandle);
    };
    const pollHandle = window.setInterval(() => {
      if (popup.closed) {
        if (!resolved) {
          setConnectStatus(prev => prev.kind === "pending"
            ? { kind: "idle", message: "Connect window closed before authorizing." }
            : prev);
        }
        cleanup();
      }
    }, 400);
    window.addEventListener("message", onMessage);
  }, [backendConfig.serverUrl]);

  const advancePlanning = (id, patch) => {
    setPlanningSteps(prev => prev.map(s => s.id === id ? { ...s, ...patch } : s));
  };

  const markImplementationSteps = (patch) => {
    setPlanningSteps(prev => prev.map(s => (
      ["intake", "spec", "breakdown", "verification"].includes(s.id)
        ? s
        : {
            ...s,
            ...patch,
            substeps: s.substeps?.map(ss => ({ ...ss, status: patch.status || ss.status })),
          }
    )));
  };

  const advanceAgentRun = (id, patch) => {
    setPlanningSteps(prev => prev.map(s => (
      s.id === id ? { ...s, ...patch } : s
    )));
  };

  const applyGeneratedPlan = (files) => {
    const phases = parseGeneratedPhases(files);
    if (phases.length === 0) return;
    setPlanningSteps(prev => {
      const prevById = new Map(prev.map(step => [step.id, step]));
      return buildPlanning(phases).map(step => {
        const prevStep = prevById.get(step.id);
        const prevSubsteps = new Map((prevStep?.substeps || []).map(ss => [ss.id, ss]));
        return {
          ...step,
          status: prevStep?.status || step.status,
          progress: prevStep?.progress ?? step.progress,
          substeps: step.substeps?.map(ss => ({
            ...ss,
            status: prevSubsteps.get(ss.id)?.status || ss.status,
          })),
        };
      });
    });
  };

  const startPlanning = (dynamicPhases = [], mode = "planning") => {
    setPlanningSteps(
      mode === "agent" ? buildAgentRun()
      : mode === "phase_workers" ? buildPhaseWorkerRun()
      : buildPlanning(dynamicPhases),
    );
    setIsPlanning(true);
    setShowCompactPlanning(true);
    if (mode === "agent") advanceAgentRun("intake", { status: "running", progress: undefined });
    else if (mode === "phase_workers") advancePlanning("planner", { status: "running", progress: undefined });
    else advancePlanning("intake", { status: "running", progress: undefined });
  };

  const completePlanning = () => {
    setPlanningSteps(prev => prev.map(s => ({ ...s, status: "completed", progress: 100 })));
    setIsPlanning(false);
    setTimeout(() => setShowCompactPlanning(false), 1200);
  };

  const failActivePlanning = () => {
    setPlanningSteps(prev => prev.map(s => (
      s.status === "running" ? { ...s, status: "error" } : s
    )));
    setIsPlanning(false);
  };

  const appendAssistantText = (id, text) => {
    setMessages(prev => prev.map(m => (
      m.id === id ? { ...m, content: (m.content || "") + text } : m
    )));
  };

  const appendRunEvent = (event) => {
    const text = event.text || event.error || event.name || event.type;
    const safeText = redactText(text, [backendConfig.apiKey]);
    setRunEvents(prev => [
      ...prev.slice(-199),
      {
        id: `${Date.now()}-${prev.length}`,
        type: event.type || "event",
        text: safeText,
        at: new Date(),
      },
    ]);
  };

  const refreshProjectFiles = async (config, id, options = {}) => {
    if (!id) return;
    const files = await loadProjectFiles(config, id);
    const nextSnapshot = new Map(files.map(f => [f.path, f.content.length]));
    const changedFiles = files.filter(f => fileSnapshotRef.current.get(f.path) !== f.content.length);
    if (changedFiles.length > 0) {
      setRunEvents(prev => [
        ...prev.slice(Math.max(0, prev.length - 200 + changedFiles.length)),
        ...changedFiles.map((f, i) => ({
          id: `file-${Date.now()}-${i}`,
          type: "file_update",
          text: `${f.path} · ${f.content.length.toLocaleString()} chars`,
          at: new Date(),
        })),
      ]);
    }
    fileSnapshotRef.current = nextSnapshot;
    setProjectFiles(files);
    if (options.applyPlan !== false && phaseWorkerProjectRef.current !== id) applyGeneratedPlan(files);
    const hasIndex = files.some(f => f.path === "index.html");
    const hasSpec = files.some(f => f.path === "SPEC.md");
    const hasTasks = files.some(f => f.path === "TASKS.md" || f.path === "PROJECT_PLAN.json");
    if (hasSpec) {
      advancePlanning("spec", {
        status: hasTasks ? "completed" : "running",
        progress: hasTasks ? 100 : 80,
        substeps: PLANNING_BASE.find(s => s.id === "spec")?.substeps?.map(ss => ({ ...ss, status: "completed" })),
      });
    }
    if (hasTasks) {
      advancePlanning("breakdown", { status: "completed", progress: 100 });
    }
    if (hasIndex) {
      setPreviewUrl(`${projectFileUrl(config, id, "index.html")}?t=${Date.now()}`);
    }
    if (options.final) {
      setPreviewPhase(hasIndex ? "ready" : "empty");
      setPreviewProgress(hasIndex ? 100 : 0);
      if (hasIndex) setActiveTab("preview");
    } else if (files.length > 0) {
      setPreviewProgress(p => Math.max(p, Math.min(92, 45 + files.length * 8)));
    }
    return files;
  };

  React.useEffect(() => {
    if (!isStreaming || !projectId) return;
    let cancelled = false;
    const poll = async () => {
      if (cancelled) return;
      await refreshProjectFiles(backendConfig, projectId, {
        final: false,
        applyPlan: phaseWorkerProjectRef.current !== projectId && runMode !== "phase_workers" && !isPhaseWorker(runMode),
      }).catch(() => {});
    };
    void poll();
    const id = window.setInterval(() => void poll(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [isStreaming, projectId, runMode, backendConfig.serverUrl, backendConfig.staticBaseUrl, backendConfig.workspaceRoot]);

  const updateAssistantTasks = (id, tasks) => {
    setMessages(prev => prev.map(m => m.id === id ? { ...m, tasks } : m));
  };

  const startNewThread = () => {
    streamAbortRef.current?.abort();
    phaseWorkerProjectRef.current = "";
    setMessages([]);
    setSessionId("");
    setProjectId("");
    setPreviewUrl("");
    setProjectFiles([]);
    setRunEvents([]);
    setPlanningSteps(buildPlanning());
    setPreviewPhase("idle");
    setPreviewProgress(0);
    setConnectionStatus("idle");
    setRunMode("idle");
    setHasStarted(false);
  };

  const extractName = (text, fallback) => {
    const words = (text || fallback).replace(/[^\w\s-]/g, " ").trim().split(/\s+/).slice(0, 4);
    return words.join(" ") || "Oni Session";
  };

  const handleBackendEvent = (event, aiMsgId, runProjectId, runConfig, phase) => {
    const workerPhase = isPhaseWorker(phase);
    const workerTitle = phaseLabel(phase);
    appendRunEvent(event);
    if (event.type === "turn_start") {
      setPreviewProgress(p => Math.max(p, 20));
      if (workerPhase) {
        advancePlanning(phase, { status: "running", progress: 20 });
        advancePlanning("merge", { status: "pending", progress: undefined });
      } else {
        advancePlanning("intake", { status: "completed", progress: 100 });
        if (phase === "agent") {
          advanceAgentRun("inspect", { status: "running", progress: 25 });
          advanceAgentRun("route", { status: "pending", progress: undefined });
          advanceAgentRun("execute", { status: "pending", progress: undefined });
        } else if (phase === "planning") {
          advancePlanning("spec", { status: "running", progress: 35 });
          advancePlanning("breakdown", { status: "pending", progress: undefined });
        } else {
          advancePlanning("spec", { status: "completed", progress: 100 });
          advancePlanning("breakdown", { status: "completed", progress: 100 });
          markImplementationSteps({ status: "running", progress: 30 });
        }
      }
      updateAssistantTasks(aiMsgId, [
        { id: "connect", title: "Connected to Oni", status: "completed" },
        {
          id: "turn",
          title: workerPhase
            ? `${workerTitle} running`
            : phase === "agent"
              ? "Routing local request"
              : phase === "planning"
                ? "Writing project spec"
                : phase === "updating"
                  ? "Applying change request"
                  : "Building from spec",
          status: "running",
          progress: 30,
        },
        { id: "stream", title: "Streaming response", status: "pending" },
      ]);
      return true;
    }
    if (event.type === "message_start") {
      setPreviewProgress(p => Math.max(p, 30));
      if (workerPhase) {
        advancePlanning(phase, { status: "running", progress: 40 });
      } else if (phase === "agent") {
        advanceAgentRun("inspect", { status: "completed", progress: 100 });
        advanceAgentRun("route", { status: "running", progress: 45 });
      } else if (phase === "planning") advancePlanning("spec", { status: "running", progress: 55 });
      else markImplementationSteps({ status: "running", progress: 50 });
      return true;
    }
    if (event.type === "thinking_delta") {
      setPreviewProgress(p => Math.max(p, 45));
      if (workerPhase) {
        advancePlanning(phase, { status: "running", progress: 55 });
      } else if (phase === "agent") {
        advanceAgentRun("route", { status: "running", progress: 65 });
        advanceAgentRun("execute", { status: "running", progress: 35 });
      } else if (phase === "planning") advancePlanning("spec", { status: "running", progress: 70 });
      else markImplementationSteps({ status: "running", progress: 70 });
      return true;
    }
    if (event.type === "tool_start") {
      setPreviewProgress(p => Math.max(p, 65));
      if (workerPhase) {
        advancePlanning(phase, { status: "running", progress: 65 });
      } else if (phase === "agent") {
        advanceAgentRun("route", { status: "completed", progress: 100 });
        advanceAgentRun("execute", { status: "running", progress: 60 });
      } else if (phase === "planning") advancePlanning("breakdown", { status: "running", progress: 50 });
      else markImplementationSteps({ status: "running", progress: 65 });
      updateAssistantTasks(aiMsgId, [
        { id: "connect", title: "Connected to Oni", status: "completed" },
        {
          id: "turn",
          title: workerPhase
            ? `${workerTitle} running`
            : phase === "agent"
              ? "Executing local request"
              : phase === "planning"
                ? "Planning project"
                : phase === "updating"
                  ? "Updating project"
                  : "Implementing project",
          status: "running",
          progress: 65,
        },
        { id: `tool-${event.id}`, title: `Tool: ${event.name}`, status: "running", progress: 50 },
      ]);
      return true;
    }
    if (event.type === "tool_update") {
      setPreviewProgress(p => Math.max(p, 72));
      if (workerPhase) {
        advancePlanning(phase, { status: "running", progress: 72 });
      } else if (phase === "agent") {
        advanceAgentRun("execute", { status: "running", progress: 72 });
      } else if (phase === "planning") {
        advancePlanning("breakdown", { status: "running", progress: 72 });
      } else {
        markImplementationSteps({ status: "running", progress: 72 });
      }
      updateAssistantTasks(aiMsgId, [
        { id: "connect", title: "Connected to Oni", status: "completed" },
        {
          id: "turn",
          title: workerPhase
            ? `${workerTitle} running`
            : phase === "agent"
              ? "Executing local request"
              : phase === "planning"
                ? "Planning project"
                : phase === "updating"
                  ? "Updating project"
                  : "Implementing project",
          status: "running",
          progress: 72,
        },
        { id: `tool-${event.id}`, title: `Tool: ${event.name}`, status: "running", progress: 72 },
      ]);
      return true;
    }
    if (event.type === "tool_end") {
      setPreviewProgress(p => Math.max(p, 78));
      if (workerPhase) {
        advancePlanning(phase, { status: "running", progress: 82 });
      } else if (phase === "agent") {
        advanceAgentRun("execute", { status: "running", progress: 78 });
      } else if (phase === "planning") {
        advancePlanning("breakdown", { status: "running", progress: 78 });
      } else {
        markImplementationSteps({ status: "running", progress: 78 });
      }
      updateAssistantTasks(aiMsgId, [
        { id: "connect", title: "Connected to Oni", status: "completed" },
        {
          id: "turn",
          title: workerPhase
            ? `${workerTitle} running`
            : phase === "agent"
              ? "Executing local request"
              : phase === "planning"
                ? "Planning project"
                : phase === "updating"
                  ? "Updating project"
                  : "Implementing project",
          status: "running",
          progress: 78,
        },
        { id: `tool-${event.id}`, title: `Tool: ${event.name}`, status: event.is_error ? "error" : "completed" },
      ]);
      return true;
    }
    if (event.type === "text_delta" && typeof event.text === "string") {
      if (workerPhase) {
        advancePlanning(phase, { status: "running", progress: 88 });
      } else if (phase === "agent") {
        advanceAgentRun("execute", { status: "running", progress: 85 });
      } else if (phase === "planning") {
        advancePlanning("spec", { status: "completed", progress: 100 });
        advancePlanning("breakdown", { status: "running", progress: 80 });
      } else {
        markImplementationSteps({ status: "running", progress: 85 });
      }
      appendAssistantText(aiMsgId, event.text);
      setPreviewProgress(p => Math.max(p, 80));
      updateAssistantTasks(aiMsgId, [
        { id: "connect", title: "Connected to Oni", status: "completed" },
        {
          id: "turn",
          title: workerPhase
            ? `${workerTitle} response received`
            : phase === "agent"
              ? "Agent response received"
              : phase === "planning"
                ? "Spec phase response received"
                : phase === "updating"
                  ? "Update response received"
                  : "Build phase response received",
          status: "completed",
        },
        { id: "stream", title: "Streaming response", status: "running", progress: 80 },
      ]);
      return true;
    }
    if (event.type === "prompt_error") {
      if (workerPhase) advancePlanning(phase, { status: "error" });
      appendAssistantText(aiMsgId, `\n\nOni error: ${event.error || "prompt failed"}`);
      setConnectionStatus("error");
      setPreviewPhase("error");
      failActivePlanning();
      return false;
    }
    if (event.type === "turn_end") {
      if (workerPhase) {
        advancePlanning(phase, { status: "completed", progress: 100 });
        const nextWorker = PHASE_WORKER_IDS[PHASE_WORKER_IDS.indexOf(phase) + 1];
        if (nextWorker) advancePlanning(nextWorker, { status: "running", progress: undefined });
        else advancePlanning("merge", { status: "running", progress: 80 });
      } else if (phase === "agent") {
        advanceAgentRun("inspect", { status: "completed", progress: 100 });
        advanceAgentRun("route", { status: "completed", progress: 100 });
        advanceAgentRun("execute", { status: "completed", progress: 100 });
        advanceAgentRun("verification", { status: "running", progress: 80 });
      } else if (phase === "planning") {
        advancePlanning("spec", { status: "completed", progress: 100 });
        advancePlanning("breakdown", { status: "completed", progress: 100 });
      } else {
        markImplementationSteps({ status: "completed", progress: 100 });
        advancePlanning("verification", { status: "completed", progress: 100 });
      }
      updateAssistantTasks(aiMsgId, [
        { id: "connect", title: "Connected to Oni", status: "completed" },
        {
          id: "turn",
          title: workerPhase
            ? `${workerTitle} complete`
            : phase === "agent"
              ? "Agent run complete"
              : phase === "planning"
                ? "Planning phase complete"
                : phase === "updating"
                  ? "Update complete"
                  : "Build phase complete",
          status: "completed",
        },
        {
          id: "stream",
          title: workerPhase
            ? "Worker output ready"
            : phase === "agent"
              ? "Result ready"
              : phase === "planning"
                ? "Spec files ready"
                : phase === "updating"
                  ? "Changes applied"
                  : "Generated app ready",
          status: "completed",
        },
      ]);
      setConnectionStatus("connected");
      setPreviewPhase(workerPhase ? "streaming" : "loading");
      if (runProjectId) {
        void refreshProjectFiles(runConfig, runProjectId, {
          final: phase === "building" || phase === "updating" || phase === "tester",
          applyPlan: !workerPhase,
        });
      }
      if (phase === "building" || phase === "updating") completePlanning();
      return false;
    }
    return true;
  };

  const runOniPhase = async ({ phase, promptText, phaseSessionId, aiMsgId, runProjectId, runConfig, controller, cwdPath }) => {
    setRunMode(phase);
    appendRunEvent({
      type: "phase_start",
      text: isPhaseWorker(phase)
        ? `${phaseLabel(phase)}: running as a separate Oni task session`
        : phase === "agent"
          ? "Agent: deciding whether to open, inspect, update, plan, build, or answer"
          : phase === "planning"
            ? "Planning: writing SPEC.md, TASKS.md, and PROJECT_PLAN.json"
            : phase === "updating"
              ? "Update: applying requested changes to the existing project"
              : "Build: implementing from generated spec",
    });
    const body = {
      text: promptText,
      cwd: cwdPath || joinWorkspacePath(runConfig.workspaceRoot, runProjectId),
      session_id: phaseSessionId,
    };
    const created = await postOniJson(runConfig, "/v1/task", body, controller.signal);
    setSessionId(created.session_id);
    setConnectionStatus("streaming");
    updateAssistantTasks(aiMsgId, [
      { id: "connect", title: "Connected to Oni", status: "completed" },
      { id: "turn", title: "Waiting for event stream", status: "running" },
      { id: "stream", title: "Subscribed to run events", status: "running" },
    ]);
    await streamOniEvents(runConfig, created.session_id, controller.signal, (event) =>
      handleBackendEvent(event, aiMsgId, runProjectId, runConfig, phase)
    );
  };

  const enforcePhaseWorkerPolicy = (workerId, beforeFiles, afterFiles) => {
    const ownership = validateWorkerOwnership(workerId, beforeFiles, afterFiles);
    if (!ownership.ok) {
      const text = `${phaseLabel(workerId)} changed files outside its ownership: ${ownership.unauthorized.join(", ")}`;
      appendRunEvent({ type: "merge_policy_blocked", text });
      advancePlanning("merge", { status: "error" });
      throw makePolicyError(text);
    }
    appendRunEvent({
      type: "merge_policy_check",
      text: `${phaseLabel(workerId)} ownership ok: ${ownership.changed.length ? ownership.changed.join(", ") : "no generated-file changes"}`,
    });

    if (workerId === "reviewer") {
      const review = parseReviewStatus(afterFiles);
      if (review.status === "missing" || review.status === "missing_file") {
        const text = "Reviewer blocked finalization: REVIEW.md is missing AG3NT_REVIEW_STATUS";
        appendRunEvent({ type: "merge_policy_blocked", text });
        advancePlanning("merge", { status: "error" });
        throw makePolicyError(text);
      }
      if (review.status === "reject") {
        const text = "Reviewer blocked finalization: REVIEW.md marked AG3NT_REVIEW_STATUS: reject";
        appendRunEvent({ type: "merge_policy_blocked", text });
        advancePlanning("merge", { status: "error" });
        throw makePolicyError(text);
      }
      appendRunEvent({
        type: review.status === "unresolved" ? "merge_policy_unresolved" : "merge_policy_review",
        text: `Reviewer status: ${review.status}`,
      });
      return { reviewStatus: review.status };
    }

    if (workerId === "tester") {
      const test = parseTestStatus(afterFiles);
      if (test.status === "missing" || test.status === "missing_file") {
        const text = "Tester blocked finalization: TEST_REPORT.md is missing AG3NT_TEST_STATUS";
        appendRunEvent({ type: "merge_policy_blocked", text });
        advancePlanning("merge", { status: "error" });
        throw makePolicyError(text);
      }
      if (test.status === "fail") {
        const text = "Tester blocked finalization: TEST_REPORT.md marked AG3NT_TEST_STATUS: fail";
        appendRunEvent({ type: "merge_policy_blocked", text });
        advancePlanning("merge", { status: "error" });
        throw makePolicyError(text);
      }
      appendRunEvent({
        type: test.status === "pass" ? "merge_policy_test" : "merge_policy_unresolved",
        text: `Tester status: ${test.status}`,
      });
      return { testStatus: test.status };
    }

    return {};
  };

  const runAdvancedPhaseWorkers = async ({ prompt, projectId: runProjectId, aiMsgId, runConfig, controller }) => {
    const workspaceRoot = normalizeWorkspacePath(runConfig.workspaceRoot);
    const projectCwd = joinWorkspacePath(workspaceRoot, runProjectId);
    let currentFiles = await loadProjectFiles(runConfig, runProjectId).catch(() => []);
    let reviewStatus = "not_run";
    let testStatus = "not_run";
    startPlanning([], "phase_workers");
    setRunMode("phase_workers");
    setPreviewPhase("streaming");
    setPreviewProgress(p => Math.max(p, 15));
    appendRunEvent({
      type: "phase_workers_start",
      text: "Launching planner, implementer, reviewer, and tester as separate Oni sessions",
    });
    appendAssistantText(aiMsgId, "\n\n---\nStarting spec-driven phase workers: planner, implementer, reviewer, tester.\n");

    for (const workerId of PHASE_WORKER_IDS) {
      const beforeFiles = currentFiles;
      appendAssistantText(aiMsgId, `\n\n${phaseLabel(workerId)} starting.\n`);
      await runOniPhase({
        phase: workerId,
        promptText: buildPhaseWorkerPrompt(workerId, prompt),
        phaseSessionId: makeRunSessionId(runProjectId, workerId),
        aiMsgId,
        runProjectId,
        runConfig,
        controller,
        cwdPath: projectCwd,
      });
      const afterFiles = await refreshProjectFiles(runConfig, runProjectId, { final: false, applyPlan: false }).catch(() => beforeFiles);
      const policy = enforcePhaseWorkerPolicy(workerId, beforeFiles, afterFiles || []);
      if (policy.reviewStatus) reviewStatus = policy.reviewStatus;
      if (policy.testStatus) testStatus = policy.testStatus;
      currentFiles = afterFiles || [];
    }

    appendRunEvent({
      type: "phase_workers_merge",
      text: "Merging phase worker outputs into the project preview",
    });
    advancePlanning("merge", { status: "running", progress: 85 });
    await refreshProjectFiles(runConfig, runProjectId, { final: true, applyPlan: false });
    advancePlanning("merge", { status: "completed", progress: 100 });
    appendRunEvent({
      type: "merge_policy_result",
      text: `Finalized with review=${reviewStatus}, tests=${testStatus}`,
    });
    appendAssistantText(aiMsgId, `\n\nMerge policy complete: review=${reviewStatus}, tests=${testStatus}.`);
    completePlanning();
  };

  const handleSend = async () => {
    const prompt = chatInput.trim();
    if (!prompt || isStreaming) return;
    if (!backendConfig.apiKey.trim()) {
      setTweaksOpen(true);
      return;
    }
    const existingFiles = projectFiles;
    const activeProjectId = projectId;
    phaseWorkerProjectRef.current = "";

    const userMsg = { id: Date.now() + "", type: "user", content: prompt, timestamp: new Date() };
    const aiMsg = {
      id: Date.now() + "x",
      type: "ai",
      content: "",
      timestamp: new Date(),
      tasks: [
        { id: "connect", title: "Connecting to local Oni", status: "running" },
        { id: "turn", title: "Starting agent turn", status: "pending" },
        { id: "stream", title: "Waiting for stream", status: "pending" },
      ],
    };
    setMessages(prev => [...prev, userMsg, aiMsg]);
    setChatInput("");
    setHasStarted(true);
    setIsStreaming(true);
    setConnectionStatus("connecting");
    setActiveTab("planning");
    setPreviewPhase("streaming");
    setPreviewProgress(0);
    setProjectName(prev => prev || extractName(prompt, "Oni Session"));
    const runConfig = { ...backendConfig };
    const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const beforeProjects = await loadProjectIndex(runConfig).catch(() => []);
    const beforeProjectSet = new Set(beforeProjects.map(p => p.id));
    const activeHasProject = Boolean(activeProjectId && hasExistingProject(existingFiles));
    const agentRoot = normalizeWorkspacePath(runConfig.agentRoot);
    const workspaceRoot = normalizeWorkspacePath(runConfig.workspaceRoot);
    setRunEvents([]);
    if (!activeHasProject) {
      setPreviewUrl("");
      setProjectFiles([]);
      fileSnapshotRef.current = new Map();
    } else {
      fileSnapshotRef.current = new Map(existingFiles.map(f => [f.path, f.content.length]));
    }
    setRunMode("agent");
    startPlanning([], "agent");

    const controller = new AbortController();
    streamAbortRef.current = controller;
    try {
      appendAssistantText(aiMsg.id, "Starting a general local agent run. Oni will decide whether to open, inspect, update, plan, build, or answer.\n\n");
      await runOniPhase({
        phase: "agent",
        promptText: buildAgentPrompt(prompt, {
          runId,
          agentRoot,
          workspaceRoot,
          activeProjectId,
          activeProjectName: projectName,
          activeFiles: existingFiles,
          knownProjects: beforeProjects,
        }),
        phaseSessionId: makeRunSessionId(activeProjectId || "workspace", "agent"),
        aiMsgId: aiMsg.id,
        runProjectId: activeProjectId,
        runConfig,
        controller,
        cwdPath: agentRoot,
      });

      const result = await loadAgentResult(runConfig, runId);
      const afterProjects = await loadProjectIndex(runConfig).catch(() => []);
      const newProjects = afterProjects.filter(p => !beforeProjectSet.has(p.id));
      const route = result?.route || "";
      const advancedRoute = route === "plan_then_build";
      const selectedProjectId = normalizeProjectResultId(result?.projectId)
        || newProjects[0]?.id
        || (advancedRoute ? makeProjectId(prompt) : activeProjectId || "");
      if (result?.summary) {
        if (route) appendRunEvent({ type: "route_selected", text: route });
        appendAssistantText(aiMsg.id, `\n\n---\n${result.summary}\n`);
      }
      if (advancedRoute && selectedProjectId) {
        const selectedProject = afterProjects.find(p => p.id === selectedProjectId);
        phaseWorkerProjectRef.current = selectedProjectId;
        setRunMode("phase_workers");
        setProjectId(selectedProjectId);
        setProjectName(result?.projectName || selectedProject?.name || extractName(prompt, "Generated App"));
        setActiveTab("planning");
        await runAdvancedPhaseWorkers({
          prompt,
          projectId: selectedProjectId,
          aiMsgId: aiMsg.id,
          runConfig,
          controller,
        });
      } else if (selectedProjectId) {
        const selectedProject = afterProjects.find(p => p.id === selectedProjectId);
        setProjectId(selectedProjectId);
        setProjectName(result?.projectName || selectedProject?.name || selectedProjectId);
        setActiveTab("preview");
        await refreshProjectFiles(runConfig, selectedProjectId, { final: true });
      } else {
        advanceAgentRun("verification", { status: "completed", progress: 100 });
        setPreviewPhase("empty");
        setPreviewProgress(0);
      }
      if (!advancedRoute) completePlanning();
    } catch (e) {
      if (!controller.signal.aborted) {
        const prefix = e?.name === "Ag3ntPolicyError" ? "AG3NT run blocked" : "Oni connection failed";
        appendAssistantText(aiMsg.id, `${prefix}: ${e.message || String(e)}`);
        updateAssistantTasks(aiMsg.id, [
          { id: "connect", title: e?.name === "Ag3ntPolicyError" ? "Run blocked" : "Connection failed", status: "completed" },
        ]);
        setConnectionStatus("error");
        setPreviewPhase("error");
        failActivePlanning();
      }
    } finally {
      streamAbortRef.current = null;
      setRunMode("idle");
      setIsStreaming(false);
    }
  };

  const abortRun = async () => {
    streamAbortRef.current?.abort();
    if (sessionId) {
      await postOniJson(backendConfig, `/v1/session/${sessionId}/abort`, {}, undefined).catch(() => {});
    }
    setIsStreaming(false);
    setConnectionStatus("aborted");
    failActivePlanning();
  };

  return (
    <>
      {!hasStarted ? (
        <Landing
          value={chatInput}
          onChange={setChatInput}
          onSubmit={handleSend}
          logoVariant={tweaks.logoVariant}
          connectionStatus={connectionStatus}
        />
      ) : (
        <Workspace
          projectName={projectName}
          messages={messages}
          isStreaming={isStreaming}
          chatInput={chatInput}
          setChatInput={setChatInput}
          onSend={handleSend}
          showCompactPlanning={showCompactPlanning}
          planningSteps={planningSteps}
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          isPlanning={isPlanning}
          previewPhase={previewPhase}
          previewProgress={previewProgress}
          previewUrl={previewUrl}
          projectId={projectId}
          projectFiles={projectFiles}
          runEvents={runEvents}
          onRefreshPreview={() => refreshProjectFiles(backendConfig, projectId, {
            applyPlan: phaseWorkerProjectRef.current !== projectId,
          })}
          sidebarWidth={sidebarWidth}
          onResizeStart={onResizeStart}
          onSettings={() => setTweaksOpen(true)}
          connectionStatus={connectionStatus}
          sessionId={sessionId}
          onAbort={abortRun}
          onNewThread={startNewThread}
          runMode={runMode}
          trustedPreview={Boolean(backendConfig.trustedPreview)}
        />
      )}

      {tweaksOpen && (
        <div className="fixed bottom-4 right-4 w-80 max-h-[90vh] overflow-y-auto nice-scroll bg-ink-800 border border-ink-500 rounded-xl shadow-panel p-4 z-50 text-zinc-200">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <I.Settings size={14} className="text-accent" />
              <div className="text-[13px] font-semibold">Settings</div>
            </div>
            <button onClick={() => { setTweaksOpen(false); try { window.parent.postMessage({type: "__edit_mode_dismissed"}, "*"); } catch {} }} className="text-zinc-500 hover:text-white"><I.X size={14} /></button>
          </div>

          <div className="space-y-3">
            <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-2.5">
              <div className="text-[12px] text-emerald-200 font-semibold mb-1">Connect to local oni serve</div>
              <div className="text-[11px] text-emerald-200/80 mb-2 leading-snug">
                One click — opens an authorization page from your local <code className="text-[10px]">oni serve</code> and fills in the URL + key automatically.
              </div>
              <button
                type="button"
                onClick={startConnectFlow}
                data-testid="connect-local-oni"
                className="w-full text-[12px] py-2 px-3 rounded-md bg-emerald-500 hover:bg-emerald-400 text-black font-semibold"
              >
                Connect to local oni serve
              </button>
              {connectStatus.message ? (
                <div
                  data-testid="connect-status"
                  data-status-kind={connectStatus.kind}
                  className={
                    "mt-2 text-[11px] " +
                    (connectStatus.kind === "ok" ? "text-emerald-200"
                      : connectStatus.kind === "error" ? "text-red-300"
                      : "text-zinc-300")
                  }
                >
                  {connectStatus.message}
                </div>
              ) : null}
            </div>
            <label className="block">
              <div className="text-[11px] text-zinc-400 mb-1">Or paste oni serve output</div>
              <textarea
                value={connectionPaste}
                onChange={(e) => importConnectionPaste(e.target.value)}
                placeholder={"oni serve listening on http://127.0.0.1:8787\nx-api-key: oni-..."}
                rows={2}
                spellCheck="false"
                className="w-full bg-ink-700 border border-ink-500 rounded-md px-2.5 py-2 text-[12px] text-white placeholder:text-zinc-600 focus:outline-none focus:border-accent/50 resize-none"
              />
            </label>
            <label className="block">
              <div className="text-[11px] text-zinc-400 mb-1">Oni server</div>
              <input
                value={backendConfig.serverUrl}
                onChange={(e) => updateBackendConfig({ serverUrl: e.target.value })}
                className="w-full bg-ink-700 border border-ink-500 rounded-md px-2.5 py-2 text-[12px] text-white placeholder:text-zinc-600 focus:outline-none focus:border-accent/50"
              />
            </label>
            <label className="block">
              <div className="text-[11px] text-zinc-400 mb-1">Preview server</div>
              <input
                value={backendConfig.staticBaseUrl}
                onChange={(e) => updateBackendConfig({ staticBaseUrl: e.target.value })}
                className="w-full bg-ink-700 border border-ink-500 rounded-md px-2.5 py-2 text-[12px] text-white focus:outline-none focus:border-accent/50"
              />
            </label>
            <label className="block">
              <div className="text-[11px] text-zinc-400 mb-1">Agent workspace</div>
              <input
                value={backendConfig.agentRoot}
                onChange={(e) => updateBackendConfig({ agentRoot: e.target.value })}
                className="w-full bg-ink-700 border border-ink-500 rounded-md px-2.5 py-2 text-[12px] text-white focus:outline-none focus:border-accent/50"
              />
            </label>
            <label className="block">
              <div className="text-[11px] text-zinc-400 mb-1">Project workspace</div>
              <input
                value={backendConfig.workspaceRoot}
                onChange={(e) => updateBackendConfig({ workspaceRoot: e.target.value })}
                className="w-full bg-ink-700 border border-ink-500 rounded-md px-2.5 py-2 text-[12px] text-white focus:outline-none focus:border-accent/50"
              />
            </label>
            <label className="block">
              <div className="text-[11px] text-zinc-400 mb-1">Local API key</div>
              <input
                type="password"
                value={backendConfig.apiKey}
                onChange={(e) => updateBackendConfig({ apiKey: e.target.value })}
                autoComplete="off"
                spellCheck="false"
                placeholder="x-api-key from oni serve"
                className="w-full bg-ink-700 border border-ink-500 rounded-md px-2.5 py-2 text-[12px] text-white focus:outline-none focus:border-accent/50"
              />
            </label>
            <label className="flex items-center gap-2 rounded-md border border-ink-500 bg-ink-700 px-2.5 py-2">
              <input
                type="checkbox"
                checked={Boolean(backendConfig.rememberConnection)}
                onChange={(e) => updateBackendConfig({ rememberConnection: e.target.checked })}
                className="h-3.5 w-3.5 accent-blue-500"
              />
              <span className="text-[12px] text-zinc-300">Remember connection on this browser</span>
            </label>
            <label className="flex items-start gap-2 rounded-md border border-ink-500 bg-ink-700 px-2.5 py-2">
              <input
                type="checkbox"
                checked={Boolean(backendConfig.trustedPreview)}
                onChange={(e) => updateBackendConfig({ trustedPreview: e.target.checked })}
                className="h-3.5 w-3.5 mt-0.5 accent-amber-500"
                data-testid="trusted-preview-toggle"
              />
              <span className="text-[12px] text-zinc-300">
                Trust generated app preview (allow same-origin)
                <span className="block text-[10px] text-amber-300/80 mt-0.5">
                  Off by default. Only enable for previews you fully trust; same-origin lets the iframe read this page.
                </span>
              </span>
            </label>
            <label className="block">
              <div className="text-[11px] text-zinc-400 mb-1">Session</div>
              <input
                value={sessionId}
                onChange={(e) => setSessionId(e.target.value)}
                placeholder="blank creates a new session"
                className="w-full bg-ink-700 border border-ink-500 rounded-md px-2.5 py-2 text-[12px] text-white placeholder:text-zinc-600 focus:outline-none focus:border-accent/50"
              />
            </label>

            <div className="pt-2 border-t border-ink-500">
              <div className="text-[12px] text-zinc-200">Logo on landing</div>
              <div className="grid grid-cols-3 gap-1.5 mt-2">
                {[["both","Both"],["wordmark","AP3X"],["orb","Orb"]].map(([k,l]) => (
                  <button
                    key={k}
                    onClick={() => setTweak("logoVariant", k)}
                    className={"text-[11px] py-1.5 rounded-md border " +
                      (tweaks.logoVariant === k
                        ? "bg-accent text-white border-accent"
                        : "bg-ink-700 text-zinc-400 border-ink-500 hover:text-white")}>
                    {l}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

ReactDOM.createRoot(document.getElementById("root")).render(<App />);

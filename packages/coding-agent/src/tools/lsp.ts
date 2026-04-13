/**
 * S15 — LSP tool wrappers: LspGotoDefinition / LspFindReferences / LspHover /
 * LspWorkspaceSymbols. Each tool handles URI and line/column normalization
 * (1-based tool API ↔ 0-based LSP wire) and delegates to the LspManager's
 * lazy-start path. All tools are `read_side: true` — no permission gating
 * beyond that flag.
 */

import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, extname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { LspSymbol, LspLocation } from "../types.js";
import { LspError } from "../lsp/client.js";
import type { LspManager } from "../lsp/manager.js";
import type { CoreToolResult } from "./read.js";

export type LspToolDeps = {
  workspaceRoot: string;
  resolveManager: () => LspManager | null;
};

function err(tool: string, e: unknown): CoreToolResult {
  const msg = (e as Error).message ?? String(e);
  return {
    tool_name: tool,
    success: false,
    output: msg,
    error: msg,
    class: "recoverable",
  };
}

function resolveFile(deps: LspToolDeps, file: string): string {
  const abs = isAbsolute(file) ? file : resolve(deps.workspaceRoot, file);
  const rel = relative(deps.workspaceRoot, abs);
  if (rel.startsWith("..")) {
    throw new LspError(
      "ELSP_NOT_STARTED",
      `ELSP_FILE_OUTSIDE_WORKSPACE: ${file} is outside ${deps.workspaceRoot}`,
    );
  }
  return abs;
}

function normalizeUri(uri: string, workspaceRoot: string): string {
  if (!uri.startsWith("file:")) return uri;
  let abs: string;
  try {
    abs = fileURLToPath(uri);
  } catch {
    return uri;
  }
  const rel = relative(workspaceRoot, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return uri; // outside workspace
  }
  return rel.split("\\").join("/");
}

function toOneBasedRange(range: {
  start: { line: number; character: number };
  end: { line: number; character: number };
}) {
  return {
    start: { line: range.start.line + 1, column: range.start.character + 1 },
    end: { line: range.end.line + 1, column: range.end.character + 1 },
  };
}

function toLspPosition(line: number, column: number) {
  return { line: Math.max(0, line - 1), character: Math.max(0, column - 1) };
}

async function ensureFileOpen(
  manager: LspManager,
  client: Awaited<ReturnType<LspManager["startFor"]>>,
  filePath: string,
): Promise<void> {
  const ext = extname(filePath).toLowerCase();
  const languageId = extToLanguageId(ext);
  // Reread file text on every tool call — simple and correct for the current
  // S15 scope (no didChange). Keeps the server aligned with disk.
  const text = await readFile(filePath, "utf8").catch((e) => {
    throw new LspError("ELSP_NOT_STARTED", `failed to read ${filePath}: ${(e as Error).message}`);
  });
  client.refreshFile(filePath);
  await client.ensureOpen(filePath, languageId, text);
  // `manager` parameter kept for future extensions (multi-server coordination).
  void manager;
}

function extToLanguageId(ext: string): string {
  switch (ext) {
    case ".ts":
      return "typescript";
    case ".tsx":
      return "typescriptreact";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".jsx":
      return "javascriptreact";
    case ".py":
      return "python";
    case ".rs":
      return "rust";
    case ".go":
      return "go";
    default:
      return ext.slice(1) || "plaintext";
  }
}

function symbolKindName(k: number): string {
  // Minimal mapping covering the common kinds. Unknown kinds fall back to the
  // numeric code so callers can still distinguish.
  const names: Record<number, string> = {
    1: "file",
    2: "module",
    3: "namespace",
    4: "package",
    5: "class",
    6: "method",
    7: "property",
    8: "field",
    9: "constructor",
    10: "enum",
    11: "interface",
    12: "function",
    13: "variable",
    14: "constant",
    15: "string",
    16: "number",
    17: "boolean",
    18: "array",
    19: "object",
    20: "key",
    21: "null",
    22: "enum_member",
    23: "struct",
    24: "event",
    25: "operator",
    26: "type_parameter",
  };
  return names[k] ?? `kind_${k}`;
}

// ---------------------------------------------------------------------------
// Parameters (JSON schemas for ToolSpec.parameters)
// ---------------------------------------------------------------------------

const POSITION_PROPS = {
  file: { type: "string", description: "File path, absolute or cwd-relative." },
  line: { type: "integer", description: "1-based line number.", minimum: 1 },
  column: { type: "integer", description: "1-based column number.", minimum: 1 },
};

export const LSP_GOTO_DEFINITION_PARAMETERS = {
  type: "object" as const,
  properties: POSITION_PROPS,
  required: ["file", "line", "column"],
  additionalProperties: false,
};

export const LSP_FIND_REFERENCES_PARAMETERS = {
  type: "object" as const,
  properties: {
    ...POSITION_PROPS,
    include_declaration: {
      type: "boolean",
      description: "Include the declaration in the result set.",
    },
  },
  required: ["file", "line", "column"],
  additionalProperties: false,
};

export const LSP_HOVER_PARAMETERS = {
  type: "object" as const,
  properties: POSITION_PROPS,
  required: ["file", "line", "column"],
  additionalProperties: false,
};

export const LSP_WORKSPACE_SYMBOLS_PARAMETERS = {
  type: "object" as const,
  properties: {
    query: { type: "string" },
    limit: { type: "integer", minimum: 1, maximum: 500 },
  },
  required: ["query"],
  additionalProperties: false,
};

// ---------------------------------------------------------------------------
// Tool factories
// ---------------------------------------------------------------------------

async function withClient<R>(
  deps: LspToolDeps,
  tool: string,
  file: string,
  fn: (mgr: LspManager, client: Awaited<ReturnType<LspManager["startFor"]>>, abs: string) => Promise<R>,
): Promise<CoreToolResult> {
  try {
    const mgr = deps.resolveManager();
    if (!mgr) throw new LspError("ELSP_NOT_STARTED", "LSP is not enabled on this runtime");
    const abs = resolveFile(deps, file);
    const client = await mgr.startFor(abs);
    await ensureFileOpen(mgr, client, abs);
    const result = await fn(mgr, client, abs);
    return {
      tool_name: tool,
      success: true,
      output: JSON.stringify(result),
      class: "ok",
    };
  } catch (e) {
    return err(tool, e);
  }
}

export function makeLspGotoDefinitionTool(deps: LspToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const file = String(args.file ?? "");
    const line = Number(args.line ?? 0);
    const column = Number(args.column ?? 0);
    return withClient(deps, "LspGotoDefinition", file, async (_mgr, client, abs) => {
      const raw = (await client.request<unknown>("textDocument/definition", {
        textDocument: { uri: pathToFileURL(abs).href },
        position: toLspPosition(line, column),
      })) as unknown;
      return { locations: normalizeLocations(raw, deps.workspaceRoot) };
    });
  };
}

export function makeLspFindReferencesTool(deps: LspToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const file = String(args.file ?? "");
    const line = Number(args.line ?? 0);
    const column = Number(args.column ?? 0);
    const includeDecl = Boolean(args.include_declaration);
    return withClient(deps, "LspFindReferences", file, async (_mgr, client, abs) => {
      const raw = (await client.request<unknown>("textDocument/references", {
        textDocument: { uri: pathToFileURL(abs).href },
        position: toLspPosition(line, column),
        context: { includeDeclaration: includeDecl },
      })) as unknown;
      return { locations: normalizeLocations(raw, deps.workspaceRoot) };
    });
  };
}

export function makeLspHoverTool(deps: LspToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const file = String(args.file ?? "");
    const line = Number(args.line ?? 0);
    const column = Number(args.column ?? 0);
    return withClient(deps, "LspHover", file, async (_mgr, client, abs) => {
      const raw = (await client.request<unknown>("textDocument/hover", {
        textDocument: { uri: pathToFileURL(abs).href },
        position: toLspPosition(line, column),
      })) as unknown;
      return extractHover(raw);
    });
  };
}

export function makeLspWorkspaceSymbolsTool(deps: LspToolDeps, defaultLimit: number) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const query = String(args.query ?? "");
    const limit = Math.min(Number(args.limit ?? defaultLimit), 500);
    try {
      const mgr = deps.resolveManager();
      if (!mgr) throw new LspError("ELSP_NOT_STARTED", "LSP is not enabled on this runtime");
      // Prefer the most-recently-used live server; if none are running, we
      // cannot produce workspace symbols without choosing one. Pick the first
      // configured server and start it against the workspace root.
      const live = mgr.list();
      let client;
      if (live.length > 0) {
        client = await mgr.startFor(`${mgr.workspaceRoot}/.workspace${firstExtension(mgr)}`);
      } else {
        client = await mgr.startFor(`${mgr.workspaceRoot}/.workspace${firstExtension(mgr)}`);
      }
      const raw = (await client.request<unknown>("workspace/symbol", { query })) as unknown;
      const symbols = normalizeSymbols(raw, deps.workspaceRoot).slice(0, limit);
      return {
        tool_name: "LspWorkspaceSymbols",
        success: true,
        output: JSON.stringify({ symbols }),
        class: "ok",
      };
    } catch (e) {
      return err("LspWorkspaceSymbols", e);
    }
  };
}

function firstExtension(mgr: LspManager): string {
  for (const cfg of Object.values(mgr.settings.servers)) {
    if (cfg.extensions.length > 0) return cfg.extensions[0]!;
  }
  return ".ts";
}

// ---------------------------------------------------------------------------
// Response normalizers
// ---------------------------------------------------------------------------

export function normalizeLocations(raw: unknown, workspaceRoot: string): LspLocation[] {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  const out: LspLocation[] = [];
  for (const entry of arr) {
    if (!entry || typeof entry !== "object") continue;
    const loc = entry as {
      uri?: string;
      targetUri?: string;
      range?: {
        start: { line: number; character: number };
        end: { line: number; character: number };
      };
      targetRange?: {
        start: { line: number; character: number };
        end: { line: number; character: number };
      };
    };
    const uri = loc.uri ?? loc.targetUri;
    const range = loc.range ?? loc.targetRange;
    if (!uri || !range) continue;
    out.push({
      uri: normalizeUri(uri, workspaceRoot),
      range: toOneBasedRange(range),
    });
  }
  return out;
}

export function normalizeSymbols(raw: unknown, workspaceRoot: string): LspSymbol[] {
  if (!Array.isArray(raw)) return [];
  const out: LspSymbol[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const s = entry as {
      name?: string;
      kind?: number;
      containerName?: string;
      location?: {
        uri: string;
        range: {
          start: { line: number; character: number };
          end: { line: number; character: number };
        };
      };
    };
    if (!s.name || !s.location || typeof s.kind !== "number") continue;
    out.push({
      name: s.name,
      kind: symbolKindName(s.kind),
      ...(s.containerName !== undefined ? { container_name: s.containerName } : {}),
      location: {
        uri: normalizeUri(s.location.uri, workspaceRoot),
        range: toOneBasedRange(s.location.range),
      },
    });
  }
  out.sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.name.localeCompare(b.name)));
  return out;
}

export function extractHover(raw: unknown): { contents: string; range?: LspLocation["range"] } {
  if (!raw || typeof raw !== "object") return { contents: "" };
  const h = raw as {
    contents?:
      | string
      | { kind?: string; value?: string }
      | Array<string | { language?: string; value?: string }>;
    range?: {
      start: { line: number; character: number };
      end: { line: number; character: number };
    };
  };
  let text = "";
  if (typeof h.contents === "string") {
    text = h.contents;
  } else if (Array.isArray(h.contents)) {
    text = h.contents
      .map((c) => {
        if (typeof c === "string") return c;
        if (c && typeof c === "object") {
          if (c.language && c.value) return `\`\`\`${c.language}\n${c.value}\n\`\`\``;
          return c.value ?? "";
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  } else if (h.contents && typeof h.contents === "object") {
    text = h.contents.value ?? "";
  }
  return h.range
    ? { contents: text, range: toOneBasedRange(h.range) }
    : { contents: text };
}

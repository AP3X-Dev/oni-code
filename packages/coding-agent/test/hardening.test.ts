import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { logRedacted, redact } from "../src/logging.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..", "src");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full, out);
    } else if (st.isFile() && /\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

const ALL_SRC = walk(SRC);

/** Strip line + block comments so banned-identifier scans don't hit prose. */
function stripComments(s: string): string {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'])\/\/[^\n]*/g, (_, pre: string) => pre);
}

function readAll(): Map<string, string> {
  const m = new Map<string, string>();
  for (const f of ALL_SRC) {
    m.set(relative(SRC, f).replace(/\\/g, "/"), stripComments(readFileSync(f, "utf8")));
  }
  return m;
}

// ---------------------------------------------------------------------------
// Rejected improvements — PRP §20
// ---------------------------------------------------------------------------

describe("PRP D2: no Annotation.Root pattern", () => {
  it("no file uses Annotation.Root in source", () => {
    const offenders: string[] = [];
    for (const [rel, src] of readAll()) {
      if (/Annotation\.Root\s*\(/.test(src)) offenders.push(rel);
    }
    expect(offenders, `Annotation.Root found in: ${offenders.join(", ")}`).toEqual([]);
  });
});

describe("PRP D3: no appendReducer import", () => {
  it("no file imports appendReducer", () => {
    const offenders: string[] = [];
    for (const [rel, src] of readAll()) {
      if (/\bappendReducer\b/.test(src)) offenders.push(rel);
    }
    expect(offenders, `appendReducer referenced in: ${offenders.join(", ")}`).toEqual([]);
  });
});

describe("PRP D4: no JSONL session files", () => {
  it("session persistence goes through SQLite only — no *.jsonl / appendFileSync that looks like a session writer", () => {
    const offenders: string[] = [];
    for (const [rel, src] of readAll()) {
      // Heuristic: anyone writing .jsonl to a session dir or using appendFileSync on a jsonl path.
      if (/\.jsonl\b/.test(src) && /session/i.test(src)) offenders.push(rel);
    }
    expect(offenders, `possible JSONL session writer in: ${offenders.join(", ")}`).toEqual([]);
  });
});

describe("PRP D5: no migrations.ts file", () => {
  it("no src/**/migrations.ts exists", () => {
    const offenders = ALL_SRC.filter((f) => /migrations\.ts$/.test(f));
    expect(offenders, `migrations.ts files: ${offenders.join(", ")}`).toEqual([]);
  });
});

describe("PRP D6/D7: no photon-node / koffi", () => {
  it("no file references photon-node or koffi", () => {
    const offenders: string[] = [];
    for (const [rel, src] of readAll()) {
      if (/\bphoton-node\b/.test(src)) offenders.push(`${rel} (photon-node)`);
      if (/\bkoffi\b/.test(src)) offenders.push(`${rel} (koffi)`);
    }
    expect(offenders).toEqual([]);
  });
});

describe("PRP D8: streamed LLM text is ANSI-sanitized before emit", () => {
  it("the bash tool exports a sanitizeShellOutput used for all stdout/stderr chunks", () => {
    const bashTool = readFileSync(join(SRC, "tools", "bash.ts"), "utf8");
    expect(bashTool).toMatch(/sanitizeShellOutput/);
    expect(bashTool).toMatch(/export function sanitizeShellOutput/);
  });
});

describe("PRP D9: process.env reads centralized in src/config.ts", () => {
  it("no src/ file other than config.ts references process.env", () => {
    const offenders: string[] = [];
    for (const [rel, src] of readAll()) {
      if (rel === "config.ts") continue;
      if (/process\.env\b/.test(src)) offenders.push(rel);
    }
    expect(offenders, `process.env usage outside config.ts: ${offenders.join(", ")}`).toEqual([]);
  });
});

describe("PRP D10: no pi author-invented identifier names", () => {
  it("the banned identifier list does not appear as declared symbols", () => {
    // Match identifiers in positions that look like declarations or type uses
    // (class/function/interface/type/new/extends/implements/: ).
    const banned = [
      "AgentSessionRuntime",
      "ExtensionRunner",
      "DefaultResourceLoader",
    ];
    const offenders: string[] = [];
    for (const [rel, src] of readAll()) {
      for (const name of banned) {
        const re = new RegExp(
          `\\b(class|interface|type|function|extends|implements|new)\\s+${name}\\b|:\\s*${name}\\b`,
        );
        if (re.test(src)) offenders.push(`${rel} (${name})`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Import discipline — HOST_RUNTIME
// ---------------------------------------------------------------------------

const ALLOWED_CORE_SUBPATHS = new Set<string>([
  "@oni.bot/core",
  "@oni.bot/core/messages",
  "@oni.bot/core/hitl",
  "@oni.bot/core/checkpointers",
  "@oni.bot/core/store",
  "@oni.bot/core/tools",
  "@oni.bot/core/registry",
  "@oni.bot/core/streaming",
  "@oni.bot/core/prebuilt",
  "@oni.bot/core/models",
  "@oni.bot/core/inspect",
  "@oni.bot/core/swarm",
  "@oni.bot/core/functional",
  "@oni.bot/core/coordination",
  "@oni.bot/core/guardrails",
  "@oni.bot/core/harness",
]);

describe("HOST_RUNTIME: only the 16 documented @oni.bot/core subpaths are imported", () => {
  it("every from-clause referencing @oni.bot/core is on the allowed list", () => {
    const offenders: string[] = [];
    const re = /from\s+["'](@oni\.bot\/core(?:\/[\w-]+)?)["']/g;
    for (const [rel, src] of readAll()) {
      for (const m of src.matchAll(re)) {
        const path = m[1] as string;
        if (!ALLOWED_CORE_SUBPATHS.has(path)) offenders.push(`${rel} imports ${path}`);
      }
    }
    expect(offenders, offenders.join("\n")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Logging / redaction
// ---------------------------------------------------------------------------

describe("redact", () => {
  it("masks sk- keys", () => {
    expect(redact("my key is sk-live-abc1234567890")).toContain("sk-***");
    expect(redact("my key is sk-live-abc1234567890")).not.toContain("abc1234567890");
  });

  it("masks sk-ant- keys specifically", () => {
    expect(redact("token sk-ant-abc1234567890xyz")).toContain("sk-ant-***");
  });

  it("masks Bearer headers", () => {
    const out = redact("Authorization: Bearer abc1234567890_zzz");
    expect(out).toMatch(/Bearer\s+\*\*\*/);
  });

  it("masks long opaque tokens (>=32 alphanum chars)", () => {
    const tok = "x".repeat(40);
    expect(redact(`leaked ${tok} here`)).toContain("***");
    expect(redact(`leaked ${tok} here`)).not.toContain(tok);
  });

  it("leaves short strings untouched", () => {
    expect(redact("hello world")).toBe("hello world");
    expect(redact("ok 42")).toBe("ok 42");
  });
});

describe("logRedacted", () => {
  it("routes through the sink's write with redacted content", () => {
    const lines: string[] = [];
    const sink = { write: (s: string) => lines.push(s) };
    logRedacted(sink, "user token=sk-live-abcdef0123456789 done");
    expect(lines[0]).toContain("sk-***");
    expect(lines[0]).not.toContain("abcdef0123456789");
  });
});

describe("logLevel (TTY-aware)", () => {
  it("emits plain-prefixed lines for non-TTY sinks", async () => {
    const { logLevel } = await import("../src/logging.js");
    const lines: string[] = [];
    const sink = { write: (s: string) => void lines.push(s), isTTY: false };
    await logLevel(sink, "info", "hello");
    expect(lines[0]).toBe("[info] hello\n");
  });

  it("adds ANSI color codes for TTY sinks", async () => {
    const { logLevel } = await import("../src/logging.js");
    const lines: string[] = [];
    const sink = { write: (s: string) => void lines.push(s), isTTY: true };
    await logLevel(sink, "error", "something went wrong");
    // chalk emits \u001b[ escapes for color.
    expect(lines[0]).toMatch(/\u001b\[/);
    expect(lines[0]).toContain("[error]");
    expect(lines[0]).toContain("something went wrong");
  });

  it("redacts secrets in both TTY and non-TTY paths", async () => {
    const { logLevel } = await import("../src/logging.js");
    const nonTty: string[] = [];
    const tty: string[] = [];
    await logLevel({ write: (s: string) => void nonTty.push(s), isTTY: false }, "warn", "key=sk-live-abcdef1234567890");
    await logLevel({ write: (s: string) => void tty.push(s), isTTY: true }, "warn", "key=sk-live-abcdef1234567890");
    for (const out of [nonTty[0] ?? "", tty[0] ?? ""]) {
      expect(out).toContain("sk-***");
      expect(out).not.toContain("abcdef1234567890");
    }
  });
});

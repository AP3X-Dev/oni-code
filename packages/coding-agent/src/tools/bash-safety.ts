/**
 * S04 — Bash safety parser. Targeted regex detectors over a shallow
 * tokenization of the command string. Deliberately NOT a full bash grammar —
 * defense in depth, not a prison. Bypasses are expected (base64, echo to
 * file, eval); the parser is a guardrail against common footguns.
 *
 * Decision rules:
 *   - Any `fatal` hit → `deny` regardless of mode.
 *   - `destructive` hit + mode="deny" → `deny`; + mode="warn" → `warn`;
 *     + mode="off" → `allow`.
 *   - `suspicious` hit + mode="warn" → `warn`; + mode="deny"/"off" → allow /
 *     deny as the mode dictates (suspicious alone does NOT deny).
 */

export type SafetySeverity = "fatal" | "destructive" | "suspicious";
export type SafetyMode = "deny" | "warn" | "off";
export type SafetyDecision = "deny" | "warn" | "allow";

export interface SafetyHit {
  name: string;
  severity: SafetySeverity;
  match: string;
}

export interface SafetyResult {
  flagged: boolean;
  hits: SafetyHit[];
  worst: SafetySeverity | null;
  decision: SafetyDecision;
}

export interface CustomPattern {
  name: string;
  regex: string;
  severity: SafetySeverity;
}

export interface SafetyContext {
  cwd?: string;
  hasGit?: boolean;
  hasPackageManifest?: boolean;
}

type BuiltinDetector = {
  name: string;
  severity: SafetySeverity;
  test: (cmd: string, ctx?: SafetyContext) => string | null;
};

function matchOrNull(cmd: string, re: RegExp): string | null {
  const m = cmd.match(re);
  return m ? m[0] : null;
}

const BUILTIN: BuiltinDetector[] = [
  {
    name: "fork-bomb",
    severity: "fatal",
    test: (c) => (/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(c) ? ":(){:|:&};:" : null),
  },
  {
    name: "curl-pipe-shell",
    severity: "fatal",
    test: (c) => matchOrNull(c, /\b(curl|wget)\b[^|]*\|\s*(sh|bash|zsh)\b/),
  },
  {
    name: "rm-rf-root",
    severity: "destructive",
    test: (c) => (/\brm\s+-[rRf]*r[rRf]*f[rRf]*\s+\/(\s|$)/.test(c) || /\brm\s+-rf\s+\/(\s|$)/.test(c) ? "rm -rf /" : null),
  },
  {
    name: "rm-rf-home",
    severity: "destructive",
    test: (c) => (/\brm\s+-rf\s+~(\s|$|\/)/.test(c) ? "rm -rf ~" : null),
  },
  {
    name: "rm-rf-glob-in-proj",
    severity: "destructive",
    test: (c, ctx) => {
      const inProject = Boolean(ctx?.hasGit || ctx?.hasPackageManifest);
      return inProject && /\brm\s+-rf\s+\*(\s|$)/.test(c) ? "rm -rf *" : null;
    },
  },
  {
    name: "dd-device",
    severity: "destructive",
    test: (c) => matchOrNull(c, /\bdd\s+[^;|&\n]*\b(if|of)=\/dev\//),
  },
  {
    name: "mkfs",
    severity: "destructive",
    test: (c) => matchOrNull(c, /\bmkfs\.[a-z0-9]+\b/),
  },
  {
    name: "chmod-zero-recursive",
    severity: "destructive",
    test: (c) => (/\bchmod\s+-R\s+000\b/.test(c) ? "chmod -R 000" : null),
  },
  {
    name: "chown-root",
    severity: "destructive",
    test: (c) => matchOrNull(c, /\bchown\s+-R\s+\S+\s+\/(\s|$)/),
  },
  {
    name: "force-push-main",
    severity: "destructive",
    test: (c) =>
      matchOrNull(c, /\bgit\s+push\s+(?:--force(?:-with-lease)?|-f)\s+\S+\s+(?:main|master|trunk)\b/),
  },
  {
    name: "sudo-rm-rf",
    severity: "suspicious",
    test: (c) => matchOrNull(c, /\bsudo\s+rm\s+-rf\b/),
  },
  {
    name: "block-device-redirect",
    severity: "suspicious",
    test: (c) => matchOrNull(c, />\s*\/dev\/sd[a-z][0-9]*/),
  },
  {
    name: "redirect-into-etc",
    severity: "suspicious",
    test: (c) => matchOrNull(c, />\s*\/etc\/[^\s;|&]+/),
  },
];

function severityRank(s: SafetySeverity): number {
  switch (s) {
    case "fatal":
      return 3;
    case "destructive":
      return 2;
    case "suspicious":
      return 1;
  }
}

function worstOf(hits: SafetyHit[]): SafetySeverity | null {
  let w: SafetySeverity | null = null;
  for (const h of hits) {
    if (w === null || severityRank(h.severity) > severityRank(w)) w = h.severity;
  }
  return w;
}

function decisionFor(hits: SafetyHit[], mode: SafetyMode): SafetyDecision {
  // Fatal always denies.
  if (hits.some((h) => h.severity === "fatal")) return "deny";
  const destructive = hits.some((h) => h.severity === "destructive");
  const suspicious = hits.some((h) => h.severity === "suspicious");
  if (mode === "deny") return destructive ? "deny" : suspicious ? "warn" : "allow";
  if (mode === "warn") return destructive || suspicious ? "warn" : "allow";
  // mode === "off"
  return "allow";
}

function compileCustom(p: CustomPattern): { name: string; severity: SafetySeverity; re: RegExp } | null {
  try {
    return { name: p.name, severity: p.severity, re: new RegExp(p.regex, "i") };
  } catch {
    return null;
  }
}

export function parseBashSafety(
  cmd: string,
  mode: SafetyMode,
  customPatterns: CustomPattern[] = [],
  context?: SafetyContext,
): SafetyResult {
  const hits: SafetyHit[] = [];
  if (typeof cmd !== "string" || cmd.length === 0) {
    return { flagged: false, hits, worst: null, decision: "allow" };
  }

  for (const d of BUILTIN) {
    const match = d.test(cmd, context);
    if (match !== null) {
      hits.push({ name: d.name, severity: d.severity, match });
    }
  }

  for (const raw of customPatterns) {
    const compiled = compileCustom(raw);
    if (!compiled) continue;
    const m = cmd.match(compiled.re);
    if (m) hits.push({ name: compiled.name, severity: compiled.severity, match: m[0] });
  }

  const decision = decisionFor(hits, mode);
  return {
    flagged: hits.length > 0,
    hits,
    worst: worstOf(hits),
    decision,
  };
}

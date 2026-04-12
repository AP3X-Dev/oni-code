/**
 * Color codegen — turns theme color values into ANSI escape sequences.
 * Supports:
 *   - hex `#rgb` / `#rrggbb`
 *   - 256-color index `0`..`255` (as number or numeric string)
 *   - variable references (looked up in the theme's `vars` map)
 *   - empty string `""` → inherit (returns empty string, no escape)
 */

export type ColorMode = "truecolor" | "256";

export type RGB = { r: number; g: number; b: number };

export function hexToRgb(hex: string): RGB | undefined {
  const m = hex.trim();
  if (!m.startsWith("#")) return undefined;
  const body = m.slice(1);
  if (body.length === 3) {
    const c0 = body.charAt(0);
    const c1 = body.charAt(1);
    const c2 = body.charAt(2);
    const r = parseInt(c0 + c0, 16);
    const g = parseInt(c1 + c1, 16);
    const b = parseInt(c2 + c2, 16);
    if ([r, g, b].every((x) => !Number.isNaN(x))) return { r, g, b };
    return undefined;
  }
  if (body.length === 6) {
    const r = parseInt(body.slice(0, 2), 16);
    const g = parseInt(body.slice(2, 4), 16);
    const b = parseInt(body.slice(4, 6), 16);
    if ([r, g, b].every((x) => !Number.isNaN(x))) return { r, g, b };
    return undefined;
  }
  return undefined;
}

/** 16 standard ANSI colors + 216 6x6x6 cube + 24 greyscale. */
function ansi256ToRgb(index: number): RGB {
  if (index < 16) {
    // Standard 16: map via xterm defaults.
    const standard = [
      [0, 0, 0], [128, 0, 0], [0, 128, 0], [128, 128, 0],
      [0, 0, 128], [128, 0, 128], [0, 128, 128], [192, 192, 192],
      [128, 128, 128], [255, 0, 0], [0, 255, 0], [255, 255, 0],
      [0, 0, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255],
    ];
    const row = standard[index] as [number, number, number];
    return { r: row[0], g: row[1], b: row[2] };
  }
  if (index < 232) {
    const n = index - 16;
    const r = Math.floor(n / 36) % 6;
    const g = Math.floor(n / 6) % 6;
    const b = n % 6;
    const steps = [0, 95, 135, 175, 215, 255];
    return { r: steps[r] as number, g: steps[g] as number, b: steps[b] as number };
  }
  const v = 8 + (index - 232) * 10;
  return { r: v, g: v, b: v };
}

/**
 * Find the 256-color index closest to the given RGB using weighted Euclidean
 * distance with green-biased weights for perceived luminance.
 */
export function nearestAnsi256(rgb: RGB): number {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 16; i < 256; i++) {
    const cand = ansi256ToRgb(i);
    const dr = rgb.r - cand.r;
    const dg = rgb.g - cand.g;
    const db = rgb.b - cand.b;
    // Weights: 0.30 R, 0.59 G, 0.11 B (standard luminance approximation).
    const dist = 0.3 * dr * dr + 0.59 * dg * dg + 0.11 * db * db;
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/** Resolve a variable chain, detecting cycles. Returns the final concrete value or undefined. */
export function resolveVar(vars: Record<string, string>, start: string): string | undefined {
  const seen = new Set<string>();
  let current = start;
  for (let steps = 0; steps < 16; steps++) {
    if (seen.has(current)) return undefined; // cycle
    if (current === "") return "";
    if (current.startsWith("#")) return current;
    if (/^\d+$/.test(current)) return current;
    const next = vars[current];
    if (next === undefined) return undefined;
    seen.add(current);
    current = next;
  }
  return undefined; // hit depth limit (treat as cycle)
}

/**
 * Translate a theme color value to an ANSI foreground escape sequence.
 * Empty string yields "" (no escape, inherit). Unresolvable references
 * also yield "" — the caller can log / fall back to defaults.
 */
export function fgEscape(value: string, vars: Record<string, string>, mode: ColorMode): string {
  const resolved = resolveVar(vars, value);
  if (!resolved || resolved === "") return "";
  if (/^\d+$/.test(resolved)) {
    const n = parseInt(resolved, 10);
    if (n < 0 || n > 255) return "";
    return `\u001b[38;5;${n}m`;
  }
  const rgb = hexToRgb(resolved);
  if (!rgb) return "";
  if (mode === "truecolor") return `\u001b[38;2;${rgb.r};${rgb.g};${rgb.b}m`;
  return `\u001b[38;5;${nearestAnsi256(rgb)}m`;
}

/** Same as fgEscape but emits a background-color escape. */
export function bgEscape(value: string, vars: Record<string, string>, mode: ColorMode): string {
  const resolved = resolveVar(vars, value);
  if (!resolved || resolved === "") return "";
  if (/^\d+$/.test(resolved)) {
    const n = parseInt(resolved, 10);
    if (n < 0 || n > 255) return "";
    return `\u001b[48;5;${n}m`;
  }
  const rgb = hexToRgb(resolved);
  if (!rgb) return "";
  if (mode === "truecolor") return `\u001b[48;2;${rgb.r};${rgb.g};${rgb.b}m`;
  return `\u001b[48;5;${nearestAnsi256(rgb)}m`;
}

export const RESET = "\u001b[0m";

/** Detect COLORTERM=truecolor from an env snapshot. */
export function detectColorMode(env: { COLORTERM?: string | undefined } | undefined): ColorMode {
  return env?.COLORTERM === "truecolor" || env?.COLORTERM === "24bit" ? "truecolor" : "256";
}

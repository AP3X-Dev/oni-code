import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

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

describe("PRP D9: env-var reads centralized in src/config.ts", () => {
  it("no src/ file other than config.ts references process.env", () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file).replace(/\\/g, "/");
      if (rel === "config.ts") continue;
      const text = readFileSync(file, "utf8");
      if (/process\.env\b/.test(text)) {
        offenders.push(rel);
      }
    }
    expect(offenders, `process.env usage outside config.ts: ${offenders.join(", ")}`).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import { defaultSettings } from "../../src/defaults.js";

describe("S16 — WebSettings defaults", () => {
  it("ships disabled by default", () => {
    expect(defaultSettings().web.enabled).toBe(false);
  });

  it("allows http + https schemes out of the box", () => {
    expect(defaultSettings().web.allowed_schemes).toContain("https");
    expect(defaultSettings().web.allowed_schemes).toContain("http");
  });

  it("hard caps are ≥ defaults", () => {
    const w = defaultSettings().web;
    expect(w.hard_fetch_timeout_ms).toBeGreaterThanOrEqual(w.default_fetch_timeout_ms);
    expect(w.hard_max_bytes).toBeGreaterThanOrEqual(w.default_max_bytes);
    expect(w.search.hard_limit).toBeGreaterThanOrEqual(w.search.default_limit);
  });

  it("search defaults to disabled provider", () => {
    expect(defaultSettings().web.search.provider).toBe("none");
  });
});

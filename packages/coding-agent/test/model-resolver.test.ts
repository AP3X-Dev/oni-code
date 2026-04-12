import { describe, expect, it } from "vitest";
import { expandPattern, parseModelPattern, resolveModel, type ModelRecord } from "../src/model-resolver.js";

const REGISTRY: ModelRecord[] = [
  { provider: "anthropic", id: "claude-opus-4-6", isAlias: true, capabilities: { reasoning: true } },
  { provider: "anthropic", id: "claude-sonnet-4-6", isAlias: true, capabilities: { reasoning: true } },
  { provider: "anthropic", id: "claude-sonnet-4-6-20260101", isAlias: false, capabilities: { reasoning: true } },
  { provider: "anthropic", id: "claude-haiku-4-5-20251001", isAlias: false, capabilities: { reasoning: true } },
  { provider: "openai", id: "gpt-4o", isAlias: true, capabilities: { reasoning: false } },
  { provider: "openai", id: "o3-mini", isAlias: true, capabilities: { reasoning: true, maxThinkingLevel: "medium" } },
];

describe("parseModelPattern", () => {
  it("splits provider/model:thinking", () => {
    expect(parseModelPattern("anthropic/claude-sonnet:high")).toEqual({
      provider: "anthropic",
      model: "claude-sonnet",
      thinking: "high",
    });
  });

  it("treats trailing non-level suffix as part of the model id", () => {
    expect(parseModelPattern("anthropic/claude-sonnet-4-6:20260101")).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-6:20260101",
      thinking: undefined,
    });
  });

  it("right-most colon wins only when suffix is a valid level", () => {
    expect(parseModelPattern("claude:high").thinking).toBe("high");
    expect(parseModelPattern("claude:xhigh").thinking).toBe("xhigh");
    expect(parseModelPattern("claude:medium").thinking).toBe("medium");
    expect(parseModelPattern("claude:extreme").thinking).toBeUndefined();
  });

  it("works without provider prefix", () => {
    expect(parseModelPattern("sonnet")).toEqual({
      provider: undefined,
      model: "sonnet",
      thinking: undefined,
    });
  });
});

describe("expandPattern", () => {
  it("exact id match", () => {
    const r = expandPattern(REGISTRY, "gpt-4o");
    expect(r.map((m) => m.id)).toContain("gpt-4o");
  });

  it("glob anthropic/*", () => {
    const r = expandPattern(REGISTRY, "anthropic/*");
    expect(r).toHaveLength(4);
    for (const m of r) expect(m.provider).toBe("anthropic");
  });

  it("substring match sonnet", () => {
    const r = expandPattern(REGISTRY, "sonnet");
    expect(r.map((m) => m.id).every((id) => id.includes("sonnet"))).toBe(true);
    expect(r.length).toBeGreaterThan(0);
  });
});

describe("resolveModel", () => {
  it("exact id + provider → ok", () => {
    const r = resolveModel(REGISTRY, "anthropic/claude-opus-4-6", "medium");
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") expect(r.model.id).toBe("claude-opus-4-6");
  });

  it("partial match falls back to undated alias when multiple candidates", () => {
    const r = resolveModel(REGISTRY, "sonnet", "medium");
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") expect(r.model.id).toBe("claude-sonnet-4-6");
  });

  it("ambiguous → returns candidates list", () => {
    const r = resolveModel(REGISTRY, "claude", "medium");
    expect(r.kind).toBe("ambiguous");
    if (r.kind === "ambiguous") expect(r.candidates.length).toBeGreaterThan(1);
  });

  it("not-found", () => {
    expect(resolveModel(REGISTRY, "definitely-not-here", "medium").kind).toBe("not-found");
  });

  it("clamps thinking level to model capability", () => {
    const r = resolveModel(REGISTRY, "o3-mini", "xhigh");
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") expect(r.thinking).toBe("medium");
  });

  it("forces thinking off for non-reasoning models", () => {
    const r = resolveModel(REGISTRY, "gpt-4o", "high");
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") expect(r.thinking).toBe("off");
  });

  it("honors thinking level from pattern suffix", () => {
    const r = resolveModel(REGISTRY, "anthropic/claude-opus-4-6:minimal", "high");
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") expect(r.thinking).toBe("minimal");
  });
});

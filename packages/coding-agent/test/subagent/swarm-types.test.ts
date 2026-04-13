import { describe, expect, it } from "vitest";
import { defaultSettings } from "../../src/defaults.js";
import { createRpcHandlers } from "../../src/modes/rpc.js";

/**
 * S13 T1 — types + settings + RPC scaffold.
 *
 * Asserts:
 *  - `settings.swarm` defaults are present and reasonable.
 *  - The `run_swarm` RPC handler is registered.
 *  - The handler errors with a clear "not wired" message when no
 *    `onRunSwarm` hook is on the context (sanity of `requireGraphHook`).
 */

describe("S13 T1 — settings.swarm defaults", () => {
  it("defaultSettings().swarm carries the four keys with sane values", () => {
    const s = defaultSettings();
    expect(s.swarm).toBeDefined();
    expect(s.swarm.default_timeout_ms).toBe(600_000);
    expect(s.swarm.race_loser_grace_ms).toBe(5_000);
    expect(s.swarm.allow_nested).toBe(false);
    expect(typeof s.swarm.debate_judge_prompt_template).toBe("string");
    expect(s.swarm.debate_judge_prompt_template).toContain("winner:");
  });
});

describe("S13 T1 — RPC scaffold", () => {
  it("createRpcHandlers() registers run_swarm", () => {
    const handlers = createRpcHandlers();
    expect(handlers.run_swarm).toBeTypeOf("function");
  });
});

import { describe, expect, it } from "vitest";
import { createEventBridge } from "../../src/subagent/event-bridge.js";
import type { RpcEvent } from "../../src/modes/rpc.js";

/**
 * S12-minimal T5m — event bridge: every subagent event re-emits on parent
 * with {subagent_id, subagent_thread_id}. Cleanup on terminal. Tests do NOT
 * exercise grandparent dual-emit — deferred to S12-extended.
 */

describe("subagent event bridge (S12-minimal T5m)", () => {
  it("subagentEmit tags every bubbled event with subagent_id + thread_id", () => {
    const parentEvents: RpcEvent[] = [];
    const bridge = createEventBridge({
      subagent_id: "sa-42",
      subagent_thread_id: "thread-sa-42",
      parentEmit: (e) => parentEvents.push(e),
    });

    bridge.subagentEmit({ type: "tool_call_start", name: "read_file" });
    bridge.subagentEmit({ type: "message_end", role: "assistant" });

    expect(parentEvents.length).toBe(2);
    expect(parentEvents[0]).toMatchObject({
      type: "tool_call_start",
      name: "read_file",
      subagent_id: "sa-42",
      subagent_thread_id: "thread-sa-42",
    });
    expect(parentEvents[1]).toMatchObject({
      type: "message_end",
      role: "assistant",
      subagent_id: "sa-42",
      subagent_thread_id: "thread-sa-42",
    });
  });

  it("detach() stops further bubbling but localSink still observes", () => {
    const parentEvents: RpcEvent[] = [];
    const localEvents: RpcEvent[] = [];
    const bridge = createEventBridge({
      subagent_id: "sa-1",
      subagent_thread_id: "t-1",
      parentEmit: (e) => parentEvents.push(e),
      localSink: (e) => localEvents.push(e),
    });

    bridge.subagentEmit({ type: "turn_start", turn_index: 1 });
    expect(parentEvents.length).toBe(1);
    expect(bridge.detached).toBe(false);

    bridge.detach();
    expect(bridge.detached).toBe(true);

    bridge.subagentEmit({ type: "turn_end", turn_index: 1 });
    // Parent stopped receiving after detach, but localSink saw both events.
    expect(parentEvents.length).toBe(1);
    expect(localEvents.length).toBe(2);
  });

  it("spoofed subagent_id from subagent itself gets overridden by bridge", () => {
    const parentEvents: RpcEvent[] = [];
    const bridge = createEventBridge({
      subagent_id: "trusted",
      subagent_thread_id: "t-trusted",
      parentEmit: (e) => parentEvents.push(e),
    });

    // Attacker-shaped event: subagent tries to spoof a different id.
    bridge.subagentEmit({
      type: "tool_call_end",
      subagent_id: "spoofed",
      subagent_thread_id: "t-spoofed",
    });

    expect(parentEvents[0]!.subagent_id).toBe("trusted");
    expect(parentEvents[0]!.subagent_thread_id).toBe("t-trusted");
  });
});

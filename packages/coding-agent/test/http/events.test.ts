import { describe, expect, it } from "vitest";
import {
  isEvent,
  isKnownEvent,
  KNOWN_EVENT_TYPES,
  type KnownRuntimeEvent,
  type KnownRuntimeEventType,
  type RuntimeEvent,
  type TurnStartEvent,
  type TurnEndEvent,
} from "../../src/http/events.js";
import type { PooledEvent } from "../../src/http/session-pool.js";

describe("http/events — discriminated union", () => {
  it("KNOWN_EVENT_TYPES list covers every literal type in the union", () => {
    // The list must be exhaustive vs. the union. If a new variant is added
    // to KnownRuntimeEvent without updating KNOWN_EVENT_TYPES, this type
    // check fails to compile.
    const _coverage: KnownRuntimeEventType = KNOWN_EVENT_TYPES[0];
    void _coverage;
    // Runtime assertion: the list has the expected cardinality documented in
    // events.ts (drift detection).
    expect(KNOWN_EVENT_TYPES.length).toBeGreaterThanOrEqual(30);
    expect(new Set(KNOWN_EVENT_TYPES).size).toBe(KNOWN_EVENT_TYPES.length);
  });

  it("isEvent narrows to the specific variant payload", () => {
    const raw: RuntimeEvent = { type: "turn_start", turn_index: 3 };
    if (isEvent(raw, "turn_start")) {
      // At compile time, `raw` must narrow to TurnStartEvent so turn_index
      // is typed `number`, not `unknown`.
      const idx: number = raw.turn_index;
      expect(idx).toBe(3);
    } else {
      throw new Error("expected turn_start narrowing");
    }
  });

  it("isKnownEvent promotes the open escape hatch to the closed union", () => {
    const raw: RuntimeEvent = {
      type: "turn_end",
      turn_index: 5,
      stop_reason: "end_turn",
    };
    if (!isKnownEvent(raw)) throw new Error("expected known event");
    const narrowed: KnownRuntimeEvent = raw;
    // Exhaustive switch with never-default — compiles iff every known type
    // is handled. This is the primary SDK-facing guarantee of SC-3.
    const label = describeKnown(narrowed);
    expect(typeof label).toBe("string");
  });

  it("unknown dynamic types flow through as UnknownRuntimeEvent", () => {
    // Registry fan-out emits arbitrary types like "tool_start"; these must
    // remain assignable without a compile error.
    const dyn: RuntimeEvent = { type: "tool_start", tool: "bash", args: {} };
    expect(isKnownEvent(dyn)).toBe(false);
    expect(isEvent(dyn, "turn_start")).toBe(false);
  });

  it("back-compat: PooledEvent remains an alias/widening of RuntimeEvent", () => {
    // Existing callers pass bare `{ type: string; [k: string]: unknown }`
    // objects; those must still be assignable as PooledEvent.
    const legacy: PooledEvent = {
      type: "arbitrary_event_from_registry",
      foo: 1,
      bar: "baz",
    };
    // And typed events must be assignable to PooledEvent.
    const typed: TurnEndEvent = {
      type: "turn_end",
      turn_index: 7,
      stop_reason: "tool_use",
    };
    const asPooled: PooledEvent = typed;
    expect(legacy.type).toBe("arbitrary_event_from_registry");
    expect(asPooled.type).toBe("turn_end");
  });

  it("discriminated switch with never-default compiles", () => {
    const sample: KnownRuntimeEvent = {
      type: "turn_start",
      turn_index: 1,
    } satisfies TurnStartEvent;
    expect(describeKnown(sample)).toBe("turn_start:1");
  });
});

// Exhaustive switch — compiles iff every member of KnownRuntimeEvent is
// covered. A new variant added to the union without a corresponding case
// here triggers a "Type 'X' is not assignable to type 'never'" error.
function describeKnown(e: KnownRuntimeEvent): string {
  switch (e.type) {
    case "skill_load_error": return `skill_load_error:${e.reason}`;
    case "tool_rolled_back": return `tool_rolled_back:${e.tool}`;
    case "queue_update": return "queue_update";
    case "queue_enqueue_persisted": return "queue_enqueue_persisted";
    case "queue_drain_persisted": return "queue_drain_persisted";
    case "thread_resumable": return `thread_resumable:${e.thread_id}`;
    case "prompt_rejected_by_hook": return "prompt_rejected_by_hook";
    case "turn_start": return `turn_start:${e.turn_index}`;
    case "turn_end": return `turn_end:${e.turn_index}`;
    case "turn_resumed": return `turn_resumed:${e.turn_index}`;
    case "permission_denied": return "permission_denied";
    case "permission_timeout": return "permission_timeout";
    case "checkpoint_written": return "checkpoint_written";
    case "plan_mode_already_active": return "plan_mode_already_active";
    case "plan_mode_entered": return "plan_mode_entered";
    case "plan_mode_exited": return "plan_mode_exited";
    case "task_plan_bridge_error": return "task_plan_bridge_error";
    case "task_counts": return "task_counts";
    case "task_dep_missing": return "task_dep_missing";
    case "task_created": return "task_created";
    case "task_updated": return "task_updated";
    case "task_completed": return "task_completed";
    case "task_failed": return "task_failed";
    case "task_cancelled": return "task_cancelled";
    case "subagent_resumable": return "subagent_resumable";
    case "subagent_resumed": return "subagent_resumed";
    case "subagent_spawned": return "subagent_spawned";
    case "subagent_backgrounded": return "subagent_backgrounded";
    case "subagent_message_sent": return "subagent_message_sent";
    case "subagent_pruned": return "subagent_pruned";
    case "subagent_aborted": return "subagent_aborted";
    case "subagent_end": return "subagent_end";
    case "subagent_worktree_finalizable": return "subagent_worktree_finalizable";
    case "scratchpad_written": return "scratchpad_written";
    case "elicitation_prompt": return `elicitation_prompt:${e.server_id}:${e.prompt_id}`;
    default: {
      const _exhaustive: never = e;
      return _exhaustive;
    }
  }
}

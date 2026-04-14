/**
 * StorageHealth — debounce, recovery, multi-source, subscribe lifecycle.
 * Unit-level. Integration with the HTTP SSE/WS fan-out is covered in
 * test/http/server-hardening.test.ts (additive).
 */

import { describe, expect, it } from "vitest";
import {
  DefaultStorageHealth,
  NO_OP_STORAGE_HEALTH,
  type StorageHealthEvent,
} from "../../src/http/storage-health.js";

describe("StorageHealth", () => {
  it("first record_failure emits storage_degraded with message and source", () => {
    const sh = new DefaultStorageHealth();
    const events: StorageHealthEvent[] = [];
    sh.subscribe((e) => events.push(e));
    sh.record_failure("session_store.append_entry", new Error("disk full"));
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("storage_degraded");
    expect(events[0]!.source).toBe("session_store.append_entry");
    expect(events[0]!.error_message).toBe("disk full");
    expect(typeof events[0]!.at).toBe("number");
  });

  it("debounces repeated failures on same source within window", () => {
    const sh = new DefaultStorageHealth({ debounceMs: 10_000 });
    const events: StorageHealthEvent[] = [];
    sh.subscribe((e) => events.push(e));
    for (let i = 0; i < 10; i++) {
      sh.record_failure("session_store.append_entry", new Error(`err ${i}`));
    }
    expect(events).toHaveLength(1);
  });

  it("emits a second degraded after the debounce window elapses", async () => {
    const sh = new DefaultStorageHealth({ debounceMs: 5 });
    const events: StorageHealthEvent[] = [];
    sh.subscribe((e) => events.push(e));
    sh.record_failure("session_store.append_entry", new Error("a"));
    await new Promise((r) => setTimeout(r, 10));
    sh.record_failure("session_store.append_entry", new Error("b"));
    expect(events).toHaveLength(2);
  });

  it("record_recovery after a failure emits storage_recovered", () => {
    const sh = new DefaultStorageHealth();
    const events: StorageHealthEvent[] = [];
    sh.subscribe((e) => events.push(e));
    sh.record_failure("session_store.queue_snapshot", new Error("x"));
    sh.record_recovery("session_store.queue_snapshot");
    expect(events.map((e) => e.type)).toEqual([
      "storage_degraded",
      "storage_recovered",
    ]);
  });

  it("record_recovery without prior failure is a no-op", () => {
    const sh = new DefaultStorageHealth();
    const events: StorageHealthEvent[] = [];
    sh.subscribe((e) => events.push(e));
    sh.record_recovery("session_store.queue_snapshot");
    expect(events).toHaveLength(0);
  });

  it("different sources have independent debounce windows", () => {
    const sh = new DefaultStorageHealth();
    const events: StorageHealthEvent[] = [];
    sh.subscribe((e) => events.push(e));
    sh.record_failure("session_store.append_entry", new Error("a"));
    sh.record_failure("session_store.queue_snapshot", new Error("b"));
    expect(events).toHaveLength(2);
  });

  it("unsubscribe stops delivery", () => {
    const sh = new DefaultStorageHealth();
    const events: StorageHealthEvent[] = [];
    const unsub = sh.subscribe((e) => events.push(e));
    sh.record_failure("src", new Error("a"));
    unsub();
    sh.record_failure("src2", new Error("b"));
    expect(events).toHaveLength(1);
  });

  it("agent_id context flows into the event payload", () => {
    const sh = new DefaultStorageHealth();
    const events: StorageHealthEvent[] = [];
    sh.subscribe((e) => events.push(e));
    sh.record_failure("src", new Error("x"), { agent_id: "root" });
    expect(events[0]!.agent_id).toBe("root");
  });

  it("NO_OP_STORAGE_HEALTH accepts calls without side effects", () => {
    const sh = NO_OP_STORAGE_HEALTH;
    const events: StorageHealthEvent[] = [];
    sh.subscribe((e) => events.push(e));
    sh.record_failure("src", new Error("x"));
    sh.record_recovery("src");
    expect(events).toHaveLength(0);
  });
});

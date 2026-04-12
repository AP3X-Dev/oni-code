import { describe, expect, it } from "vitest";
import { backoffDelay, withRetry, type RetryEvent } from "../src/retry.js";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../src/llm-driver.js";

const baseReq: DriverRequest = {
  system: "",
  messages: [{ id: "u", role: "user", content: "hi" }],
  tools: [],
  model: "mock",
  thinking: "off",
};

function driverThatThrows(n: number, message: string): LLMStreamDriver {
  let remaining = n;
  return {
    async *stream(): AsyncIterable<DriverEvent> {
      if (remaining > 0) {
        remaining -= 1;
        throw new Error(message);
      }
      yield { type: "text_delta", text: "ok" };
      yield { type: "stop", reason: "end_turn" };
    },
  };
}

async function collect(iter: AsyncIterable<DriverEvent>): Promise<DriverEvent[]> {
  const out: DriverEvent[] = [];
  for await (const e of iter) out.push(e);
  return out;
}

describe("backoffDelay", () => {
  it("returns values within the expected exponential window", () => {
    const d1 = backoffDelay(1, 100, 10_000);
    const d3 = backoffDelay(3, 100, 10_000);
    expect(d1).toBeGreaterThanOrEqual(100);
    expect(d1).toBeLessThanOrEqual(110);
    // Attempt 3 ~ 400ms + up to 10% jitter.
    expect(d3).toBeGreaterThanOrEqual(400);
    expect(d3).toBeLessThanOrEqual(440);
  });

  it("is capped at maxMs", () => {
    const d = backoffDelay(20, 100, 1000);
    expect(d).toBeLessThanOrEqual(1100);
  });
});

describe("withRetry", () => {
  it("retries transient errors and emits auto_retry_start/end events", async () => {
    const events: RetryEvent[] = [];
    const wrapped = withRetry(driverThatThrows(2, "ETIMEDOUT upstream"), {
      maxRetries: 3,
      baseDelayMs: 1,
      onEvent: (e) => events.push(e),
    });
    const out = await collect(wrapped.stream(baseReq));
    expect(out.find((e) => e.type === "text_delta")).toBeDefined();
    // Two retry cycles → 2x start + 2x end.
    expect(events.filter((e) => e.type === "auto_retry_start").length).toBe(2);
    expect(events.filter((e) => e.type === "auto_retry_end").length).toBe(2);
    expect(events[0]?.type).toBe("auto_retry_start");
  });

  it("does not retry non-transient errors", async () => {
    const events: RetryEvent[] = [];
    const wrapped = withRetry(driverThatThrows(1, "ValidationError: bad request"), {
      maxRetries: 5,
      baseDelayMs: 1,
      onEvent: (e) => events.push(e),
    });
    await expect(collect(wrapped.stream(baseReq))).rejects.toThrow(/ValidationError/);
    expect(events).toEqual([]);
  });

  it("gives up after maxRetries and rethrows", async () => {
    const wrapped = withRetry(driverThatThrows(10, "ETIMEDOUT"), {
      maxRetries: 2,
      baseDelayMs: 1,
    });
    await expect(collect(wrapped.stream(baseReq))).rejects.toThrow(/ETIMEDOUT/);
  });

  it("enabled:false is a pass-through", async () => {
    const events: RetryEvent[] = [];
    const wrapped = withRetry(driverThatThrows(1, "ETIMEDOUT"), {
      enabled: false,
      onEvent: (e) => events.push(e),
    });
    await expect(collect(wrapped.stream(baseReq))).rejects.toThrow(/ETIMEDOUT/);
    expect(events).toEqual([]);
  });

  it("custom shouldRetry predicate is honored", async () => {
    const events: RetryEvent[] = [];
    const wrapped = withRetry(driverThatThrows(1, "WeirdCustomError"), {
      maxRetries: 3,
      baseDelayMs: 1,
      shouldRetry: (err) => String((err as Error).message).includes("Weird"),
      onEvent: (e) => events.push(e),
    });
    const out = await collect(wrapped.stream(baseReq));
    expect(out.length).toBeGreaterThan(0);
    expect(events.length).toBe(2); // start + end
  });
});

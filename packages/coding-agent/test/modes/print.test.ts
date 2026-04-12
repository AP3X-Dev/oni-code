import { describe, expect, it } from "vitest";
import { OutputGuard } from "../../src/output-guard.js";
import { runPrintMode, translateEvent, type PregelStreamEvent } from "../../src/modes/print.js";

function makeCapture(): { sink: { write: (s: string) => boolean }; text: () => string; lines: () => string[] } {
  let buf = "";
  return {
    sink: { write: (s: string) => { buf += s; return true; } },
    text: () => buf,
    lines: () => buf.split("\n").filter(Boolean),
  };
}

function mockStream(events: PregelStreamEvent[]) {
  return {
    async *stream() {
      for (const e of events) yield e;
    },
  };
}

describe("translateEvent", () => {
  it("maps token → text_delta", () => {
    expect(translateEvent({ event: "token", token: "hi" })).toEqual({ type: "text_delta", text: "hi" });
  });

  it("maps custom → { type: name, ...data }", () => {
    expect(
      translateEvent({ event: "custom", name: "tool_start", data: { id: "t1", name: "bash" } }),
    ).toEqual({ type: "tool_start", id: "t1", name: "bash" });
  });

  it("ignores unrelated events", () => {
    expect(translateEvent({ event: "debug", node: "x" } as PregelStreamEvent)).toBeUndefined();
  });
});

describe("OutputGuard", () => {
  it("text mode writes the text field of text_delta only", () => {
    const cap = makeCapture();
    const g = new OutputGuard({ target: cap.sink, jsonLines: false });
    g.emit({ type: "text_delta", text: "hi " });
    g.emit({ type: "text_delta", text: "there" });
    g.emit({ type: "tool_start", name: "bash" }); // discarded in text mode
    g.close();
    expect(cap.text()).toBe("hi there");
  });

  it("json mode emits NDJSON lines", () => {
    const cap = makeCapture();
    const g = new OutputGuard({ target: cap.sink, jsonLines: true });
    g.emit({ type: "message_start" });
    g.emit({ type: "text_delta", text: "hi" });
    g.emit({ type: "message_end", stop_reason: "end_turn" });
    expect(cap.lines()).toEqual([
      JSON.stringify({ type: "message_start" }),
      JSON.stringify({ type: "text_delta", text: "hi" }),
      JSON.stringify({ type: "message_end", stop_reason: "end_turn" }),
    ]);
  });

  it("close() silences subsequent emits", () => {
    const cap = makeCapture();
    const g = new OutputGuard({ target: cap.sink, jsonLines: true });
    g.close();
    g.emit({ type: "text_delta", text: "x" });
    expect(cap.text()).toBe("");
  });
});

describe("runPrintMode", () => {
  it("text mode streams raw tokens", async () => {
    const cap = makeCapture();
    const compiled = mockStream([
      { event: "token", token: "hello " },
      { event: "token", token: "world" },
    ]);
    await runPrintMode({
      compiled: compiled as unknown as Parameters<typeof runPrintMode>[0]["compiled"],
      threadId: "t",
      initialMessage: "hi",
      format: "text",
      stdout: cap.sink,
    });
    expect(cap.text()).toBe("hello world");
  });

  it("json mode emits ordered NDJSON with message_start / message_end bookends", async () => {
    const cap = makeCapture();
    const compiled = mockStream([
      { event: "custom", name: "tool_start", data: { id: "t1", name: "bash", args: {} } },
      { event: "token", token: "ok" },
      { event: "custom", name: "tool_end", data: { id: "t1", name: "bash", is_error: false, result: "done" } },
    ]);
    await runPrintMode({
      compiled: compiled as unknown as Parameters<typeof runPrintMode>[0]["compiled"],
      threadId: "t",
      initialMessage: "hi",
      format: "json",
      stdout: cap.sink,
    });
    const lines = cap.lines().map((l) => JSON.parse(l));
    expect(lines[0]).toEqual({ type: "message_start" });
    expect(lines[1]).toMatchObject({ type: "tool_start", name: "bash" });
    expect(lines[2]).toEqual({ type: "text_delta", text: "ok" });
    expect(lines[3]).toMatchObject({ type: "tool_end", name: "bash", is_error: false });
    expect(lines[lines.length - 1]).toMatchObject({ type: "message_end", stop_reason: expect.any(String) });
  });

  it("json mode picks up stop_reason from a custom message_end event", async () => {
    const cap = makeCapture();
    const compiled = mockStream([
      { event: "custom", name: "message_end", data: { role: "assistant", stop_reason: "tool_use" } },
    ]);
    await runPrintMode({
      compiled: compiled as unknown as Parameters<typeof runPrintMode>[0]["compiled"],
      threadId: "t",
      initialMessage: "hi",
      format: "json",
      stdout: cap.sink,
    });
    const last = JSON.parse(cap.lines().pop() ?? "{}");
    expect(last.type).toBe("message_end");
    expect(last.stop_reason).toBe("tool_use");
  });
});

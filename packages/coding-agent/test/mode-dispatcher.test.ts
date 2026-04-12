import { describe, expect, it } from "vitest";
import { decideMode } from "../src/mode-dispatcher.js";
import { parseArgs } from "../src/cli-args.js";

function decide(argv: string[], tty: boolean) {
  return decideMode({ args: parseArgs(argv), stdoutIsTTY: tty });
}

describe("decideMode", () => {
  it("--mode rpc → rpc regardless of TTY", () => {
    expect(decide(["--mode", "rpc"], true).mode).toBe("rpc");
    expect(decide(["--mode", "rpc"], false).mode).toBe("rpc");
  });

  it("--mode json → print/json", () => {
    const d = decide(["--mode", "json"], true);
    expect(d.mode).toBe("print");
    expect(d.printFormat).toBe("json");
  });

  it("--mode text → print/text", () => {
    const d = decide(["--mode", "text"], true);
    expect(d.mode).toBe("print");
    expect(d.printFormat).toBe("text");
  });

  it("--print without --mode → print/text", () => {
    const d = decide(["-p", "hello"], true);
    expect(d.mode).toBe("print");
    expect(d.printFormat).toBe("text");
  });

  it("TTY stdout, no flags → interactive", () => {
    const d = decide(["hello"], true);
    expect(d.mode).toBe("interactive");
  });

  it("non-TTY stdout, no flags → print/text", () => {
    const d = decide(["hello"], false);
    expect(d.mode).toBe("print");
    expect(d.printFormat).toBe("text");
  });
});

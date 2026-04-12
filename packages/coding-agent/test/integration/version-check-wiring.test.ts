import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkVersionAndWarn } from "../../src/version-check.js";
import { resetConfigForTests } from "../../src/config.js";

function captureIO(): { stderr: () => string; write: (s: string) => void } {
  let err = "";
  return {
    stderr: () => err,
    write: (s: string) => void (err += s),
  };
}

describe("checkVersionAndWarn (Item #7 wiring helper)", () => {
  beforeEach(() => resetConfigForTests({}));
  afterEach(() => resetConfigForTests());

  it("writes a one-line notice when fetched latest differs from installed", async () => {
    const cap = captureIO();
    await checkVersionAndWarn({
      currentVersion: "0.1.0",
      stderr: { write: cap.write },
      fetch: async () => "0.2.0",
    });
    expect(cap.stderr()).toMatch(/newer version.*0\.2\.0/);
  });

  it("is silent when installed matches latest", async () => {
    const cap = captureIO();
    await checkVersionAndWarn({
      currentVersion: "0.1.0",
      stderr: { write: cap.write },
      fetch: async () => "0.1.0",
    });
    expect(cap.stderr()).toBe("");
  });

  it("is silent when ONI_OFFLINE=1 even with a fetcher", async () => {
    resetConfigForTests({ ONI_OFFLINE: "1" });
    const cap = captureIO();
    let fetcherCalled = false;
    await checkVersionAndWarn({
      currentVersion: "0.1.0",
      stderr: { write: cap.write },
      fetch: async () => {
        fetcherCalled = true;
        return "9.9.9";
      },
    });
    expect(cap.stderr()).toBe("");
    expect(fetcherCalled).toBe(false);
  });

  it("is silent when ONI_SKIP_VERSION_CHECK=1", async () => {
    resetConfigForTests({ ONI_SKIP_VERSION_CHECK: "1" });
    const cap = captureIO();
    await checkVersionAndWarn({
      currentVersion: "0.1.0",
      stderr: { write: cap.write },
      fetch: async () => "9.9.9",
    });
    expect(cap.stderr()).toBe("");
  });

  it("swallows fetcher errors without throwing", async () => {
    const cap = captureIO();
    await expect(
      checkVersionAndWarn({
        currentVersion: "0.1.0",
        stderr: { write: cap.write },
        fetch: async () => {
          throw new Error("network unreachable");
        },
      }),
    ).resolves.toBeUndefined();
    expect(cap.stderr()).toBe("");
  });

  it("enforces the 500ms default timeout — a slow fetcher does not delay startup", async () => {
    const cap = captureIO();
    const start = Date.now();
    await checkVersionAndWarn({
      currentVersion: "0.1.0",
      stderr: { write: cap.write },
      fetch: () => new Promise((resolve) => setTimeout(() => resolve("9.9.9"), 2000)),
      timeoutMs: 80,
    });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(500);
    expect(cap.stderr()).toBe("");
  });
});

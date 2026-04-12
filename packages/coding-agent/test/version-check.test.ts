import { describe, expect, it } from "vitest";
import { maybeCheckVersion } from "../src/version-check.js";

describe("maybeCheckVersion", () => {
  it("skips with reason 'offline' when ONI_OFFLINE is set", async () => {
    const r = await maybeCheckVersion("@oni.bot/coding-agent", {
      offline: true,
      fetch: async () => {
        throw new Error("fetch should not be called");
      },
    });
    expect(r).toEqual({ skipped: true, reason: "offline" });
  });

  it("skips with reason 'skip_flag' when ONI_SKIP_VERSION_CHECK is set", async () => {
    const r = await maybeCheckVersion("pkg", {
      offline: false,
      skipVersionCheck: true,
      fetch: async () => {
        throw new Error("fetch should not be called");
      },
    });
    expect(r).toEqual({ skipped: true, reason: "skip_flag" });
  });

  it("calls the fetcher when neither flag is set", async () => {
    const r = await maybeCheckVersion("pkg", {
      offline: false,
      skipVersionCheck: false,
      fetch: async (p) => {
        expect(p).toBe("pkg");
        return "1.2.3";
      },
    });
    expect(r).toEqual({ skipped: false, latest: "1.2.3" });
  });

  it("returns {skipped:false} with no latest when no fetcher is provided", async () => {
    const r = await maybeCheckVersion("pkg", { offline: false, skipVersionCheck: false });
    expect(r).toEqual({ skipped: false });
  });
});

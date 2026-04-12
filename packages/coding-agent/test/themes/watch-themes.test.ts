import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { join } from "node:path";

/**
 * Cross-platform watchThemes wiring test. Mocks chokidar via vi.mock so
 * the test doesn't depend on real file-system events — vitest's forked
 * worker pool on Windows otherwise drops them (see load.test.ts comment).
 *
 * What this guarantees:
 *   - watchThemes() awaits chokidar's `ready` event before resolving
 *   - add / change / unlink all trigger onChange with a fresh index
 *   - onChange reflects the on-disk contents at the time of the event
 *   - watcher.close() stops further event delivery
 */

type FakeWatcher = EventEmitter & {
  close: () => Promise<void>;
  fired: {
    ready: () => void;
    add: (path: string) => void;
    change: (path: string) => void;
    unlink: (path: string) => void;
  };
};

let currentFake: FakeWatcher | null = null;

vi.mock("chokidar", () => {
  return {
    default: {
      watch: (_paths: string[] | string, _opts: unknown) => {
        const emitter = new EventEmitter() as FakeWatcher;
        emitter.close = async () => {
          emitter.removeAllListeners();
        };
        emitter.fired = {
          ready: () => emitter.emit("ready"),
          add: (p: string) => emitter.emit("add", p),
          change: (p: string) => emitter.emit("change", p),
          unlink: (p: string) => emitter.emit("unlink", p),
        };
        currentFake = emitter;
        // Fire ready on next tick so `watchThemes` has a chance to attach
        // its `once("ready")` listener before we deliver it.
        setImmediate(() => emitter.emit("ready"));
        return emitter;
      },
    },
  };
});

// Import AFTER vi.mock so the mocked module is what `await import("chokidar")`
// resolves to inside watchThemes.
import { watchThemes, BUILTIN_THEMES, type ThemeIndex } from "../../src/themes/load.js";

async function temp(): Promise<{ root: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-watch-"));
  return { root, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("watchThemes (mocked chokidar)", () => {
  let t: Awaited<ReturnType<typeof temp>>;
  beforeEach(async () => {
    currentFake = null;
    t = await temp();
  });
  afterEach(async () => {
    if (currentFake) await currentFake.close();
    await t.clean();
  });

  it("resolves after chokidar fires `ready`, then forwards add events", async () => {
    const themesDir = join(t.root, "themes");
    await mkdir(themesDir, { recursive: true });

    let received: ThemeIndex | undefined;
    const watcher = await watchThemes({
      cwd: t.root,
      configRoot: t.root,
      debounceMs: 50,
      onChange: (idx) => { received = idx; },
    });
    expect(currentFake).not.toBeNull();

    // Disk side: create the file the fake watcher is going to "notify" us about.
    await writeFile(
      join(themesDir, "hotloaded.json"),
      JSON.stringify({ name: "hotloaded", colors: BUILTIN_THEMES.dark?.colors }),
    );

    // Drive the fake event.
    currentFake?.fired.add(join(themesDir, "hotloaded.json"));

    // watchThemes's trigger is async — spin the event loop until onChange
    // has fired (or a cap fires).
    const start = Date.now();
    while (Date.now() - start < 1000 && !received?.themes.has("hotloaded")) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(received?.themes.has("hotloaded")).toBe(true);
    expect(received?.themes.get("hotloaded")?.source).toBe("user");

    await watcher.close();
  });

  it("forwards change events (existing file edited on disk)", async () => {
    const themesDir = join(t.root, "themes");
    await mkdir(themesDir, { recursive: true });
    await writeFile(
      join(themesDir, "palette.json"),
      JSON.stringify({ name: "palette", colors: BUILTIN_THEMES.light?.colors }),
    );

    let calls = 0;
    const watcher = await watchThemes({
      cwd: t.root,
      configRoot: t.root,
      onChange: () => { calls += 1; },
    });

    currentFake?.fired.change(join(themesDir, "palette.json"));
    const start = Date.now();
    while (Date.now() - start < 1000 && calls === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(calls).toBeGreaterThanOrEqual(1);

    await watcher.close();
  });

  it("forwards unlink events (theme file deleted)", async () => {
    const themesDir = join(t.root, "themes");
    await mkdir(themesDir, { recursive: true });
    await writeFile(
      join(themesDir, "gone.json"),
      JSON.stringify({ name: "gone", colors: BUILTIN_THEMES.dark?.colors }),
    );

    let receivedAfterUnlink: ThemeIndex | undefined;
    const watcher = await watchThemes({
      cwd: t.root,
      configRoot: t.root,
      onChange: (idx) => { receivedAfterUnlink = idx; },
    });

    // Actually delete the file before firing the event so loadThemes reflects it.
    await rm(join(themesDir, "gone.json"));
    currentFake?.fired.unlink(join(themesDir, "gone.json"));

    const start = Date.now();
    while (Date.now() - start < 1000 && !receivedAfterUnlink) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(receivedAfterUnlink).toBeDefined();
    expect(receivedAfterUnlink?.themes.has("gone")).toBe(false);

    await watcher.close();
  });

  it("close() stops further onChange invocations", async () => {
    const themesDir = join(t.root, "themes");
    await mkdir(themesDir, { recursive: true });

    let calls = 0;
    const watcher = await watchThemes({
      cwd: t.root,
      configRoot: t.root,
      onChange: () => { calls += 1; },
    });

    await watcher.close();
    // After close, listeners should be gone; firing a synthetic event is a no-op.
    currentFake?.fired.add(join(themesDir, "new.json"));
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toBe(0);
  });
});

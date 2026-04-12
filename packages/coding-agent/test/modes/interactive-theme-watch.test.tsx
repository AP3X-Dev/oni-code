import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { App } from "../../src/modes/interactive/App.js";
import type { ThemeIndex, ThemeWatcher, WatchOptions } from "../../src/themes/load.js";

/**
 * Unit test for Item #6: App mounts `watchThemes()` on render and wires the
 * callback to its `onThemesChanged` prop. Pre-fix, `watchThemes` was exported
 * but had zero call sites — edits to `~/.oni/agent/themes/*.json` never
 * reached the running TUI.
 *
 * Per advisor-log Decision 28, real fs + chokidar + Ink timing is unreliable
 * on Windows / Vitest. Instead, an injected `watchFn` stub lets us drive the
 * onChange path synchronously and assert the wiring.
 */

const baseProps = {
  version: "0.1.0",
  model: "mock",
  thinking: "off" as const,
  cwd: "/t",
  sessionName: "s1",
  tokens: 0,
  messages: [],
  doubleEscapeAction: "tree" as const,
  slashCommands: ["help"],
};

describe("App — theme watcher wiring (Item #6)", () => {
  it("mounts watchFn on render and fires onThemesChanged when the watcher emits", async () => {
    const calls: ThemeIndex[] = [];
    let trigger: ((index: ThemeIndex) => void) | null = null;

    const watchFn = async (opts: WatchOptions): Promise<ThemeWatcher> => {
      trigger = opts.onChange;
      return { close: async () => {} };
    };

    render(
      <App
        {...baseProps}
        configRoot="/fake/cfg"
        onThemesChanged={(idx) => calls.push(idx)}
        watchFn={watchFn}
      />,
    );

    // The useEffect schedules the async watchFn — yield to the event loop.
    await new Promise((r) => setTimeout(r, 20));
    expect(trigger, "watchFn should have been called during mount").not.toBeNull();

    const fakeIndex: ThemeIndex = { themes: new Map(), errors: [] };
    trigger!(fakeIndex);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe(fakeIndex);
  });

  it("does not mount watchFn when themeWatchEnabled is false", async () => {
    let mounted = false;
    const watchFn = async (_opts: WatchOptions): Promise<ThemeWatcher> => {
      mounted = true;
      return { close: async () => {} };
    };

    render(
      <App
        {...baseProps}
        configRoot="/fake/cfg"
        onThemesChanged={() => {}}
        watchFn={watchFn}
        themeWatchEnabled={false}
      />,
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(mounted).toBe(false);
  });

  it("calls watcher.close on unmount", async () => {
    let closed = false;
    const watchFn = async (_opts: WatchOptions): Promise<ThemeWatcher> => {
      return {
        close: async () => {
          closed = true;
        },
      };
    };

    const { unmount } = render(
      <App {...baseProps} configRoot="/fake/cfg" watchFn={watchFn} />,
    );

    await new Promise((r) => setTimeout(r, 20));
    unmount();
    // useEffect cleanup schedules the async close — yield again.
    await new Promise((r) => setTimeout(r, 20));
    expect(closed).toBe(true);
  });
});

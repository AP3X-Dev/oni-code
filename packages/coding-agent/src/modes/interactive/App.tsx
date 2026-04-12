import React, { useEffect, useState } from "react";
import { Box, useInput, useApp } from "ink";
import { Header } from "./components/Header.js";
import { Footer } from "./components/Footer.js";
import { Chat } from "./components/Chat.js";
import { Editor } from "./components/Editor.js";
import type { ChatMessageProps } from "./components/ChatMessage.js";
import { watchThemes as defaultWatchThemes, type ThemeIndex, type ThemeWatcher, type WatchOptions } from "../../themes/load.js";
import type { ThinkingLevel } from "../../types.js";

export type AppProps = {
  version: string;
  model: string;
  thinking: ThinkingLevel;
  cwd: string;
  gitBranch?: string | undefined;
  sessionName: string;
  tokens: number;
  messages: readonly ChatMessageProps[];
  doubleEscapeAction: "tree" | "fork" | "none";
  slashCommands: readonly string[];
  /** Called when the user hits Enter with a non-empty buffer. */
  onSubmit?: (text: string) => void;
  /** Called when the Double-Escape action fires. */
  onDoubleEscape?: (action: "tree" | "fork" | "none") => void;
  /** Called when the Ctrl+C double-tap triggers exit. */
  onExit?: () => void;
  /**
   * Theme live-reload (Item #6). When `configRoot` (and optionally the App's
   * own `cwd`) is supplied and `themeWatchEnabled` is not explicitly false,
   * the App mounts `watchThemes()` via `useEffect` and invokes
   * `onThemesChanged` whenever a theme file on disk is added/changed/removed.
   */
  configRoot?: string;
  themeWatchEnabled?: boolean;
  onThemesChanged?: (index: ThemeIndex) => void;
  /** Test-only injection point; defaults to the real `watchThemes`. */
  watchFn?: (opts: WatchOptions) => Promise<ThemeWatcher>;
};

const CTRL_C_DOUBLE_TAP_MS = 500;

/**
 * Minimal Ink app skeleton for interactive mode. Wires keyboard handlers for
 * Ctrl+C (double-tap → exit), Escape (double-tap → settings.double_escape_action),
 * Enter (submit), and slash-autocomplete shown when the buffer starts with '/'.
 *
 * Full features (multiline editor history, external-editor integration, tree
 * picker, etc.) follow in G22a.
 */
export function App(props: AppProps): React.ReactElement {
  const { exit } = useApp();
  const [buffer, setBuffer] = useState("");
  const [cursor, setCursor] = useState(0);
  const [acIndex, setAcIndex] = useState(0);
  const [lastCtrlC, setLastCtrlC] = useState(0);
  const [lastEscape, setLastEscape] = useState(0);

  // Theme live-reload (Item #6). Mounts a chokidar-backed watcher that
  // reloads the theme index whenever `.oni/themes/*.json` changes.
  // `watchFn` defaults to the real `watchThemes`; tests inject a stub.
  useEffect(() => {
    if (props.themeWatchEnabled === false) return;
    if (!props.configRoot && !props.cwd) return;
    const fn = props.watchFn ?? defaultWatchThemes;
    let watcher: ThemeWatcher | null = null;
    let cancelled = false;
    fn({
      ...(props.cwd ? { cwd: props.cwd } : {}),
      ...(props.configRoot ? { configRoot: props.configRoot } : {}),
      onChange: (idx) => {
        if (cancelled) return;
        props.onThemesChanged?.(idx);
      },
    }).then((w) => {
      if (cancelled) {
        void w.close();
        return;
      }
      watcher = w;
    });
    return () => {
      cancelled = true;
      if (watcher) void watcher.close();
    };
    // Intentionally narrow deps — watcher lifecycle tied to configRoot/cwd
    // identity; re-subscribing every render would thrash chokidar.
  }, [props.configRoot, props.cwd, props.themeWatchEnabled]);

  const autocomplete = buffer.startsWith("/")
    ? props.slashCommands.filter((cmd) => cmd.startsWith(buffer.slice(1))).slice(0, 8)
    : [];

  useInput((input, key) => {
    // Ctrl+C double-tap → exit.
    if (key.ctrl && input === "c") {
      const now = Date.now();
      if (now - lastCtrlC < CTRL_C_DOUBLE_TAP_MS) {
        props.onExit?.();
        exit();
        return;
      }
      setLastCtrlC(now);
      setBuffer(""); // single tap clears the editor.
      setCursor(0);
      return;
    }

    // Escape double-tap → settings.double_escape_action.
    if (key.escape) {
      const now = Date.now();
      if (now - lastEscape < CTRL_C_DOUBLE_TAP_MS) {
        props.onDoubleEscape?.(props.doubleEscapeAction);
        setLastEscape(0);
        return;
      }
      setLastEscape(now);
      return;
    }

    // Enter → submit (Shift+Enter is multiline insert — deferred to G22a).
    if (key.return) {
      if (buffer.trim().length > 0) {
        props.onSubmit?.(buffer);
        setBuffer("");
        setCursor(0);
        setAcIndex(0);
      }
      return;
    }

    // Up/Down in autocomplete list.
    if (autocomplete.length > 0 && (key.upArrow || key.downArrow)) {
      setAcIndex((i) => {
        const next = key.upArrow ? i - 1 : i + 1;
        if (next < 0) return autocomplete.length - 1;
        if (next >= autocomplete.length) return 0;
        return next;
      });
      return;
    }

    // Tab → accept current autocomplete.
    if (key.tab && autocomplete.length > 0) {
      const picked = autocomplete[acIndex];
      if (picked) {
        setBuffer("/" + picked + " ");
        setCursor(picked.length + 2);
      }
      return;
    }

    // Backspace.
    if (key.backspace || key.delete) {
      if (cursor > 0) {
        setBuffer(buffer.slice(0, cursor - 1) + buffer.slice(cursor));
        setCursor(cursor - 1);
      }
      return;
    }

    // Arrow-left / arrow-right cursor movement.
    if (key.leftArrow) {
      setCursor(Math.max(0, cursor - 1));
      return;
    }
    if (key.rightArrow) {
      setCursor(Math.min(buffer.length, cursor + 1));
      return;
    }

    // Regular character input.
    if (input && !key.ctrl && !key.meta) {
      setBuffer(buffer.slice(0, cursor) + input + buffer.slice(cursor));
      setCursor(cursor + input.length);
    }
  });

  return (
    <Box flexDirection="column">
      <Header version={props.version} model={props.model} thinking={props.thinking} />
      <Chat messages={props.messages} />
      <Editor
        value={buffer}
        cursor={cursor}
        placeholder="type a message…  (/ for commands, Shift+Enter for newline)"
        autocomplete={autocomplete}
        autocompleteIndex={acIndex}
      />
      <Footer
        cwd={props.cwd}
        gitBranch={props.gitBranch}
        tokens={props.tokens}
        sessionName={props.sessionName}
      />
    </Box>
  );
}

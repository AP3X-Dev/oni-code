/**
 * Default keybinding map. Pi's actual registry is 60 ids (not "42" as PRP §13
 * states — see DESIGN_DOC §Research R1). We ship all 60.
 *
 * Key-combo strings use normalized form: modifier order `Ctrl+Shift+Alt+<key>`,
 * named keys like `Enter`, `Escape`, `Up`, `PageDown`, `Tab`. Multiple chords
 * per id are expressed as separate array entries.
 */

export type Binding = {
  id: string;
  keys: string[];
  description: string;
};

const IS_WINDOWS = process.platform === "win32";

/** IDs extensions MUST NOT override (PRP §13). */
export const RESERVED_IDS = new Set<string>([
  "app.interrupt",
  "app.clear",
  "app.exit",
  "app.suspend",
  "tui.input.submit",
  "tui.input.copy",
  "tui.select.confirm",
  "tui.select.cancel",
  "app.model.cycleForward",
  "app.model.cycleBackward",
  "app.model.select",
  "app.thinking.cycle",
  "app.thinking.toggle",
  "app.tools.expand",
  "app.editor.external",
  "app.message.followUp",
]);

export const DEFAULT_BINDINGS: readonly Binding[] = [
  // ---- tui.editor.* (21) ----
  { id: "tui.editor.cursorUp", keys: ["Up"], description: "Move cursor up" },
  { id: "tui.editor.cursorDown", keys: ["Down"], description: "Move cursor down" },
  { id: "tui.editor.cursorLeft", keys: ["Left", "Ctrl+B"], description: "Move cursor left" },
  { id: "tui.editor.cursorRight", keys: ["Right", "Ctrl+F"], description: "Move cursor right" },
  { id: "tui.editor.cursorWordLeft", keys: ["Alt+Left", "Ctrl+Left", "Alt+B"], description: "Move cursor word-left" },
  { id: "tui.editor.cursorWordRight", keys: ["Alt+Right", "Ctrl+Right", "Alt+F"], description: "Move cursor word-right" },
  { id: "tui.editor.cursorLineStart", keys: ["Home", "Ctrl+A"], description: "Move to line start" },
  { id: "tui.editor.cursorLineEnd", keys: ["End", "Ctrl+E"], description: "Move to line end" },
  { id: "tui.editor.jumpForward", keys: ["Ctrl+]"], description: "Jump forward to char" },
  { id: "tui.editor.jumpBackward", keys: ["Ctrl+Alt+]"], description: "Jump backward to char" },
  { id: "tui.editor.pageUp", keys: ["PageUp"], description: "Page up in editor" },
  { id: "tui.editor.pageDown", keys: ["PageDown"], description: "Page down in editor" },
  { id: "tui.editor.deleteCharBackward", keys: ["Backspace"], description: "Delete char backward" },
  { id: "tui.editor.deleteCharForward", keys: ["Delete", "Ctrl+D"], description: "Delete char forward" },
  { id: "tui.editor.deleteWordBackward", keys: ["Ctrl+W", "Alt+Backspace"], description: "Delete word backward" },
  { id: "tui.editor.deleteWordForward", keys: ["Alt+D", "Alt+Delete"], description: "Delete word forward" },
  { id: "tui.editor.deleteToLineStart", keys: ["Ctrl+U"], description: "Delete to line start" },
  { id: "tui.editor.deleteToLineEnd", keys: ["Ctrl+K"], description: "Delete to line end" },
  { id: "tui.editor.yank", keys: ["Ctrl+Y"], description: "Yank (paste kill-ring)" },
  { id: "tui.editor.yankPop", keys: ["Alt+Y"], description: "Cycle kill-ring after yank" },
  { id: "tui.editor.undo", keys: ["Ctrl+-"], description: "Undo last edit" },

  // ---- tui.input.* (4) ----
  { id: "tui.input.newLine", keys: ["Shift+Enter"], description: "Insert newline" },
  { id: "tui.input.submit", keys: ["Enter"], description: "Submit input" },
  { id: "tui.input.tab", keys: ["Tab"], description: "Tab / autocomplete" },
  { id: "tui.input.copy", keys: ["Ctrl+C"], description: "Copy selection" },

  // ---- tui.select.* (6) ----
  { id: "tui.select.up", keys: ["Up"], description: "Move selection up" },
  { id: "tui.select.down", keys: ["Down"], description: "Move selection down" },
  { id: "tui.select.pageUp", keys: ["PageUp"], description: "Selection page up" },
  { id: "tui.select.pageDown", keys: ["PageDown"], description: "Selection page down" },
  { id: "tui.select.confirm", keys: ["Enter"], description: "Confirm selection" },
  { id: "tui.select.cancel", keys: ["Escape", "Ctrl+C"], description: "Cancel selection" },

  // ---- app.* (29) ----
  { id: "app.interrupt", keys: ["Escape"], description: "Cancel/abort running op" },
  { id: "app.clear", keys: ["Ctrl+C"], description: "Clear editor" },
  { id: "app.exit", keys: ["Ctrl+D"], description: "Exit when editor empty" },
  { id: "app.suspend", keys: ["Ctrl+Z"], description: "Suspend to background" },
  { id: "app.thinking.cycle", keys: ["Shift+Tab"], description: "Cycle thinking level" },
  { id: "app.thinking.toggle", keys: ["Ctrl+T"], description: "Toggle thinking blocks" },
  { id: "app.model.cycleForward", keys: ["Ctrl+P"], description: "Cycle to next model" },
  { id: "app.model.cycleBackward", keys: ["Shift+Ctrl+P"], description: "Cycle to previous model" },
  { id: "app.model.select", keys: ["Ctrl+L"], description: "Open model selector" },
  { id: "app.tools.expand", keys: ["Ctrl+O"], description: "Toggle tool output" },
  { id: "app.editor.external", keys: ["Ctrl+G"], description: "Open external editor" },
  { id: "app.message.followUp", keys: ["Alt+Enter"], description: "Queue follow-up message" },
  { id: "app.message.dequeue", keys: ["Alt+Up"], description: "Restore queued messages" },
  {
    id: "app.clipboard.pasteImage",
    keys: IS_WINDOWS ? ["Alt+V"] : ["Ctrl+V"],
    description: "Paste image from clipboard",
  },
  { id: "app.session.new", keys: [], description: "Start new session" },
  { id: "app.session.tree", keys: [], description: "Open session tree" },
  { id: "app.session.fork", keys: [], description: "Fork current session" },
  { id: "app.session.resume", keys: [], description: "Resume a session" },
  { id: "app.session.toggleNamedFilter", keys: ["Ctrl+N"], description: "Toggle named-session filter" },
  { id: "app.session.togglePath", keys: ["Ctrl+P"], description: "Toggle session path display" },
  { id: "app.session.toggleSort", keys: ["Ctrl+S"], description: "Toggle session sort mode" },
  { id: "app.session.rename", keys: ["Ctrl+R"], description: "Rename session" },
  { id: "app.session.delete", keys: ["Ctrl+D"], description: "Delete session" },
  { id: "app.session.deleteNoninvasive", keys: ["Ctrl+Backspace"], description: "Delete session when query empty" },
  { id: "app.tree.foldOrUp", keys: ["Ctrl+Left", "Alt+Left"], description: "Fold branch or move up" },
  { id: "app.tree.unfoldOrDown", keys: ["Ctrl+Right", "Alt+Right"], description: "Unfold branch or move down" },
  { id: "app.tree.editLabel", keys: ["Shift+L"], description: "Edit tree node label" },
  { id: "app.tree.toggleLabelTimestamp", keys: ["Shift+T"], description: "Toggle tree label timestamps" },
  { id: "app.tree.expandOrCollapse", keys: ["Space"], description: "Expand or collapse a tree node" },
];

/**
 * Legacy-name migrations for back-compat with pi keybindings.json files that
 * predate the namespaced scheme. Keyed by old-flat-id, value is the current
 * namespaced id.
 */
export const LEGACY_NAME_MIGRATIONS: Record<string, string> = {
  cursorUp: "tui.editor.cursorUp",
  cursorDown: "tui.editor.cursorDown",
  cursorLeft: "tui.editor.cursorLeft",
  cursorRight: "tui.editor.cursorRight",
  lineStart: "tui.editor.cursorLineStart",
  lineEnd: "tui.editor.cursorLineEnd",
  wordLeft: "tui.editor.cursorWordLeft",
  wordRight: "tui.editor.cursorWordRight",
  deleteBack: "tui.editor.deleteCharBackward",
  deleteForward: "tui.editor.deleteCharForward",
  deleteWordBack: "tui.editor.deleteWordBackward",
  deleteWordForward: "tui.editor.deleteWordForward",
  deleteToLineStart: "tui.editor.deleteToLineStart",
  deleteToLineEnd: "tui.editor.deleteToLineEnd",
  yank: "tui.editor.yank",
  yankPop: "tui.editor.yankPop",
  undo: "tui.editor.undo",
  submit: "tui.input.submit",
  newLine: "tui.input.newLine",
  tab: "tui.input.tab",
  copy: "tui.input.copy",
  interrupt: "app.interrupt",
  clear: "app.clear",
  exit: "app.exit",
  suspend: "app.suspend",
  cycleModel: "app.model.cycleForward",
  cycleModelBack: "app.model.cycleBackward",
  selectModel: "app.model.select",
  cycleThinking: "app.thinking.cycle",
  toggleThinking: "app.thinking.toggle",
  expandTools: "app.tools.expand",
  externalEditor: "app.editor.external",
  followUp: "app.message.followUp",
  dequeueMessage: "app.message.dequeue",
};

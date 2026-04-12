import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { Header } from "../../src/modes/interactive/components/Header.js";
import { Footer } from "../../src/modes/interactive/components/Footer.js";
import { ChatMessage } from "../../src/modes/interactive/components/ChatMessage.js";
import { Chat } from "../../src/modes/interactive/components/Chat.js";
import { Editor } from "../../src/modes/interactive/components/Editor.js";
import { App } from "../../src/modes/interactive/App.js";

describe("Header", () => {
  it("renders version + model + thinking", () => {
    const { lastFrame } = render(<Header version="1.2.3" model="anthropic/claude-sonnet" thinking="medium" />);
    const out = lastFrame() ?? "";
    expect(out).toContain("oni");
    expect(out).toContain("1.2.3");
    expect(out).toContain("anthropic/claude-sonnet");
    expect(out).toContain("medium");
  });
});

describe("Footer", () => {
  it("shows session, cwd, git, tokens", () => {
    const { lastFrame } = render(
      <Footer cwd="/my/project" gitBranch="main" tokens={1234} sessionName="renaming files" />,
    );
    const out = lastFrame() ?? "";
    expect(out).toContain("renaming files");
    expect(out).toContain("/my/project");
    expect(out).toContain("git:main");
    expect(out).toContain("1234 tokens");
  });

  it("omits the git section when branch absent", () => {
    const { lastFrame } = render(<Footer cwd="/" tokens={0} sessionName="s" />);
    expect(lastFrame() ?? "").not.toContain("git:");
  });
});

describe("ChatMessage", () => {
  it("renders role label + content", () => {
    const { lastFrame } = render(<ChatMessage role="user" content="hello" />);
    const out = lastFrame() ?? "";
    expect(out).toContain("user");
    expect(out).toContain("hello");
  });

  it("shows the streaming indicator when isStreaming", () => {
    const { lastFrame } = render(<ChatMessage role="assistant" content="" isStreaming />);
    expect(lastFrame() ?? "").toContain("▌");
  });

  it("renders assistant content through the markdown renderer", () => {
    const { lastFrame } = render(
      <ChatMessage role="assistant" content="**bold** and *italic*" tty={false} />,
    );
    const out = lastFrame() ?? "";
    // Plain-mode renderer strips ** and * but keeps words.
    expect(out).toContain("bold");
    expect(out).toContain("italic");
    expect(out).not.toContain("**bold**");
  });

  it("collapsed tool message shows only the first line + indicator", () => {
    const multi = "first line\nsecond line\nthird line";
    const { lastFrame } = render(<ChatMessage role="tool" content={multi} collapsed />);
    const out = lastFrame() ?? "";
    expect(out).toContain("first line");
    expect(out).not.toContain("second line");
    expect(out).toContain("▶");
  });

  it("uncollapsed tool message shows all lines", () => {
    const multi = "first line\nsecond line";
    const { lastFrame } = render(<ChatMessage role="tool" content={multi} />);
    const out = lastFrame() ?? "";
    expect(out).toContain("first line");
    expect(out).toContain("second line");
    expect(out).not.toContain("▶");
  });
});

describe("Chat", () => {
  it("renders each message", () => {
    const { lastFrame } = render(
      <Chat
        messages={[
          { role: "user", content: "ping" },
          { role: "assistant", content: "pong" },
        ]}
      />,
    );
    const out = lastFrame() ?? "";
    expect(out).toContain("ping");
    expect(out).toContain("pong");
  });
});

describe("Editor", () => {
  it("shows placeholder when empty", () => {
    const { lastFrame } = render(<Editor value="" placeholder="type here" />);
    expect(lastFrame() ?? "").toContain("type here");
  });

  it("shows autocomplete list with highlight", () => {
    const { lastFrame } = render(
      <Editor value="/" autocomplete={["help", "quit"]} autocompleteIndex={1} />,
    );
    const out = lastFrame() ?? "";
    expect(out).toContain("help");
    expect(out).toContain("quit");
    expect(out).toContain("▶");
  });
});

describe("App", () => {
  const baseProps = {
    version: "0.1.0",
    model: "mock",
    thinking: "off" as const,
    cwd: "/t",
    sessionName: "s1",
    tokens: 0,
    messages: [],
    doubleEscapeAction: "tree" as const,
    slashCommands: ["help", "quit", "compact"],
  };

  it("renders all four regions", () => {
    const { lastFrame } = render(<App {...baseProps} messages={[{ role: "user", content: "hi" }]} />);
    const out = lastFrame() ?? "";
    expect(out).toContain("oni");
    expect(out).toContain("hi");
    expect(out).toContain("❯");
    expect(out).toContain("s1");
  });

  // Note: printable-key and multi-key-chord simulation through ink-testing-library's
  // PassThrough stdin is unreliable under Vitest's environment on Windows (the data
  // events fire but ink's key-parser needs specific terminal quirks that the stub
  // stdin doesn't reproduce). Those keyboard-input tests — types-characters,
  // submit-on-Enter, slash-autocomplete shown, Ctrl+C double-tap exit, Double-Escape
  // fires action — are deferred to G22a once we can drive a real stdin pipe (or
  // integration-test the app against a pty). See advisor-log Decision 28.
});

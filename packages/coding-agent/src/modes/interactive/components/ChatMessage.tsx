import React from "react";
import { Box, Text } from "ink";
import { renderMarkdown } from "../markdown.js";

export type ChatMessageRole = "user" | "assistant" | "tool" | "system";

export type ChatMessageProps = {
  role: ChatMessageRole;
  content: string;
  isStreaming?: boolean;
  /** Run assistant/user content through the markdown renderer (default true). */
  markdown?: boolean;
  /** Render a tool message collapsed (first line + "…"). Default false. */
  collapsed?: boolean;
  /** When TTY, markdown renders with ANSI colors. Default false. */
  tty?: boolean;
};

const LABELS: Record<ChatMessageRole, { label: string; color: string }> = {
  user: { label: "user", color: "cyan" },
  assistant: { label: "oni", color: "magenta" },
  tool: { label: "tool", color: "yellow" },
  system: { label: "sys", color: "gray" },
};

function renderBody(props: ChatMessageProps): string {
  if (props.collapsed && props.role === "tool") {
    const firstLine = props.content.split(/\r?\n/)[0] ?? "";
    const more = props.content.includes("\n") ? " …" : "";
    return firstLine + more;
  }
  if (props.markdown !== false && (props.role === "assistant" || props.role === "user")) {
    return renderMarkdown(props.content, { tty: Boolean(props.tty) });
  }
  return props.content;
}

export function ChatMessage(props: ChatMessageProps): React.ReactElement {
  const meta = LABELS[props.role];
  const body = renderBody(props);
  const isCollapsedTool = props.collapsed && props.role === "tool";
  return (
    <Box flexDirection="column" marginBottom={1} paddingX={1}>
      <Text color={meta.color} bold>
        {meta.label}
        {props.isStreaming ? " ▌" : ""}
        {isCollapsedTool ? " ▶" : ""}
      </Text>
      <Text>{body}</Text>
    </Box>
  );
}

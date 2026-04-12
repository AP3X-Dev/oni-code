import React from "react";
import { Box, Text } from "ink";

export type ChatMessageRole = "user" | "assistant" | "tool" | "system";

export type ChatMessageProps = {
  role: ChatMessageRole;
  content: string;
  isStreaming?: boolean;
};

const LABELS: Record<ChatMessageRole, { label: string; color: string }> = {
  user: { label: "user", color: "cyan" },
  assistant: { label: "oni", color: "magenta" },
  tool: { label: "tool", color: "yellow" },
  system: { label: "sys", color: "gray" },
};

export function ChatMessage({ role, content, isStreaming }: ChatMessageProps): React.ReactElement {
  const meta = LABELS[role];
  return (
    <Box flexDirection="column" marginBottom={1} paddingX={1}>
      <Text color={meta.color} bold>
        {meta.label}
        {isStreaming ? " ▌" : ""}
      </Text>
      <Text>{content}</Text>
    </Box>
  );
}

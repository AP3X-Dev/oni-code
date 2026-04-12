import React from "react";
import { Box } from "ink";
import { ChatMessage, type ChatMessageProps } from "./ChatMessage.js";

export type ChatProps = {
  messages: readonly ChatMessageProps[];
};

export function Chat({ messages }: ChatProps): React.ReactElement {
  return (
    <Box flexDirection="column" flexGrow={1}>
      {messages.map((m, i) => (
        <ChatMessage key={`${m.role}-${i}`} {...m} />
      ))}
    </Box>
  );
}

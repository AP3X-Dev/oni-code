import React from "react";
import { Box, Text } from "ink";

export type FooterProps = {
  cwd: string;
  gitBranch?: string | undefined;
  tokens: number;
  sessionName: string;
};

export function Footer({ cwd, gitBranch, tokens, sessionName }: FooterProps): React.ReactElement {
  return (
    <Box flexDirection="row" paddingX={1} borderStyle="single" borderTop borderBottom={false} borderLeft={false} borderRight={false}>
      <Text color="cyan">{sessionName}</Text>
      <Text> │ </Text>
      <Text color="gray">{cwd}</Text>
      {gitBranch ? (
        <Text color="green"> │ git:{gitBranch}</Text>
      ) : null}
      <Text> │ </Text>
      <Text color="yellow">{tokens} tokens</Text>
    </Box>
  );
}

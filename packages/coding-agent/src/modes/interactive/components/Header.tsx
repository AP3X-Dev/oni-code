import React from "react";
import { Box, Text } from "ink";
import type { ThinkingLevel } from "../../../types.js";

export type HeaderProps = {
  version: string;
  model: string;
  thinking: ThinkingLevel;
};

export function Header({ version, model, thinking }: HeaderProps): React.ReactElement {
  return (
    <Box flexDirection="row" paddingX={1}>
      <Text color="blueBright">oni</Text>
      <Text color="gray"> v{version} </Text>
      <Text> │ </Text>
      <Text color="magenta">{model}</Text>
      <Text> │ </Text>
      <Text color="yellow">thinking:{thinking}</Text>
    </Box>
  );
}

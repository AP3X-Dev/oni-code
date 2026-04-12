import React from "react";
import { Box, Text } from "ink";

export type EditorProps = {
  value: string;
  /** Index into value where the cursor sits (default: end). */
  cursor?: number;
  placeholder?: string;
  /** Visible autocomplete suggestions (e.g. slash commands, filenames). */
  autocomplete?: readonly string[];
  /** Highlighted autocomplete row. */
  autocompleteIndex?: number;
};

export function Editor({
  value,
  cursor,
  placeholder,
  autocomplete = [],
  autocompleteIndex = 0,
}: EditorProps): React.ReactElement {
  const cur = cursor ?? value.length;
  const before = value.slice(0, cur);
  const at = value.charAt(cur) || " ";
  const after = value.slice(cur + 1);
  const isEmpty = value.length === 0;
  return (
    <Box flexDirection="column" borderStyle="round" paddingX={1}>
      <Box flexDirection="row">
        <Text color="blueBright">❯ </Text>
        {isEmpty && placeholder ? (
          <Text color="gray">{placeholder}</Text>
        ) : (
          <Text>
            {before}
            <Text inverse>{at}</Text>
            {after}
          </Text>
        )}
      </Box>
      {autocomplete.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          {autocomplete.map((entry, i) => (
            <Text key={entry} color={i === autocompleteIndex ? "cyan" : "gray"} inverse={i === autocompleteIndex}>
              {i === autocompleteIndex ? "▶ " : "  "}
              {entry}
            </Text>
          ))}
        </Box>
      ) : null}
    </Box>
  );
}

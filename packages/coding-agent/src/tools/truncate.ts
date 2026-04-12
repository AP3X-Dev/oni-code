/**
 * Render a slice of lines as `cat -n` style line-numbered output.
 * `startLine` is 1-indexed and should match the 1-based line number in the
 * original file for the first element of `lines`.
 */
export function renderLineNumbered(lines: readonly string[], startLine: number): string {
  const lastLine = startLine + lines.length - 1;
  const width = Math.max(4, String(lastLine).length);
  return lines
    .map((line, idx) => {
      const n = startLine + idx;
      return `${String(n).padStart(width, " ")}\t${line}`;
    })
    .join("\n");
}

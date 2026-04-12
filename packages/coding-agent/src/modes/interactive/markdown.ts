/**
 * Minimal inline-markdown renderer for terminal output. Scope:
 *   - ATX headings (`# h1` through `###### h6`) → styled line
 *   - **bold** → chalk.bold
 *   - *italic* / _italic_ → chalk.italic
 *   - `inline code` → chalk.cyan
 *   - [text](url) → text (dim url)
 *   - Unordered lists (`- ` / `* `) → bullet-prefixed
 *   - Code fences (```) → inset with a vertical bar
 *
 * Uses chalk only when `tty: true`. Otherwise returns plain text.
 */

import { Chalk as ChalkCtor, type ChalkInstance } from "chalk";

export type RenderOptions = {
  tty?: boolean;
};

const plain: Partial<ChalkInstance> = {
  bold: ((s: string) => s) as ChalkInstance["bold"],
  italic: ((s: string) => s) as ChalkInstance["italic"],
  cyan: ((s: string) => s) as ChalkInstance["cyan"],
  dim: ((s: string) => s) as ChalkInstance["dim"],
  underline: ((s: string) => s) as ChalkInstance["underline"],
};

function getStyler(tty: boolean): ChalkInstance {
  if (!tty) return plain as unknown as ChalkInstance;
  return new ChalkCtor({ level: 3 });
}

const INLINE_BOLD = /\*\*([^*]+)\*\*/g;
const INLINE_ITALIC_STAR = /(^|[^*])\*([^*\n]+)\*/g;
const INLINE_ITALIC_UNDER = /(^|[^_])_([^_\n]+)_/g;
const INLINE_CODE = /`([^`]+)`/g;
const INLINE_LINK = /\[([^\]]+)\]\(([^)]+)\)/g;

function renderInline(line: string, c: ChalkInstance): string {
  let out = line;
  out = out.replace(INLINE_LINK, (_, text: string, url: string) => `${c.underline(text)} ${c.dim(`(${url})`)}`);
  out = out.replace(INLINE_CODE, (_, code: string) => c.cyan(code));
  out = out.replace(INLINE_BOLD, (_, body: string) => c.bold(body));
  out = out.replace(INLINE_ITALIC_STAR, (_, pre: string, body: string) => `${pre}${c.italic(body)}`);
  out = out.replace(INLINE_ITALIC_UNDER, (_, pre: string, body: string) => `${pre}${c.italic(body)}`);
  return out;
}

/**
 * Render `source` as plain-text-plus-ANSI. Output is suitable for feeding
 * directly to an Ink `<Text>` child or writing to a terminal.
 */
export function renderMarkdown(source: string, opts: RenderOptions = {}): string {
  const c = getStyler(Boolean(opts.tty));
  const lines = source.split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  const fenceBuffer: string[] = [];

  const flushFence = () => {
    if (fenceBuffer.length === 0) return;
    for (const fl of fenceBuffer) out.push(`${c.dim("│")} ${c.cyan(fl)}`);
    fenceBuffer.length = 0;
  };

  for (const raw of lines) {
    if (raw.startsWith("```")) {
      if (inFence) {
        flushFence();
        inFence = false;
      } else {
        inFence = true;
      }
      continue;
    }
    if (inFence) {
      fenceBuffer.push(raw);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(raw);
    if (heading) {
      const level = heading[1]!.length;
      const text = heading[2]!;
      out.push(c.bold(`${"#".repeat(level)} ${renderInline(text, c)}`));
      continue;
    }
    const bullet = /^([-*])\s+(.*)$/.exec(raw);
    if (bullet) {
      out.push(`${c.dim("•")} ${renderInline(bullet[2]!, c)}`);
      continue;
    }
    if (raw.trim().length === 0) {
      out.push("");
      continue;
    }
    out.push(renderInline(raw, c));
  }
  if (inFence) flushFence();
  return out.join("\n");
}

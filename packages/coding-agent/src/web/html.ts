/**
 * S16 — lightweight HTML → markdown converter. Regex-based, no DOM. Goal:
 * produce text + link structure that an LLM can read usefully, not pixel-
 * perfect fidelity. Strips `<script>`, `<style>`, `<noscript>`, `<nav>`,
 * `<aside>`, `<iframe>`; preserves headings, paragraphs, lists, links, code.
 */

export function htmlToMarkdown(html: string): string {
  let s = html;
  // Drop non-content blocks entirely.
  s = s.replace(
    /<(script|style|noscript|nav|aside|iframe|svg|canvas|picture)\b[\s\S]*?<\/\1>/gi,
    "",
  );
  // Drop HTML comments.
  s = s.replace(/<!--[\s\S]*?-->/g, "");
  // Headings.
  s = s.replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, (_m, inner) => `\n\n# ${stripTags(inner)}\n\n`);
  s = s.replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, (_m, inner) => `\n\n## ${stripTags(inner)}\n\n`);
  s = s.replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi, (_m, inner) => `\n\n### ${stripTags(inner)}\n\n`);
  s = s.replace(/<h4\b[^>]*>([\s\S]*?)<\/h4>/gi, (_m, inner) => `\n\n#### ${stripTags(inner)}\n\n`);
  s = s.replace(/<h5\b[^>]*>([\s\S]*?)<\/h5>/gi, (_m, inner) => `\n\n##### ${stripTags(inner)}\n\n`);
  s = s.replace(/<h6\b[^>]*>([\s\S]*?)<\/h6>/gi, (_m, inner) => `\n\n###### ${stripTags(inner)}\n\n`);
  // Anchors.
  s = s.replace(/<a\s+[^>]*href=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_m, d, sg, inner) => {
    const href = d ?? sg ?? "";
    const text = stripTags(inner).trim();
    return text ? `[${text}](${href})` : href;
  });
  // Code / pre.
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner) => `\n\n\`\`\`\n${stripTags(inner)}\n\`\`\`\n\n`);
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner) => "`" + stripTags(inner) + "`");
  // Lists.
  s = s.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner) => `- ${stripTags(inner).trim()}\n`);
  s = s.replace(/<\/?(ul|ol)\b[^>]*>/gi, "\n");
  // Paragraphs / breaks.
  s = s.replace(/<p\b[^>]*>([\s\S]*?)<\/p>/gi, (_m, inner) => `\n\n${stripTags(inner).trim()}\n\n`);
  s = s.replace(/<br\s*\/?\s*>/gi, "\n");
  // Strip remaining tags.
  s = stripTags(s);
  // HTML entities (common set).
  s = decodeEntities(s);
  // Collapse whitespace.
  s = s.replace(/\r\n/g, "\n").replace(/\t/g, "  ");
  s = s.replace(/\n{3,}/g, "\n\n");
  return s.trim();
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, "");
}

function decodeEntities(s: string): string {
  const map: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&apos;": "'",
    "&nbsp;": " ",
    "&#39;": "'",
  };
  return s
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/g, (m) => map[m] ?? m)
    .replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

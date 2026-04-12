/**
 * Minimal logging helpers — keeps stderr output consistent and scrubs
 * sensitive material before it ever reaches disk or a terminal.
 */

const BEARER_RE = /(Bearer\s+)([A-Za-z0-9\-._~+/=]{10,})/g;
const SK_RE = /\b(sk-[A-Za-z0-9_\-]{10,})\b/g;
const ANT_RE = /\b(sk-ant-[A-Za-z0-9_\-]{10,})\b/g;
const LONG_TOKEN_RE = /\b([A-Za-z0-9]{32,})\b/g;

/**
 * Replace likely-sensitive tokens with a masked placeholder. Applied to any
 * text that's about to hit stderr / log files. Not a security boundary —
 * attackers with log access can still infer secret length; use this to
 * avoid casual leakage, not as auth.
 */
export function redact(input: string): string {
  if (!input) return input;
  return input
    .replace(ANT_RE, "sk-ant-***")
    .replace(BEARER_RE, (_, p: string) => `${p}***`)
    .replace(SK_RE, "sk-***")
    .replace(LONG_TOKEN_RE, (match) => (match.length >= 32 ? "***" : match));
}

export type LogSink = { write: (s: string) => unknown };

/** Write a line to stderr-like sink with redaction applied. */
export function logRedacted(sink: LogSink, line: string): void {
  sink.write(redact(line));
}

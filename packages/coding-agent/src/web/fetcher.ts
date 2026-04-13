/**
 * S16 — WebFetch core. Native `fetch` wrapper with timeout, redirect-capped,
 * content-type routing, byte-bounded streaming, and text-conversion (HTML →
 * markdown). Returns `WebFetchResult` or throws `WebError`.
 */

import type { WebFetchResult, WebSettings } from "../types.js";
import { htmlToMarkdown } from "./html.js";

export class WebError extends Error {
  constructor(
    readonly code:
      | "EWEB_TIMEOUT"
      | "EWEB_HTTP"
      | "EWEB_BINARY_REFUSED"
      | "EWEB_DNS"
      | "EWEB_TOO_LARGE"
      | "EWEB_BLOCKED"
      | "EWEB_INVALID_ARG"
      | "EWEB_NETWORK",
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "WebError";
  }
}

export interface FetchOptions {
  timeout_ms?: number;
  max_bytes?: number;
  /**
   * Pluggable `fetch` — defaults to the global. Tests inject a custom
   * implementation or a local-server-bound fetch.
   */
  fetchImpl?: typeof fetch;
}

const BINARY_PREFIXES = [
  "image/",
  "audio/",
  "video/",
  "font/",
  "application/octet-stream",
  "application/pdf",
  "application/zip",
  "application/x-tar",
  "application/x-gzip",
];

function isBinaryContentType(ct: string): boolean {
  const lower = ct.toLowerCase();
  return BINARY_PREFIXES.some((p) => lower.startsWith(p));
}

function truncate(body: string, maxBytes: number): { content: string; truncated: boolean } {
  const buf = Buffer.from(body, "utf8");
  if (buf.length <= maxBytes) return { content: body, truncated: false };
  // Cut at nearest paragraph / sentence boundary within the last 20% of the cap.
  const raw = buf.slice(0, maxBytes).toString("utf8");
  const tail = raw.slice(Math.floor(maxBytes * 0.8));
  const boundaryIdx = Math.max(
    tail.lastIndexOf("\n\n"),
    tail.lastIndexOf(". "),
    tail.lastIndexOf("! "),
    tail.lastIndexOf("? "),
  );
  let cut = raw;
  if (boundaryIdx > 0) {
    cut = raw.slice(0, Math.floor(maxBytes * 0.8) + boundaryIdx);
  }
  return {
    content: `${cut.trimEnd()}\n\n…[truncated at ${maxBytes} bytes]`,
    truncated: true,
  };
}

export function validateScheme(url: string, allowed: string[]): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new WebError("EWEB_INVALID_ARG", `malformed URL: ${url}`);
  }
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  if (!allowed.includes(scheme)) {
    throw new WebError(
      "EWEB_BLOCKED",
      `scheme '${scheme}' not in allowed_schemes [${allowed.join(", ")}]`,
    );
  }
}

export async function fetchUrl(
  url: string,
  settings: WebSettings,
  opts: FetchOptions = {},
): Promise<WebFetchResult> {
  if (!url || typeof url !== "string") {
    throw new WebError("EWEB_INVALID_ARG", '"url" is required');
  }
  validateScheme(url, settings.allowed_schemes);

  const timeoutMs = Math.min(
    opts.timeout_ms ?? settings.default_fetch_timeout_ms,
    settings.hard_fetch_timeout_ms,
  );
  const maxBytes = Math.min(
    opts.max_bytes ?? settings.default_max_bytes,
    settings.hard_max_bytes,
  );
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (!fetchImpl) throw new WebError("EWEB_NETWORK", "global fetch() is not available");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let resp: Response;
  try {
    resp = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      headers: { "user-agent": settings.user_agent, accept: "*/*" },
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    const msg = (e as Error).message ?? String(e);
    if ((e as Error).name === "AbortError") {
      throw new WebError("EWEB_TIMEOUT", `fetch timed out after ${timeoutMs}ms: ${url}`);
    }
    if (/ENOTFOUND|EAI_AGAIN/.test(msg)) {
      throw new WebError("EWEB_DNS", msg);
    }
    throw new WebError("EWEB_NETWORK", msg);
  }
  clearTimeout(timer);

  if (!resp.ok) {
    throw new WebError("EWEB_HTTP", `${resp.status} ${resp.statusText} for ${url}`, {
      status: resp.status,
    });
  }

  const contentType = resp.headers.get("content-type") ?? "";
  if (isBinaryContentType(contentType)) {
    throw new WebError("EWEB_BINARY_REFUSED", `refusing binary content-type: ${contentType}`);
  }

  // Stream-read with hard cap.
  const reader = resp.body?.getReader();
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  if (reader) {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        bytes += value.byteLength;
        if (bytes > settings.hard_max_bytes) {
          try {
            await reader.cancel();
          } catch {
            /* */
          }
          throw new WebError(
            "EWEB_TOO_LARGE",
            `body exceeds hard_max_bytes (${settings.hard_max_bytes})`,
          );
        }
        chunks.push(value);
      }
    }
  }
  const raw = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");

  let content: string;
  if (contentType.includes("application/json")) {
    try {
      content = JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      content = raw;
    }
  } else if (contentType.includes("text/html")) {
    content = htmlToMarkdown(raw);
  } else {
    content = raw;
  }
  const trimmed = truncate(content, maxBytes);
  return {
    content: trimmed.content,
    status: resp.status,
    final_url: resp.url,
    content_type: contentType,
    truncated: trimmed.truncated,
    bytes_read: bytes,
  };
}

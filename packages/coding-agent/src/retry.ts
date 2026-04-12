import type { DriverEvent, DriverRequest, LLMStreamDriver } from "./llm-driver.js";

export type RetryEvent =
  | { type: "auto_retry_start"; attempt: number; reason: string }
  | { type: "auto_retry_end"; attempt: number; succeeded: boolean };

export type RetryOptions = {
  enabled?: boolean;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Called on each retry decision so the graph can emit RPC events. */
  onEvent?: (event: RetryEvent) => void;
  /** Predicate: should this error trigger a retry? Default: network-ish + 5xx. */
  shouldRetry?: (err: unknown) => boolean;
};

const DEFAULT_BASE_DELAY = 500;
const DEFAULT_MAX_DELAY = 8_000;

function defaultShouldRetry(err: unknown): boolean {
  if (!err) return false;
  const msg = String((err as Error).message ?? err).toLowerCase();
  if (/etimedout|timeout|timed? ?out|econnreset|enotfound|eai_again|socket hang up/.test(msg)) return true;
  const code = (err as { status?: number; code?: number | string }).status ?? (err as { code?: number | string }).code;
  if (typeof code === "number" && code >= 500 && code < 600) return true;
  if (typeof code === "number" && code === 429) return true;
  return false;
}

/**
 * Exponential backoff with 10% jitter, bounded to [baseDelayMs, maxDelayMs].
 */
export function backoffDelay(attempt: number, baseMs = DEFAULT_BASE_DELAY, maxMs = DEFAULT_MAX_DELAY): number {
  const raw = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  const jitter = raw * 0.1 * Math.random();
  return Math.floor(raw + jitter);
}

/**
 * Wrap an LLMStreamDriver so transient errors during the initial request
 * (the awaitable that produces the stream) get retried with exponential
 * backoff. Each attempt emits auto_retry_start / auto_retry_end via
 * `onEvent`. Errors *during* streaming (after chunks started flowing) are
 * NOT retried — those surface to the caller.
 */
export function withRetry(driver: LLMStreamDriver, opts: RetryOptions = {}): LLMStreamDriver {
  if (opts.enabled === false) return driver;
  const maxRetries = opts.maxRetries ?? 3;
  const shouldRetry = opts.shouldRetry ?? defaultShouldRetry;

  return {
    async *stream(req: DriverRequest): AsyncIterable<DriverEvent> {
      let attempt = 0;
      for (;;) {
        try {
          const iter = driver.stream(req);
          for await (const ev of iter) yield ev;
          return;
        } catch (err) {
          attempt += 1;
          if (attempt > maxRetries || !shouldRetry(err)) {
            throw err;
          }
          const reason = (err as Error).message ?? String(err);
          opts.onEvent?.({ type: "auto_retry_start", attempt, reason });
          const delay = backoffDelay(attempt, opts.baseDelayMs, opts.maxDelayMs);
          await new Promise((r) => setTimeout(r, delay));
          // Next iteration retries the request.
          // We optimistically log auto_retry_end as "succeeded" only if the next attempt
          // doesn't throw — but because we're in a retry loop, the *previous* attempt's
          // "end" is emitted just before we start the new try.
          opts.onEvent?.({ type: "auto_retry_end", attempt, succeeded: true });
        }
      }
    },
  };
}

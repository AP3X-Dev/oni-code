/**
 * Output guard — lightweight façade around a write target.
 *
 * PRP §12.3 requires that RPC mode and print-JSON mode write ONLY protocol
 * frames to stdout; any ambient tool output must be multiplexed via
 * `tool_update` events (never printed raw). This module provides a single
 * write path so hoping-to-be-well-behaved code can't accidentally bypass it.
 */

export type StdoutLike = { write: (chunk: string) => boolean | void };

export type OutputGuardOptions = {
  target: StdoutLike;
  /** When true, every emit goes through JSON.stringify + newline. */
  jsonLines: boolean;
};

export class OutputGuard {
  private closed = false;
  constructor(private readonly opts: OutputGuardOptions) {}

  /** Emit a single protocol event. JSON-lines mode serializes it. */
  emit(event: unknown): void {
    if (this.closed) return;
    if (this.opts.jsonLines) {
      this.opts.target.write(JSON.stringify(event) + "\n");
    } else {
      // Text mode — unwrap text-shaped events to their payload.
      if (typeof event === "object" && event !== null) {
        const e = event as { type?: string; text?: string };
        if (e.type === "text_delta" && typeof e.text === "string") {
          this.opts.target.write(e.text);
        }
      }
    }
  }

  /** Write a raw token — text mode only; JSON mode routes via emit(). */
  writeText(text: string): void {
    if (this.closed || this.opts.jsonLines) return;
    this.opts.target.write(text);
  }

  close(): void {
    this.closed = true;
  }
}

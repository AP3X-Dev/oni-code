/**
 * S14 — Scratchpad. Size-capped in-memory sibling-shared key/value store,
 * one instance per `coordinator_id`. Lives on the parent AgentRuntime and
 * is resolved by worker tool handlers via `metadata.coordinator_id`.
 *
 * Reads always succeed; writes/appends enforce `max_bytes` + `max_keys`
 * caps and throw {@link ScratchpadError} on overflow with zero side-effect
 * on state.
 */

export class ScratchpadError extends Error {
  constructor(
    public readonly code:
      | "ESCRATCHPAD_OVERFLOW"
      | "ESCRATCHPAD_KEY_LIMIT"
      | "ESCRATCHPAD_INVALID_KEY",
    message: string,
  ) {
    super(message);
    this.name = "ScratchpadError";
  }
}

export interface ScratchpadOptions {
  coordinator_id: string;
  max_bytes: number;
  max_keys: number;
}

export class Scratchpad {
  readonly coordinator_id: string;
  readonly max_bytes: number;
  readonly max_keys: number;
  private data: Map<string, string> = new Map();
  private bytesAccum = 0;

  constructor(opts: ScratchpadOptions) {
    this.coordinator_id = opts.coordinator_id;
    this.max_bytes = opts.max_bytes;
    this.max_keys = opts.max_keys;
  }

  private static byteLen(s: string): number {
    // utf-8 byte length; Node supports Buffer but we use TextEncoder to stay
    // isomorphic for tests without pulling buffer.
    return new TextEncoder().encode(s).length;
  }

  private checkKey(key: string): void {
    if (typeof key !== "string" || key.length === 0) {
      throw new ScratchpadError(
        "ESCRATCHPAD_INVALID_KEY",
        "ESCRATCHPAD_INVALID_KEY: key must be a non-empty string",
      );
    }
  }

  /** Read full snapshot (no key) or a specific key. Snapshot is a shallow copy. */
  read(): Record<string, string>;
  read(key: string): string | undefined;
  read(key?: string): string | Record<string, string> | undefined {
    if (key === undefined) {
      const out: Record<string, string> = {};
      for (const [k, v] of this.data.entries()) out[k] = v;
      return out;
    }
    return this.data.get(key);
  }

  /**
   * Overwrite a key. Throws {@link ScratchpadError} on overflow; state is
   * unchanged on error.
   */
  write(key: string, value: string): void {
    this.checkKey(key);
    const existing = this.data.get(key);
    const existingBytes = existing === undefined
      ? 0
      : Scratchpad.byteLen(key) + Scratchpad.byteLen(existing);
    const newBytes = Scratchpad.byteLen(key) + Scratchpad.byteLen(value);
    const projected = this.bytesAccum - existingBytes + newBytes;
    if (existing === undefined && this.data.size >= this.max_keys) {
      throw new ScratchpadError(
        "ESCRATCHPAD_KEY_LIMIT",
        `ESCRATCHPAD_KEY_LIMIT: cannot add key "${key}"; ${this.data.size}/${this.max_keys} keys in use`,
      );
    }
    if (projected > this.max_bytes) {
      throw new ScratchpadError(
        "ESCRATCHPAD_OVERFLOW",
        `ESCRATCHPAD_OVERFLOW: write would use ${projected} bytes (cap ${this.max_bytes})`,
      );
    }
    this.data.set(key, value);
    this.bytesAccum = projected;
  }

  /** Append (or create). Overflow-safe: projects new size before mutating. */
  append(key: string, value: string): void {
    this.checkKey(key);
    const existing = this.data.get(key) ?? "";
    // Reuse write() so overflow semantics are identical.
    this.write(key, existing + value);
  }

  /** Delete key. Returns true if key existed. */
  delete(key: string): boolean {
    this.checkKey(key);
    const existing = this.data.get(key);
    if (existing === undefined) return false;
    this.bytesAccum -= Scratchpad.byteLen(key) + Scratchpad.byteLen(existing);
    if (this.bytesAccum < 0) this.bytesAccum = 0;
    this.data.delete(key);
    return true;
  }

  snapshot(): Record<string, string> {
    return this.read();
  }

  size(): { keys: number; bytes: number } {
    return { keys: this.data.size, bytes: this.bytesAccum };
  }
}

import { createHash } from "node:crypto";

/**
 * Divergence detector (S01). Flags when the agent is emitting the same
 * `(tool, args)` call repeatedly within a sliding window. Pure — owns no
 * references to the graph, state, or runtime. The runtime constructs one
 * instance per AgentRuntime; the graph's tool-executor calls `observe` on
 * the head of `pending_tools` and halts the turn when `repeated === true`.
 *
 * Reference: ported conceptually from `Downloads/oni-code/src/loop-detector.ts`
 * (window+hash semantics and read-only exemption). All identifiers are our
 * own; no author-invented names carry over.
 */

export interface LoopDetectorOpts {
  /** Sliding window length in hashes. */
  windowSize: number;
  /** Identical-hash count inside the window that trips `repeated`. */
  repeatThreshold: number;
  /** Tools whose repetition is safe (exempt from detection). */
  readOnlyTools: ReadonlySet<string>;
}

export interface LoopObservation {
  repeated: boolean;
  hash: string;
}

export interface LoopDetector {
  /**
   * Record a tool invocation and return whether this invocation crosses the
   * repeat threshold within the current window. Read-only tools are exempt:
   * they return `{repeated: false}` and are NOT pushed to the window.
   */
  observe(tool: string, args: unknown): LoopObservation;
  /** Clear the window. Called at turn-start and on thread rebind. */
  reset(): void;
}

/**
 * JSON serializer that sorts object keys recursively so
 * `{a:1,b:2}` and `{b:2,a:1}` hash identically. Arrays preserve order.
 * Inlined here to avoid a new runtime dep (PRP NFR-3).
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((v) => stableStringify(v)).join(",") + "]";
  }
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`);
  return "{" + entries.join(",") + "}";
}

function hashCall(tool: string, args: unknown): string {
  const payload = stableStringify({ tool, args });
  return createHash("sha256").update(payload).digest("hex");
}

export function createLoopDetector(opts: LoopDetectorOpts): LoopDetector {
  if (opts.windowSize <= 0) {
    throw new Error("createLoopDetector: windowSize must be > 0");
  }
  if (opts.repeatThreshold <= 0) {
    throw new Error("createLoopDetector: repeatThreshold must be > 0");
  }

  // Rotating array. `head` points to the next write slot. `filled` counts
  // currently-occupied slots (bounded by windowSize).
  const window: Array<string | undefined> = new Array(opts.windowSize).fill(undefined);
  let head = 0;
  let filled = 0;

  return {
    observe(tool, args) {
      const hash = hashCall(tool, args);
      if (opts.readOnlyTools.has(tool)) {
        // Read-only tools are safe to repeat — don't pollute the window.
        return { repeated: false, hash };
      }
      // Count existing occurrences of this hash in the window BEFORE pushing.
      let count = 0;
      for (let i = 0; i < filled; i++) {
        if (window[i] === hash) count++;
      }
      const repeated = count + 1 >= opts.repeatThreshold;
      window[head] = hash;
      head = (head + 1) % opts.windowSize;
      if (filled < opts.windowSize) filled++;
      return { repeated, hash };
    },
    reset() {
      for (let i = 0; i < window.length; i++) window[i] = undefined;
      head = 0;
      filled = 0;
    },
  };
}

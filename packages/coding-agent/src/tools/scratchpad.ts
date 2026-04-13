/**
 * S14 — Scratchpad tool handlers: ScratchpadRead / Write / Append / Delete.
 *
 * Workers invoke these to coordinate via the parent-held Scratchpad. The
 * coordinator_id is resolved at invocation time from the calling worker's
 * metadata; deps.resolveCoordinatorId returns that id (or null). The
 * scratchpad itself lives on the parent runtime — deps.resolveScratchpad
 * is a late-bound getter. Write/Append/Delete are additionally gated by
 * `settings.coordinator.allow_worker_scratchpad_write`.
 */

import type { Scratchpad } from "../subagent/scratchpad.js";
import type { CoreToolResult } from "./read.js";

export type ScratchpadToolDeps = {
  /** Current worker's coordinator_id (resolved from metadata). `null` if no coordinator context. */
  resolveCoordinatorId: () => string | null;
  /** Lookup the parent-held Scratchpad for a given coordinator_id. */
  resolveScratchpad: (coordinator_id: string) => Scratchpad | null;
  /** `settings.coordinator.allow_worker_scratchpad_write`. */
  allowWorkerWrite: () => boolean;
  /** Optional: emit `scratchpad_written` on successful write/append. */
  emit?: (event: { type: string } & Record<string, unknown>) => void;
};

function err(tool: string, e: unknown): CoreToolResult {
  const msg = (e as Error).message ?? String(e);
  return {
    tool_name: tool,
    success: false,
    output: msg,
    error: msg,
    class: "recoverable",
  };
}

function resolveOrErr(
  deps: ScratchpadToolDeps,
  tool: string,
): { ok: true; sp: Scratchpad } | { ok: false; result: CoreToolResult } {
  const id = deps.resolveCoordinatorId();
  if (!id) {
    return {
      ok: false,
      result: err(
        tool,
        new Error(
          "ESCRATCHPAD_NO_COORDINATOR: worker lacks metadata.coordinator_id; scratchpad is coordinator-scoped",
        ),
      ),
    };
  }
  const sp = deps.resolveScratchpad(id);
  if (!sp) {
    return {
      ok: false,
      result: err(
        tool,
        new Error(
          `ESCRATCHPAD_NO_COORDINATOR: no scratchpad for coordinator_id "${id}"`,
        ),
      ),
    };
  }
  return { ok: true, sp };
}

function denyWrite(tool: string): CoreToolResult {
  return err(
    tool,
    new Error(
      "ESCRATCHPAD_WRITE_DENIED: settings.coordinator.allow_worker_scratchpad_write is false",
    ),
  );
}

export const SCRATCHPAD_READ_PARAMETERS = {
  type: "object" as const,
  properties: {
    key: {
      type: "string",
      description:
        "Key to read. When omitted, returns the full snapshot as a JSON object.",
    },
  },
  additionalProperties: false,
};

export const SCRATCHPAD_WRITE_PARAMETERS = {
  type: "object" as const,
  properties: {
    key: { type: "string" },
    value: { type: "string" },
  },
  required: ["key", "value"],
  additionalProperties: false,
};

export const SCRATCHPAD_APPEND_PARAMETERS = SCRATCHPAD_WRITE_PARAMETERS;

export const SCRATCHPAD_DELETE_PARAMETERS = {
  type: "object" as const,
  properties: {
    key: { type: "string" },
  },
  required: ["key"],
  additionalProperties: false,
};

export function makeScratchpadReadTool(deps: ScratchpadToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const r = resolveOrErr(deps, "ScratchpadRead");
    if (!r.ok) return r.result;
    const key = typeof args.key === "string" ? args.key : undefined;
    if (key === undefined) {
      const snap = r.sp.snapshot();
      return {
        tool_name: "ScratchpadRead",
        success: true,
        output: JSON.stringify(snap),
        class: "ok",
      };
    }
    const value = r.sp.read(key);
    return {
      tool_name: "ScratchpadRead",
      success: true,
      output: `${key}=${String(value)}`,
      class: "ok",
    };
  };
}

export function makeScratchpadWriteTool(deps: ScratchpadToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    if (!deps.allowWorkerWrite()) return denyWrite("ScratchpadWrite");
    const r = resolveOrErr(deps, "ScratchpadWrite");
    if (!r.ok) return r.result;
    const key = typeof args.key === "string" ? args.key : "";
    const value = typeof args.value === "string" ? args.value : "";
    if (!key) return err("ScratchpadWrite", new Error('EINVALID_ARG: "key" is required'));
    try {
      r.sp.write(key, value);
      deps.emit?.({
        type: "scratchpad_written",
        coordinator_id: r.sp.coordinator_id,
        key,
        bytes: r.sp.size().bytes,
        op: "write",
      });
      return {
        tool_name: "ScratchpadWrite",
        success: true,
        output: `wrote ${value.length} chars to "${key}"`,
        class: "ok",
      };
    } catch (e) {
      return err("ScratchpadWrite", e);
    }
  };
}

export function makeScratchpadAppendTool(deps: ScratchpadToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    if (!deps.allowWorkerWrite()) return denyWrite("ScratchpadAppend");
    const r = resolveOrErr(deps, "ScratchpadAppend");
    if (!r.ok) return r.result;
    const key = typeof args.key === "string" ? args.key : "";
    const value = typeof args.value === "string" ? args.value : "";
    if (!key) return err("ScratchpadAppend", new Error('EINVALID_ARG: "key" is required'));
    try {
      r.sp.append(key, value);
      deps.emit?.({
        type: "scratchpad_written",
        coordinator_id: r.sp.coordinator_id,
        key,
        bytes: r.sp.size().bytes,
        op: "append",
      });
      return {
        tool_name: "ScratchpadAppend",
        success: true,
        output: `appended ${value.length} chars to "${key}"`,
        class: "ok",
      };
    } catch (e) {
      return err("ScratchpadAppend", e);
    }
  };
}

export function makeScratchpadDeleteTool(deps: ScratchpadToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    if (!deps.allowWorkerWrite()) return denyWrite("ScratchpadDelete");
    const r = resolveOrErr(deps, "ScratchpadDelete");
    if (!r.ok) return r.result;
    const key = typeof args.key === "string" ? args.key : "";
    if (!key) return err("ScratchpadDelete", new Error('EINVALID_ARG: "key" is required'));
    const existed = r.sp.delete(key);
    return {
      tool_name: "ScratchpadDelete",
      success: true,
      output: existed ? `deleted "${key}"` : `"${key}" did not exist`,
      class: "ok",
    };
  };
}

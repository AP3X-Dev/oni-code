import type { NodeFn } from "@oni.bot/core";
import { getStreamWriter } from "@oni.bot/core";
import { toolMessage } from "@oni.bot/core/messages";
import type { CodingAgentState } from "../state.js";
import type { ToolHost } from "../tool-host.js";

export type ToolExecutorDeps = {
  toolHost: ToolHost;
  signal?: AbortSignal;
};

/**
 * Pop pending_tools[0], dispatch it via the ToolHost's handler map, and
 * append a toolMessage with the result. Emits tool_start/tool_end structured
 * events on the stream writer. The handler is trusted to never throw (tool
 * error contract, PRP §4); anything it does throw becomes a structured
 * error message.
 */
export function makeToolExecutorNode(deps: ToolExecutorDeps): NodeFn<CodingAgentState> {
  return async (state) => {
    const [head, ...rest] = state.pending_tools;
    if (!head) return {};

    const writer = getStreamWriter();
    const handler = deps.toolHost.getHandler(head.name);
    writer?.emit?.("tool_start", { id: head.id, name: head.name, args: head.args });

    let resultContent: string;
    let isError = false;
    if (!handler) {
      resultContent = JSON.stringify({ error: `tool not found: ${head.name}`, error_code: "ETOOL_NOT_FOUND" });
      isError = true;
    } else {
      try {
        const out = await handler(head.args, state as unknown as Record<string, unknown>);
        resultContent = out.success ? out.output : JSON.stringify({ error: out.error ?? "tool error" });
        isError = !out.success;
      } catch (e) {
        resultContent = JSON.stringify({ error: (e as Error).message ?? String(e), error_code: "ETOOL_THROW" });
        isError = true;
      }
    }

    writer?.emit?.("tool_end", { id: head.id, name: head.name, is_error: isError, result: resultContent });

    return {
      messages: [toolMessage(resultContent, head.id)],
      pending_tools: rest,
    };
  };
}

import type { NodeFn } from "@oni.bot/core";
import { interrupt } from "@oni.bot/core/hitl";
import { humanMessage } from "@oni.bot/core/messages";
import type { CodingAgentState } from "../state.js";

/**
 * Pause the graph until a user message arrives. Compiled with
 * `interruptBefore: ["hitl"]`, so the runtime surfaces the pending interrupt
 * via HITLInterruptException; the caller resumes with the user's reply.
 */
export function makeHITLNode(): NodeFn<CodingAgentState> {
  return async () => {
    const userReply = (await interrupt({ prompt: "awaiting user input" })) as string;
    return { messages: [humanMessage(userReply)] };
  };
}

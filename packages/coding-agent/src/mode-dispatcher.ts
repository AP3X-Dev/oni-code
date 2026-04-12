import type { ParsedArgs, Mode } from "./cli-args.js";

export type DispatchDecision = {
  mode: Mode;
  printFormat?: "text" | "json";
  reason: string;
};

export type DispatchInput = {
  args: ParsedArgs;
  stdoutIsTTY: boolean;
};

/**
 * Decide which mode to enter given parsed args + runtime TTY detection.
 *
 * Precedence:
 *   1. --mode rpc            → rpc
 *   2. --mode json|text OR --print / -p   → print (format follows --mode or defaults to text)
 *   3. stdout is a TTY       → interactive
 *   4. otherwise             → print (text)
 */
export function decideMode(input: DispatchInput): DispatchDecision {
  const { args, stdoutIsTTY } = input;

  if (args.mode === "rpc") {
    return { mode: "rpc", reason: "--mode rpc" };
  }

  if (args.mode === "print") {
    return {
      mode: "print",
      printFormat: args.printFormat ?? "text",
      reason: `--mode ${args.printFormat ?? "text"}`,
    };
  }

  if (args.print) {
    return { mode: "print", printFormat: "text", reason: "--print/-p flag" };
  }

  if (stdoutIsTTY) {
    return { mode: "interactive", reason: "stdout is a TTY" };
  }

  return { mode: "print", printFormat: "text", reason: "non-TTY stdout defaults to print/text" };
}

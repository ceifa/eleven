import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";

/** Pi's bash waits forever unless asked not to, and a turn stuck on a hung
 *  grep leaves the chat silent until someone presses stop. */
export const DEFAULT_BASH_TIMEOUT_S = 600;
/** Room past a command's own `timeout N`, so the shell's limit fires first. */
const MARGIN_S = 60;
/** pi rejects a timeout past setTimeout's ceiling. */
const MAX_TIMEOUT_S = 2_147_483;
const UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400 };
/** coreutils `timeout [-k D | --kill-after D] [-s SIG | --signal SIG] [--flag] DURATION`,
 *  and not some other program's `--timeout` flag. */
const TIMEOUT_COMMAND = /(?<![\w.-])timeout\s+(?:(?:-[ks]\s*|--(?:kill-after|signal)\s+)\S+\s+|-[-\w=]+\s+)*(\d+(?:\.\d+)?)([smhd]?)(?=\s|$)/g;

/**
 * The timeout for a bash call that named none: the default, or longer when the
 * command already bounds itself with `timeout N`.
 *
 * The durations are summed, so `timeout 1800 a; timeout 1800 b` gets room for
 * both; for `a & b` or `a || b` that overshoots, which only loosens a limit the
 * command already sets for itself. What this cannot read stays at the default:
 * a duration in a variable (`timeout $LIMIT`) and a `timeout N` repeated by a
 * loop. The model learns that from the hint on the first timeout.
 */
export function bashTimeout(command: string): number {
  let total = 0;
  for (const [, amount, unit] of command.matchAll(TIMEOUT_COMMAND)) total += Number(amount) * UNITS[unit || "s"];
  return Math.min(MAX_TIMEOUT_S, Math.max(DEFAULT_BASH_TIMEOUT_S, Math.ceil(total) + MARGIN_S));
}

/** Pi appends this status as the result's last line, after a blank line when
 *  there was output; the same words inside the output are not a timeout. */
const TIMED_OUT = /(?:^|\n\n)Command timed out after \d+(?:\.\d+)? seconds\b[^\n]*$/;
const HINT = "If the command was making progress and needs longer, run it again with a larger `timeout` (in seconds) on the bash call.";

export function boundBashCalls(pi: ExtensionAPI, timeoutOf = bashTimeout) {
  pi.on("tool_call", (event) => {
    if (isToolCallEventType("bash", event) && event.input.timeout === undefined) event.input.timeout = timeoutOf(event.input.command);
    return undefined;
  });
  pi.on("tool_result", (event) => {
    if (event.toolName !== "bash" || !event.isError) return undefined;
    if (!event.content.some((block) => block.type === "text" && TIMED_OUT.test(block.text))) return undefined;
    return { content: [...event.content, { type: "text" as const, text: HINT }] };
  });
}

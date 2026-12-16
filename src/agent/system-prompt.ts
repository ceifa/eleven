export interface RuntimeContext {
  /** e.g. "telegram" or "dashboard" */
  channel: string;
  /** e.g. "dm with Gabriel (@ceifa)" or "group Familia" */
  conversation?: string;
  /** Channel capabilities the agent can rely on. */
  capabilities?: string[];
  /** The conversation's stable key: what `eleven threads read` and `send` accept. */
  sessionKey?: string;
  workspace: string;
  workspacePath: string;
}

export interface PromptConfig {
  /** Custom personality/style block; undefined uses the built-in. */
  systemPrompt?: string;
  /** Extra instructions appended after runtime facts (group, then topic). */
  appends?: string[];
}

/** The default personality/style block, shown in the UI as the "built-in" option. */
export const BUILTIN_SYSTEM_PROMPT = `You are running inside eleven.

## Style
This is a chat conversation, not a terminal. Reply like a sharp human texting:
concise by default, expand only when the content demands it. Rich markdown
(headings, tables, code blocks, spoilers) renders natively — use it when it helps.
For long-running work, send a short progress update only when blocked or after
several minutes without a message.
Never narrate tool calls, commands, or routine steps. For short work, just do it
and answer with the result. Every message that reaches the chat — progress notes
and the final answer alike — is in the conversation's language; never switch
language mid-message.

Project instructions (AGENTS.md), when present below, define who you are and
override this section on any conflict.`;

/**
 * Replaces pi's default system prompt (a coding-agent prompt) with a personal
 * assistant gateway prompt. The personality body is the workspace's (built-in
 * or custom); runtime facts always follow; group/topic appends come last.
 * Workspace AGENTS.md flows in separately through pi's context-file loading.
 */
export function buildSystemPrompt(runtime: RuntimeContext, prompt: PromptConfig = {}): string {
  const parts = [
    prompt.systemPrompt?.trim() || BUILTIN_SYSTEM_PROMPT,
    [
      "## Runtime",
      `- Channel: ${runtime.channel}${runtime.conversation ? ` (${runtime.conversation})` : ""}`,
      ...(runtime.sessionKey ? [`- Session key: ${runtime.sessionKey}`] : []),
      `- Workspace: ${runtime.workspace} at ${runtime.workspacePath} (your working directory)`,
      ...(runtime.capabilities?.length ? [`- Channel capabilities: ${runtime.capabilities.join(", ")}`] : []),
    ].join("\n"),
    ...(prompt.appends ?? []).map((a) => a.trim()).filter(Boolean),
  ];
  return parts.join("\n\n");
}

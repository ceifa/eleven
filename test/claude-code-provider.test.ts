import assert from "node:assert/strict";
import test from "node:test";
import { obj, str } from "@earendil-works/pi-schema";
import { normalizeContext, type AssistantMessage, type Context, type Message, type Model, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { Query, SDKMessage, SDKUserMessage, Settings } from "@anthropic-ai/claude-agent-sdk";
import {
  CLAUDE_CODE_MODELS,
  cleanToolName,
  createClaudeCodeProvider,
  nativeToolsForNestedContext,
  nativeToolsForPolicy,
  registerClaudeSession,
  runWithClaudeSession,
  observeClaudeTurn,
  steerClaudeSession,
  unregisterClaudeSession,
} from "../src/agent/claude-code.ts";
import { claudeShell, RESUME_PROMPT } from "../src/agent/claude-env.ts";
import { claudeAttemptId, claudeInputHash } from "../src/agent/claude-input.ts";

const model = CLAUDE_CODE_MODELS[0] as Model;

function fakeState() {
  return {
    get: () => undefined,
    begin: () => {},
    markTool: () => {},
    commit: () => [],
    fail: (_sessionId: string, attemptId: string) => ({ toolActivity: false, removable: [attemptId] }),
    ackDeleted: () => {},
    billed: () => undefined,
    recordBilled: () => {},
  } as never;
}

function user(text: string) {
  return { role: "user" as const, content: text, timestamp: 1 };
}

function assistant(text: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "claude-code",
    provider: "claude-code",
    model: "default",
    usage: {
      input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp: 2,
  };
}

function scriptedQuery(messages: SDKMessage[], capture: (input: unknown) => void) {
  return ((input: unknown) => {
    capture(input);
    const iterator = (async function* () { yield* messages; })();
    return Object.assign(iterator, {
      close() {},
      interrupt: async () => {},
      initializationResult: async () => ({ account: {} }),
    }) as unknown as Query;
  }) as never;
}

function resultMessage(text: string, uuid: string, answered?: Array<SDKUserMessage | undefined>, queued = 0) {
  return {
    type: "result", subtype: "success", is_error: false, result: text, session_id: "session",
    duration_ms: 1, duration_api_ms: 1, num_turns: 2, total_cost_usd: 0,
    usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    modelUsage: {}, permission_denials: [], uuid,
    // The CLI names every message the turn consumed, folded ones included.
    ...(answered ? { user_message_uuids: answered.map((message) => message?.uuid), queued_turn_count: queued } : {}),
  } as unknown as SDKMessage;
}

/**
 * Reproduce the Agent SDK's real streaming-input contract (0.3.280, observed
 * 2026-09-28): messages that land while Claude is still working fold into the
 * running turn at its next tool boundary, and the one result that turn settles
 * names all of them — with the input iterable still open, waiting for more.
 */
function steerableQuery(steer: () => void, seen: string[], steers = 1) {
  return ((input: { prompt: AsyncIterable<SDKUserMessage> }) => {
    const stream = input.prompt[Symbol.asyncIterator]();
    const iterator = (async function* () {
      const seed = await stream.next();
      seen.push(promptText(seed.value));
      // The messages land while Claude is still working on the seed prompt.
      steer();
      const consumed = [seed.value];
      for (let i = 0; i < steers; i++) {
        const steered = await stream.next();
        seen.push(promptText(steered.value));
        consumed.push(steered.value);
      }
      yield resultMessage("answer to every message", "result-1", consumed);
    })();
    return Object.assign(iterator, {
      close() {},
      interrupt: async () => {},
      initializationResult: async () => ({ account: {} }),
    }) as unknown as Query;
  }) as never;
}

/**
 * The other ordering the real CLI produces, observed on 2026-08-25: the steered
 * message lands while the model is already writing its last text block, so there
 * is no tool boundary left to inject it at. The CLI reads it off the iterable
 * into its own queue, settles the seed with a result of its own, and only then
 * dequeues the steered prompt and runs it as a second turn.
 */
function lateSteerQuery(steer: () => void, seen: string[]) {
  return ((input: { prompt: AsyncIterable<SDKUserMessage> }) => {
    const stream = input.prompt[Symbol.asyncIterator]();
    const iterator = (async function* () {
      const seed = await stream.next();
      seen.push(promptText(seed.value));
      steer();
      const steered = await stream.next();
      seen.push(promptText(steered.value));
      // The seed's answer settles first, with the steered prompt still queued.
      yield resultMessage("answer to the seed", "result-1", [seed.value], 1);
      // Production broke out of the loop above and killed the child right here,
      // with the steered prompt already dequeued into Claude's transcript.
      yield resultMessage("answer to the steered message", "result-2", [steered.value]);
    })();
    return Object.assign(iterator, {
      close() {},
      interrupt: async () => {},
      initializationResult: async () => ({ account: {} }),
    }) as unknown as Query;
  }) as never;
}

/** Reads the turn's prompt off the input stream and settles it, nothing else. */
function seedReadingQuery(seen: string[], answer: string, uuid: string) {
  return ((input: { prompt: AsyncIterable<SDKUserMessage> }) => {
    const stream = input.prompt[Symbol.asyncIterator]();
    const iterator = (async function* () {
      const seed = await stream.next();
      seen.push(promptText(seed.value));
      yield resultMessage(answer, uuid);
    })();
    return Object.assign(iterator, {
      close() {},
      interrupt: async () => {},
      initializationResult: async () => ({ account: {} }),
    }) as unknown as Query;
  }) as never;
}

/** The real store's behaviour, in memory: one live attempt per Pi session. */
function trackingState() {
  let active: { id: string; inputHash: string; inputCount: number; toolActivity: boolean } | undefined;
  return {
    get: () => (active ? { cwd: "/tmp", sessions: [active.id], active } : undefined),
    begin: (_sessionId: string, _cwd: string, attempt: { id: string; inputHash: string; inputCount: number }) => {
      active = { ...attempt, toolActivity: false };
    },
    markTool: () => { if (active) active.toolActivity = true; },
    commit: () => { active = undefined; return []; },
    fail: (_sessionId: string, attemptId: string) => {
      active = undefined;
      return { toolActivity: false, removable: [attemptId] };
    },
    ackDeleted: () => {},
    billed: () => undefined,
    recordBilled: () => {},
  } as never;
}

function promptText(message: SDKUserMessage | undefined): string {
  const content = message?.message.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join(" ");
}

const successfulMessages = [
  {
    type: "assistant",
    parent_tool_use_id: null,
    uuid: "assistant-1",
    session_id: "session",
    message: {
      id: "message",
      type: "message",
      role: "assistant",
      model: "claude-opus-5",
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "README.md" } }],
    },
  },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "done",
    session_id: "session",
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 2,
    total_cost_usd: 0,
    usage: {
      input_tokens: 10,
      output_tokens: 4,
      cache_read_input_tokens: 3,
      cache_creation_input_tokens: 2,
    },
    modelUsage: {},
    permission_denials: [],
    uuid: "result-1",
  },
] as unknown as SDKMessage[];

test("Claude Code exposes stable moving aliases and an explicit native tool policy", () => {
  assert.deepEqual(CLAUDE_CODE_MODELS.map((candidate) => candidate.id), ["default", "fable", "opus", "sonnet", "haiku"]);
  assert.deepEqual(nativeToolsForPolicy(["read"]), ["Read", "Glob", "Grep"]);
  assert.deepEqual(nativeToolsForPolicy(["bash", "write"]), ["Bash", "Write"]);
  assert.ok(nativeToolsForPolicy(undefined).includes("WebSearch"));
  // Delegation is not a capability eleven grants — see tool-policy.test.ts.
  assert.equal(nativeToolsForPolicy(undefined).includes("Agent"), false);
  assert.equal(cleanToolName("mcp__eleven__telegram"), "telegram");
  assert.equal(cleanToolName("Read"), "Read");
});

test("Claude Code keeps native tools inside its own loop and reports clean activity", async () => {
  const piSessionId = "11111111-1111-4111-8111-111111111111";
  const calls: unknown[] = [];
  const deleted: string[] = [];
  const activity: string[] = [];
  registerClaudeSession(piSessionId, {
    cwd: "/tmp",
    workspaceTools: ["read"],
    customTools: [],
  });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(successfulMessages, (input) => calls.push(input)),
      deleteSession: (async (id: string) => { deleted.push(id); }) as never,
      state: fakeState(),
    });
    const registration = (await import("../src/agent/claude-code.ts"));
    registration.observeClaudeTurn(piSessionId, { onToolCall: (name) => activity.push(name) });
    const context: Context = { systemPrompt: "eleven prompt", messages: [user("hello")], tools: [] };
    // An empty context.tools means a truly tool-less internal request. Main
    // agent turns carry their active tools, so include Read here.
    context.tools = [{ name: "read", description: "read", parameters: obj({}) }];
    const events = [];
    for await (const event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId, reasoning: "high" })) {
      events.push(event);
    }

    assert.deepEqual(activity, ["Read"]);
    assert.equal(events.some((event) => event.type.startsWith("toolcall")), false);
    assert.equal(events.find((event) => event.type === "text_delta")?.delta, "done");
    const done = events.find((event) => event.type === "done");
    assert.equal(done?.message.usage.totalTokens, 19);

    const call = calls[0] as { options: Record<string, unknown> };
    assert.deepEqual(call.options.tools, ["Read", "Glob", "Grep"]);
    assert.deepEqual(call.options.allowedTools, ["Read", "Glob", "Grep"]);
    assert.deepEqual(call.options.settingSources, []);
    assert.equal(call.options.strictMcpConfig, true);
    assert.equal(call.options.permissionMode, "bypassPermissions");
    assert.equal(call.options.allowDangerouslySkipPermissions, true);
    const preToolUse = ((call.options.hooks as { PreToolUse: Array<{ hooks: Array<(input: unknown, id: string) => Promise<unknown>> }> })
      .PreToolUse[0]?.hooks[0])!;
    // Bash is the only native tool left that can detach: delegation is not a
    // capability eleven grants, so there is no Agent call to foreground.
    const foreground = await preToolUse({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "sleep 600", run_in_background: true },
    }, "bash-tool");
    assert.deepEqual(foreground, {
      continue: true,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        updatedInput: { command: "sleep 600", run_in_background: false },
      },
    });
    assert.deepEqual(deleted, [claudeAttemptId(piSessionId, "default", context.messages)]);
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("nothing in the runtime's own task stream reaches the turn's panels", async () => {
  const piSessionId = "aaaaaaaa-1111-4111-8111-111111111111";
  // Neither half of Claude's task stream is eleven's any more. The plan is the
  // workspace's, through its own tools on every provider; delegation is not a
  // capability eleven grants at all, so a native subagent roster is something no
  // turn can produce — and scraping one would draw rows for work eleven cannot
  // see the inside of. A runtime that emits these anyway is ignored.
  const taskMessages = [
    {
      type: "system", subtype: "task_started", task_id: "agent-1", description: "Review reuse",
      subagent_type: "general-purpose", task_type: "local_agent", uuid: "s1", session_id: "session",
    },
    {
      type: "system", subtype: "task_progress", task_id: "agent-1", description: "Review reuse",
      last_tool_name: "Grep", summary: "Checking duplicates", usage: { total_tokens: 1200, tool_uses: 3, duration_ms: 5000 },
      uuid: "s2", session_id: "session",
    },
    {
      type: "system", subtype: "task_notification", task_id: "agent-1", status: "completed",
      summary: "Found one duplicate", output_file: "/tmp/out", usage: { total_tokens: 1500, tool_uses: 4, duration_ms: 7000 },
      uuid: "s3", session_id: "session",
    },
    successfulMessages[1],
  ] as unknown as SDKMessage[];
  const activities: Array<import("../src/agent/panels.ts").PanelUpdate> = [];
  registerClaudeSession(piSessionId, { cwd: "/tmp", workspaceTools: ["read"], customTools: [] });
  try {
    observeClaudeTurn(piSessionId, { onPanels: (event) => activities.push(event) });
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(taskMessages, () => {}),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = { systemPrompt: "eleven prompt", messages: [user("work")], tools: [] };
    for await (const _event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) { /* drain */ }

    // No panel. The only producers are the workspace's own extensions and
    // tools, over the host handshake or a tool's onUpdate.
    assert.deepEqual(activities, []);
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("a resume that reports jobs orphaned by an earlier process still answers the prompt", async () => {
  const piSessionId = "bbbbbbbb-1111-4111-8111-111111111111";
  // What Claude Code emits when a fork inherits background jobs from the process
  // that died with the previous turn: terminal notifications for task ids this
  // stream never saw start, then a zero-turn result for the injected report.
  const orphan = (taskId: string) => ({
    type: "system", subtype: "task_notification", task_id: taskId, status: "stopped",
    summary: "Orphaned by a previous Claude Code process exit and reported in an aggregate summary.",
    output_file: "", uuid: `n-${taskId}`, session_id: "session",
  });
  const messages = [
    orphan("bj3n4hjt3"),
    orphan("bu4nh8gbe"),
    {
      type: "result", subtype: "success", is_error: false, result: "", session_id: "session",
      duration_ms: 17, duration_api_ms: 0, num_turns: 0, total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [],
      origin: { kind: "task-notification" }, uuid: "noop-result",
    },
    ...successfulMessages,
  ] as unknown as SDKMessage[];
  const activities: Array<import("../src/agent/panels.ts").PanelUpdate> = [];
  registerClaudeSession(piSessionId, { cwd: "/tmp", workspaceTools: ["read"], customTools: [] });
  try {
    observeClaudeTurn(piSessionId, { onPanels: (event) => activities.push(event) });
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(messages, () => {}),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = { systemPrompt: "eleven prompt", messages: [user("work")], tools: [] };
    const events = [];
    for await (const event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) {
      events.push(event);
    }

    // The orphan report belongs to no agent of this turn.
    assert.deepEqual(activities, []);
    // And the turn is the one that followed it, not the empty no-op.
    assert.equal(events.find((event) => event.type === "text_delta")?.delta, "done");
    assert.equal(events.find((event) => event.type === "done")?.message.stopReason, "stop");
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("Claude turns fork deterministically from the last committed transcript prefix", async () => {
  const piSessionId = "22222222-2222-4222-8222-222222222222";
  const firstInput = [user("one")];
  const nextInput = [...firstInput, assistant("answer one"), user("two")];
  let captured: { options: Record<string, unknown> } | undefined;
  registerClaudeSession(piSessionId, { cwd: "/tmp", customTools: [] });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(successfulMessages, (input) => { captured = input as never; }),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = {
      systemPrompt: "eleven prompt",
      messages: nextInput,
      tools: [{ name: "read", description: "read", parameters: obj({}) }],
    };
    for await (const _event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) { /* drain */ }

    assert.equal(captured?.options.resume, claudeAttemptId(piSessionId, "default", firstInput));
    assert.equal(captured?.options.sessionId, claudeAttemptId(piSessionId, "default", nextInput));
    assert.equal(captured?.options.forkSession, true);
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("a prompt or tool change mid-conversation reaches the child without breaking its lineage", async () => {
  const piSessionId = "22222222-3333-4333-8333-333333333333";
  const fakeTool = {
    name: "telegram",
    label: "Telegram",
    description: "send to Telegram",
    parameters: obj({ text: str() }),
    execute: async () => ({ content: [{ type: "text", text: "sent" }], details: undefined }),
  } as never;
  const firstInput = [user("one")];
  let captured: { options: Record<string, unknown> } | undefined;
  registerClaudeSession(piSessionId, { cwd: "/tmp", customTools: [fakeTool] });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(successfulMessages, (input) => { captured = input as never; }),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const opening = normalizeContext({ systemPrompt: "eleven prompt", messages: [], tools: [] });
    const update = {
      role: "system" as const,
      content: "",
      sections: { skills: "<skills>new</skills>" },
      toolsAdded: [{ name: "telegram", description: "send", parameters: obj({ text: str() }) }],
      timestamp: 2,
    };
    const context = { ...opening, messages: [...opening.messages, ...firstInput, assistant("answer one"), update, user("two")] };
    for await (const _event of provider.streamSimple(model, context, { sessionId: piSessionId })) { /* drain */ }

    assert.equal(captured?.options.resume, claudeAttemptId(piSessionId, "default", firstInput));
    assert.ok((captured?.options.allowedTools as string[]).includes("mcp__eleven__telegram"));
    const append = (captured?.options.systemPrompt as { append?: string }).append ?? "";
    assert.ok(append.startsWith("eleven prompt"));
    assert.ok(append.includes("<skills>new</skills>"));
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("an interrupted attempt resumes without replaying its original user input", async () => {
  const piSessionId = "44444444-4444-4444-8444-444444444444";
  const original = user("perform the operation");
  const wake = user("continue after restart");
  const activeId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  let captured: { prompt: AsyncGenerator<{ message: { content: Array<{ type: string; text?: string }> } }>; options: Record<string, unknown> } | undefined;
  let begun: unknown;
  const state = {
    get: () => ({
      cwd: "/tmp",
      active: { id: activeId, inputHash: claudeInputHash([original]), inputCount: 1, toolActivity: true },
      sessions: [activeId],
    }),
    begin: (_session: string, _cwd: string, attempt: unknown) => { begun = attempt; },
    markTool: () => {},
    commit: () => [activeId],
    fail: () => ({ toolActivity: true, removable: [] }),
    ackDeleted: () => {},
    billed: () => undefined,
    recordBilled: () => {},
  } as never;
  registerClaudeSession(piSessionId, { cwd: "/tmp", workspaceTools: [], customTools: [] });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(successfulMessages.slice(1), (input) => { captured = input as never; }),
      deleteSession: (async () => {}) as never,
      state,
    });
    const context: Context = { systemPrompt: "eleven prompt", messages: [original, wake], tools: [] };
    for await (const _event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) { /* drain */ }

    assert.equal(captured?.options.resume, activeId);
    assert.equal(captured?.options.forkSession, true);
    assert.ok(begun);
    const input = await captured?.prompt.next();
    const text = input?.value?.message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
    assert.equal(text, "continue after restart");
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("a resumed session's cost is what its running totals moved since the session it resumed", async () => {
  // Regression: a resumed Claude Code process starts its running totals from
  // its base session's, so every turn of a long conversation reported the cost
  // of the whole conversation so far, and the dashboard summed those.
  const piSessionId = "45454545-4545-4545-8545-454545454545";
  const original = user("perform the operation");
  const baseId = "abababab-1111-4111-8111-111111111111";
  const recorded: Array<[string, unknown]> = [];
  const subagents: number[] = [];
  const stateWith = (base: unknown) => ({
    get: () => ({ cwd: "/tmp", active: { id: baseId, inputHash: claudeInputHash([original]), inputCount: 1, toolActivity: true }, sessions: [baseId] }),
    begin: () => {},
    markTool: () => {},
    commit: () => [],
    fail: () => ({ toolActivity: true, removable: [] }),
    ackDeleted: () => {},
    billed: (_session: string, id: string) => (id === baseId ? base : undefined),
    recordBilled: (_session: string, id: string, totals: unknown) => recorded.push([id, totals]),
  }) as never;
  const result = {
    type: "result", subtype: "success", is_error: false, result: "done", session_id: "session", duration_ms: 1, duration_api_ms: 1,
    num_turns: 1, total_cost_usd: 12.5, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
    modelUsage: { "claude-opus-5": { inputTokens: 1_010, outputTokens: 105, cacheReadInputTokens: 9_900, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 12.5, contextWindow: 1, maxOutputTokens: 1 } },
    permission_denials: [], uuid: "result",
  } as unknown as SDKMessage;
  const run = async (base: unknown) => {
    registerClaudeSession(piSessionId, { cwd: "/tmp", workspaceTools: [], customTools: [], onSubagentUsage: (usage) => subagents.push(usage.input) });
    try {
      const provider = createClaudeCodeProvider({ query: scriptedQuery([result], () => {}), deleteSession: (async () => {}) as never, state: stateWith(base) });
      let done: AssistantMessage | undefined;
      const context: Context = { systemPrompt: "eleven prompt", messages: [original, user("continue")], tools: [] };
      for await (const event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) {
        if (event.type === "done") done = event.message;
      }
      return done!;
    } finally {
      unregisterClaudeSession(piSessionId);
    }
  };

  const known = await run({ cost: 12, input: 1_000, output: 100, cacheRead: 9_000, cacheWrite: 0 });
  assert.equal(known.usage.cost.total, 0.5);
  assert.deepEqual([known.usage.input, known.usage.cacheRead], [10, 900], "the answer keeps its main thread's tokens");
  assert.deepEqual(subagents, [], "the totals moved by exactly the main thread");
  assert.notEqual(recorded[0]![0], baseId, "the totals are recorded for the new session");
  assert.deepEqual(recorded[0]![1], { cost: 12.5, input: 1_010, output: 105, cacheRead: 9_900, cacheWrite: 0 });

  const unknown = await run(undefined);
  assert.equal(unknown.usage.cost.total, 0, "without the base's totals the turn's cost is unknown, not the conversation's");
  assert.equal(unknown.usage.input, 10);
});

test("standalone Pi compaction stays inside the owner context but receives no tools", async () => {
  const ownerId = "66666666-6666-4666-8666-666666666666";
  const summaryId = "77777777-7777-4777-8777-777777777777";
  let captured: { options: Record<string, unknown> } | undefined;
  let began = false;
  registerClaudeSession(ownerId, { cwd: "/tmp", customTools: [], workspaceTools: ["read", "web"] });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(successfulMessages.slice(1), (input) => { captured = input as never; }),
      deleteSession: (async () => {}) as never,
      state: { ...fakeState(), begin: () => { began = true; } } as never,
    });
    const context: Context = { systemPrompt: "summarize", messages: [user("summarize this")], tools: [] };
    await runWithClaudeSession(ownerId, async () => {
      for await (const _event of provider.streamSimple(model, normalizeContext(context), { sessionId: summaryId })) { /* drain */ }
    });
    assert.deepEqual(captured?.options.tools, []);
    assert.equal(captured?.options.persistSession, false);
    assert.equal(began, false);
  } finally {
    unregisterClaudeSession(ownerId);
  }
});

test("workflow subagents inherit only native read tools from the owner runtime", async () => {
  const ownerId = "88888888-8888-4888-8888-888888888888";
  const subagentId = "99999999-9999-4999-8999-999999999999";
  let captured: { options: Record<string, unknown> } | undefined;
  registerClaudeSession(ownerId, { cwd: "/tmp", customTools: [], workspaceTools: ["read", "bash", "web"] });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(successfulMessages.slice(1), (input) => { captured = input as never; }),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = {
      systemPrompt: "workflow subagent",
      messages: [user("research")],
      tools: [
        { name: "read", description: "read", parameters: obj({}) },
        { name: "structured_output", description: "output", parameters: obj({}) },
      ],
    };
    await runWithClaudeSession(ownerId, async () => {
      for await (const _event of provider.streamSimple(model, normalizeContext(context), { sessionId: subagentId })) { /* drain */ }
    });
    assert.deepEqual(captured?.options.tools, ["Read", "Glob", "Grep"]);
    assert.deepEqual(captured?.options.allowedTools, ["Read", "Glob", "Grep"]);
    assert.equal(captured?.options.persistSession, false);
  } finally {
    unregisterClaudeSession(ownerId);
  }
});

test("a writing subagent gets the matching natives, in the directory it was given, within the workspace grant", async () => {
  // Regression: a nested session got Read/Glob/Grep whatever it declared, and
  // always ran in the workspace, so a workflow agent could neither write nor
  // work in a worktree of its own.
  const ownerId = "aaaaaaaa-8888-4888-8888-888888888888";
  const subagentId = "bbbbbbbb-9999-4999-8999-999999999999";
  const captured: { options: Record<string, unknown> }[] = [];
  const deleted: unknown[] = [];
  registerClaudeSession(ownerId, { cwd: "/tmp", customTools: [], workspaceTools: ["read", "edit", "bash"] });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(successfulMessages.slice(1), (input) => { captured.push(input as never); }),
      deleteSession: (async (_id: string, options: unknown) => { deleted.push(options); }) as never,
      state: fakeState(),
    });
    const tools = ["read", "edit", "write", "bash"].map((name) => ({ name, description: name, parameters: obj({}) }));
    const context: Context = { systemPrompt: "workflow subagent", messages: [user("fix it")], tools };
    await runWithClaudeSession(ownerId, () => globalThis.eleven!.inDirectory("/tmp/worktree-a", async () => {
      for await (const _event of provider.streamSimple(model, normalizeContext(context), { sessionId: subagentId })) { /* drain */ }
    }));
    assert.deepEqual(captured[0]?.options.tools, ["Read", "Glob", "Grep", "Edit", "Bash"], "write is not granted to this workspace");
    assert.equal(captured[0]?.options.cwd, "/tmp/worktree-a");
    assert.ok(deleted.every((options) => (options as { dir: string }).dir === "/tmp/worktree-a"));
  } finally {
    unregisterClaudeSession(ownerId);
  }
});

test("nativeToolsForNestedContext maps pi's tools and never exceeds the grant", () => {
  assert.deepEqual(nativeToolsForNestedContext(["ls"], ["Read", "Glob", "Grep", "Bash"]), ["Read", "Glob", "Grep"]);
  assert.deepEqual(nativeToolsForNestedContext(["bash", "structured_output"], ["Read", "Glob", "Grep"]), []);
  assert.deepEqual(nativeToolsForNestedContext([], ["Read", "Bash"]), []);
});

test("invalid MCP tool setup terminates the provider stream with an error", async () => {
  const piSessionId = "55555555-5555-4555-8555-555555555555";
  const invalid = {
    name: "bad tool",
    label: "Bad",
    description: "invalid name",
    parameters: obj({}),
    execute: async () => ({ content: [], details: undefined }),
  } as never;
  registerClaudeSession(piSessionId, { cwd: "/tmp", customTools: [invalid] });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery([], () => assert.fail("query must not start")),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = {
      systemPrompt: "eleven prompt",
      messages: [user("hello")],
      tools: [{ name: "bad tool", description: "bad", parameters: obj({}) }],
    };
    const events = [];
    for await (const event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) events.push(event);
    assert.equal(events.at(-1)?.type, "error");
    if (events.at(-1)?.type === "error") assert.match(events.at(-1)!.error.errorMessage ?? "", /invalid MCP tool name/);
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("only active Eleven custom tools are exposed through the Eleven MCP namespace", async () => {
  const piSessionId = "33333333-3333-4333-8333-333333333333";
  const fakeTool = {
    name: "telegram",
    label: "Telegram",
    description: "send to Telegram",
    parameters: obj({ text: str() }),
    execute: async () => ({ content: [{ type: "text", text: "sent" }], details: undefined }),
  } as never;
  let captured: { options: Record<string, unknown> } | undefined;
  registerClaudeSession(piSessionId, { cwd: "/tmp", workspaceTools: [], customTools: [fakeTool] });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(successfulMessages.slice(1), (input) => { captured = input as never; }),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = {
      systemPrompt: "eleven prompt",
      messages: [user("send it")],
      tools: [{ name: "telegram", description: "send", parameters: obj({ text: str() }) }],
    };
    for await (const _event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) { /* drain */ }

    assert.deepEqual(captured?.options.tools, []);
    assert.deepEqual(captured?.options.allowedTools, ["mcp__eleven__telegram"]);
    assert.ok((captured?.options.mcpServers as Record<string, unknown>).eleven);
    // Pi hands the prompt over inside the transcript. Recording it would pin a
    // resumed session to whatever prompt its first request carried.
    assert.deepEqual(captured?.options.systemPrompt, { type: "preset", preset: "claude_code", append: "eleven prompt", snapshot: false });
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("a message steered into a live turn is answered inside that same turn", { timeout: 1_000 }, async () => {
  const piSessionId = "cccccccc-1111-4111-8111-111111111111";
  const seen: string[] = [];
  registerClaudeSession(piSessionId, { cwd: "/tmp", workspaceTools: ["read"], customTools: [] });
  try {
    const provider = createClaudeCodeProvider({
      query: steerableQuery(() => {
        assert.equal(steerClaudeSession(piSessionId, "Viu minha msg?"), true);
      }, seen),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = { systemPrompt: "eleven prompt", messages: [user("investigate the zip")], tools: [] };
    const events = [];
    for await (const event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) {
      events.push(event);
    }

    // Both human turns went through the one open input stream, in order.
    assert.deepEqual(seen, ["investigate the zip", "Viu minha msg?"]);
    const done = events.find((event) => event.type === "done");
    // The real SDK emits one result after processing both inputs.
    assert.equal(done?.message.content[0]?.type === "text" && done.message.content[0].text, "answer to every message");
    assert.equal(done?.message.usage.totalTokens, 6);
    // The turn is over: a late steer must find no live stream and fall back to Pi.
    assert.equal(steerClaudeSession(piSessionId, "too late"), false);
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("every message sent while a turn runs reaches it live, and one folded in waits for nothing", { timeout: 1_000 }, async () => {
  // Observed on 2026-09-28: a print, then "Olha a margem la embaixo" four
  // seconds later. The print went into the live turn; the text found input
  // already closed behind it and waited in Pi's queue for the whole Claude loop
  // to end — the agent read it a minute and a half late, after answering the
  // print, and took it for a message about a print it never got.
  const piSessionId = "cccccccc-4444-4444-8444-444444444444";
  const seen: string[] = [];
  const early: string[] = [];
  registerClaudeSession(piSessionId, { cwd: "/tmp", workspaceTools: ["read"], customTools: [] });
  observeClaudeTurn(piSessionId, { onEarlyAnswer: (text) => early.push(text) });
  try {
    const provider = createClaudeCodeProvider({
      query: steerableQuery(() => {
        assert.equal(steerClaudeSession(piSessionId, "[media attached: print.jpg]"), true);
        assert.equal(steerClaudeSession(piSessionId, "Olha a margem la embaixo"), true);
      }, seen, 2),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = { systemPrompt: "eleven prompt", messages: [user("iphone, app instalado")], tools: [] };
    const events = [];
    for await (const event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) {
      events.push(event);
    }

    assert.deepEqual(seen, ["iphone, app instalado", "[media attached: print.jpg]", "Olha a margem la embaixo"]);
    const done = events.find((event) => event.type === "done");
    assert.deepEqual(
      done?.message.content.map((block) => (block.type === "text" ? block.text : block.type)),
      ["answer to every message"],
    );
    // The one result answered all three; nothing is queued behind it, so it is
    // not split off as an early answer to the first.
    assert.deepEqual(early, []);
    assert.equal(steerClaudeSession(piSessionId, "too late"), false);
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("input the child already took mid-turn is not handed to it again", { timeout: 1_000 }, async () => {
  // A message arriving as the turn wraps up misses the child's input window
  // and goes through Pi's queue, which opens another request of
  // the same turn. That request's context now carries the message the child
  // took directly (it is in the transcript, and the loop is given it back) —
  // sending it again would ask the child to answer it twice.
  const piSessionId = "cccccccc-3333-4333-8333-333333333333";
  const first: string[] = [];
  const second: string[] = [];
  const state = trackingState();
  registerClaudeSession(piSessionId, { cwd: "/tmp", workspaceTools: ["read"], customTools: [] });
  try {
    const seed = user("ainda tá pouco humano");
    const steered = user("e a mensagem ta muito grande");
    const opening = createClaudeCodeProvider({
      query: steerableQuery(() => {
        assert.equal(steerClaudeSession(piSessionId, "e a mensagem ta muito grande"), true);
      }, first),
      deleteSession: (async () => {}) as never,
      state,
    });
    const openingContext: Context = { systemPrompt: "eleven prompt", messages: [seed], tools: [] };
    for await (const _event of opening.streamSimple(model, normalizeContext(openingContext), { sessionId: piSessionId })) { /* drain */ }
    assert.deepEqual(first, ["ainda tá pouco humano", "e a mensagem ta muito grande"]);

    const next = createClaudeCodeProvider({
      query: seedReadingQuery(second, "answer to the queued message", "result-2"),
      deleteSession: (async () => {}) as never,
      state,
    });
    const nextContext: Context = {
      systemPrompt: "eleven prompt",
      messages: [seed, assistant("answer to every message"), steered, user("tb*")],
      tools: [],
    };
    for await (const _event of next.streamSimple(model, normalizeContext(nextContext), { sessionId: piSessionId })) { /* drain */ }

    // Only the message the child has never seen.
    assert.deepEqual(second, ["tb*"]);
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("a steered message queued behind the seed's own result is still answered", { timeout: 1_000 }, async () => {
  const piSessionId = "cccccccc-2222-4222-8222-222222222222";
  const seen: string[] = [];
  const early: string[] = [];
  registerClaudeSession(piSessionId, { cwd: "/tmp", workspaceTools: ["read"], customTools: [] });
  observeClaudeTurn(piSessionId, { onEarlyAnswer: (text) => early.push(text) });
  try {
    const provider = createClaudeCodeProvider({
      query: lateSteerQuery(() => {
        assert.equal(steerClaudeSession(piSessionId, "use the writing-skills skill"), true);
      }, seen),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = { systemPrompt: "eleven prompt", messages: [user("open the PR")], tools: [] };
    const events = [];
    for await (const event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) {
      events.push(event);
    }

    assert.deepEqual(seen, ["open the PR", "use the writing-skills skill"]);
    const done = events.find((event) => event.type === "done");
    // Both results belong to this Pi turn, so both answers reach the user — but
    // as two settled blocks, not one: the first answers the prompt the turn
    // started with, and the person is owed it before the reply to what they
    // said next.
    assert.deepEqual(
      done?.message.content.map((block) => (block.type === "text" ? block.text : block.type)),
      ["answer to the seed", "answer to the steered message"],
    );
    // And the channel was offered the first one the moment it settled, so the
    // chat is not made to wait for the second to read the first.
    assert.deepEqual(early, ["answer to the seed"]);
    // The Pi message the results collapse into owns their summed usage.
    assert.equal(done?.message.usage.totalTokens, 12);
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("a zero-turn result carrying Claude's synthetic placeholder is not taken as the answer", async () => {
  const piSessionId = "cccccccc-1111-4111-8111-111111111111";
  // The same resume path as the orphaned-jobs case above, except the CLI does
  // not settle the injected report with empty prose: it attaches its own
  // synthetic placeholder. "No response requested." is a constant in the Claude
  // Code binary, next to "(no content)" and "<synthetic>" — it is what the CLI
  // says for a turn it never sent to a model, not something a model produced.
  // Treating it as prose makes eleven answer the user with that literal string
  // and close the stream while their real prompt is still queued.
  const messages = [
    {
      type: "result", subtype: "success", is_error: false, result: "No response requested.",
      session_id: "session", duration_ms: 12, duration_api_ms: 0, num_turns: 0, total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [],
      origin: { kind: "task-notification" }, uuid: "synthetic-noop-result",
    },
    ...successfulMessages,
  ] as unknown as SDKMessage[];

  registerClaudeSession(piSessionId, { cwd: "/tmp", customTools: [] });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(messages, () => {}),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = { systemPrompt: "eleven prompt", messages: [user("work")], tools: [] };
    const events = [];
    for await (const event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) {
      events.push(event);
    }

    const deltas = events.filter((event) => event.type === "text_delta").map((event) => event.delta);
    assert.ok(
      !deltas.includes("No response requested."),
      `the placeholder must never reach the user, got ${JSON.stringify(deltas)}`,
    );
    // The real turn is the one that follows the skipped no-op.
    assert.deepEqual(deltas, ["done"]);
    assert.equal(events.find((event) => event.type === "done")?.message.stopReason, "stop");
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("the child is told how a resumed turn reaches the user", async () => {
  const piSessionId = "dddddddd-1111-4111-8111-111111111111";
  let captured: { options: { env?: Record<string, string> } } | undefined;
  registerClaudeSession(piSessionId, { cwd: "/tmp", customTools: [] });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(successfulMessages, (input) => { captured = input as never; }),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = { systemPrompt: "eleven prompt", messages: [user("work")], tools: [] };
    for await (const _event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) { /* drain */ }

    // Left unset, Claude Code resumes an interrupted turn with its own
    // terminal-shaped "Continue from where you left off." — which says nothing
    // about the reply being a chat message nobody will see if the turn ends quiet.
    assert.equal(captured?.options.env?.CLAUDE_CODE_RESUME_PROMPT, RESUME_PROMPT);
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("the child carries none of the CLI's own git, attribution or background defaults", async () => {
  const piSessionId = "dddddddd-2222-4111-8111-111111111111";
  let captured: { options: { env?: Record<string, string>; settings?: Settings } } | undefined;
  registerClaudeSession(piSessionId, { cwd: "/tmp", customTools: [] });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(successfulMessages, (input) => { captured = input as never; }),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = { systemPrompt: "eleven prompt", messages: [user("work")], tools: [] };
    for await (const _event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) { /* drain */ }

    // What the CLI does when nothing says otherwise: a Co-Authored-By trailer on
    // every commit, a "Generated with Claude Code" PR footer, a branch-first
    // commit workflow that the workspace's own AGENTS.md then has to override,
    // and a Bash `run_in_background` parameter eleven rewrites away every call.
    assert.deepEqual(captured?.options.settings, {
      attribution: { commit: "", pr: "" },
      includeGitInstructions: false,
    });
    assert.equal(captured?.options.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1");
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("the child is told the shell its Bash tool actually runs", async () => {
  const piSessionId = "dddddddd-3333-4111-8111-111111111111";
  let captured: { options: { env?: Record<string, string> } } | undefined;
  const previous = process.env.SHELL;
  process.env.SHELL = "/bin/fish";
  registerClaudeSession(piSessionId, { cwd: "/tmp", customTools: [] });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(successfulMessages, (input) => { captured = input as never; }),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = { systemPrompt: "eleven prompt", messages: [user("work")], tools: [] };
    for await (const _event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) { /* drain */ }

    // Claude Code runs Bash under zsh or bash, but its Environment block prints
    // $SHELL verbatim. With a fish login shell the model read "fish" and wrote
    // fish syntax that the real shell rejected.
    const shell = captured?.options.env?.SHELL;
    assert.match(shell ?? "", /\/(zsh|bash)$/);
    assert.equal(captured?.options.env?.CLAUDE_CODE_SHELL, shell);
  } finally {
    unregisterClaudeSession(piSessionId);
    if (previous === undefined) delete process.env.SHELL;
    else process.env.SHELL = previous;
  }
});

test("Claude children inherit the user bus without inheriting unrelated daemon variables", async () => {
  const piSessionId = "dddddddd-4444-4111-8111-111111111111";
  const values = {
    XDG_RUNTIME_DIR: "/run/user/9000",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/9000/bus",
    ELEVEN_TEST_PRIVATE_TOKEN: "must-stay-in-the-daemon",
  };
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  let captured: { options: { env?: Record<string, string> } } | undefined;
  registerClaudeSession(piSessionId, { cwd: "/tmp", customTools: [] });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(successfulMessages, (input) => { captured = input as never; }),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = { systemPrompt: "eleven prompt", messages: [user("work")], tools: [] };
    for await (const _event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) { /* drain */ }

    assert.equal(captured?.options.env?.XDG_RUNTIME_DIR, values.XDG_RUNTIME_DIR);
    assert.equal(captured?.options.env?.DBUS_SESSION_BUS_ADDRESS, values.DBUS_SESSION_BUS_ADDRESS);
    assert.equal(captured?.options.env?.ELEVEN_TEST_PRIVATE_TOKEN, undefined);
  } finally {
    unregisterClaudeSession(piSessionId);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("claudeShell keeps a shell Claude Code can run and replaces one it cannot", () => {
  const has = (...paths: string[]) => (path: string) => paths.includes(path);
  assert.equal(claudeShell("/usr/bin/zsh", has()), "/usr/bin/zsh");
  assert.equal(claudeShell("/bin/bash", has()), "/bin/bash");
  assert.equal(claudeShell("/bin/fish", has("/usr/bin/zsh", "/bin/bash")), "/usr/bin/zsh");
  assert.equal(claudeShell("/bin/fish", has("/bin/bash")), "/bin/bash");
  assert.equal(claudeShell(undefined, has("/bin/bash")), "/bin/bash");
  assert.equal(claudeShell("/bin/fish", has()), undefined);
});

test("stopping a turn interrupts the CLI instead of only killing its transport", async () => {
  const piSessionId = "eeeeeeee-1111-4111-8111-111111111111";
  const controller = new AbortController();
  let interrupts = 0;
  let queried: (() => void) | undefined;
  const queryCalled = new Promise<void>((resolve) => { queried = resolve; });
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });

  // A CLI that keeps the stream open until it is asked to stop.
  const query = ((_input: unknown) => {
    queried?.();
    const iterator = (async function* () { await held; })();
    return Object.assign(iterator, {
      close() {},
      interrupt: async () => {
        interrupts++;
        release?.();
        return { still_queued: ["queued-1"] };
      },
      initializationResult: async () => ({ account: {} }),
    }) as unknown as Query;
  }) as never;

  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
  registerClaudeSession(piSessionId, { cwd: "/tmp", customTools: [] });
  try {
    const provider = createClaudeCodeProvider({
      query,
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = { systemPrompt: "eleven prompt", messages: [user("work")], tools: [] };
    const events: { type: string }[] = [];
    const drained = (async () => {
      for await (const event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId, signal: controller.signal })) {
        events.push(event);
      }
    })();

    await queryCalled;
    // Bound the test: the stream ends on the stop whether or not the CLI is
    // interrupted, so a regression fails the assertion instead of hanging.
    controller.signal.addEventListener("abort", () => release?.(), { once: true });
    controller.abort();
    await drained;

    assert.equal(interrupts, 1, "a stop must reach the CLI, not just kill the pipe under it");
    assert.equal(events.at(-1)?.type, "error", "the turn still ends aborted");
    // still_queued survives the interrupt and will run; Query.interrupt() has no
    // cancel_queued flag, so the least eleven can do is not hide it.
    assert.ok(
      warnings.some((line) => line.includes("queued-1")),
      `a queued message surviving the stop must be reported, got ${JSON.stringify(warnings)}`,
    );
  } finally {
    console.warn = realWarn;
    unregisterClaudeSession(piSessionId);
  }
});

/** A top-level assistant message: prose, tool calls, or both. */
function assistantMessage(
  content: unknown[],
  uuid: string,
  stopReason: string = "tool_use",
): SDKMessage {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    uuid,
    session_id: "session",
    message: {
      id: `message-${uuid}`,
      type: "message",
      role: "assistant",
      model: "claude-opus-5",
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
      content,
    },
  } as unknown as SDKMessage;
}

test("prose Claude writes before going back to work leaves the turn while it is still true", async () => {
  const piSessionId = "cccccccc-1111-4111-8111-111111111111";
  // Regression: every word of a turn used to be held until the SDK settled its
  // result and then pushed as one block. Claude Code runs its whole tool loop
  // inside one Pi turn, so "let me check the logs" reached the chat minutes
  // late, glued to the answer that made it pointless.
  const messages = [
    assistantMessage(
      [
        { type: "text", text: "Let me read the file first." },
        { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "README.md" } },
      ],
      "assistant-1",
    ),
    assistantMessage([{ type: "text", text: "Now grepping for the caller." }], "assistant-2"),
    assistantMessage(
      [{ type: "tool_use", id: "tool-2", name: "Grep", input: { pattern: "x" } }],
      "assistant-3",
    ),
    resultMessage("The caller is in bot.ts.", "result-1"),
  ];
  const prose: string[] = [];
  // Where each block of prose stood in the stream when it was settled: prose
  // that arrives after the last tool call is prose that arrived too late.
  const order: string[] = [];
  registerClaudeSession(piSessionId, { cwd: "/tmp", workspaceTools: ["read"], customTools: [] });
  try {
    observeClaudeTurn(piSessionId, { onProse: (text) => prose.push(text) });
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(messages, () => {}),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = { systemPrompt: "eleven prompt", messages: [user("who calls this?")], tools: [] };
    const events = [];
    for await (const event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) {
      events.push(event);
      if (event.type === "text_end") order.push(`text:${event.content}`);
    }

    // Only the narration that preceded work; the answer is not narration.
    assert.deepEqual(prose, ["Let me read the file first."]);
    // Prose that came with a tool call is its own block, settled before the
    // answer's — not concatenated into one final wall of text.
    assert.deepEqual(order, ["text:Let me read the file first.", "text:The caller is in bot.ts."]);
    const done = events.find((event) => event.type === "done");
    assert.deepEqual(
      done?.message.content.map((block) => (block.type === "text" ? block.text : block.type)),
      ["Let me read the file first.", "The caller is in bot.ts."],
      "the transcript keeps both, in order",
    );
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("prose already streamed is never answered a second time", async () => {
  const piSessionId = "dddddddd-1111-4111-8111-111111111111";
  // Claude's last message can carry prose and a tool call together, and then the
  // CLI settles the result with that same prose. Emitting it early and answering
  // with it would post it twice.
  const messages = [
    assistantMessage(
      [
        { type: "text", text: "Done — cleaning up." },
        { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "a" } },
      ],
      "assistant-1",
    ),
    resultMessage("Done — cleaning up.", "result-1"),
  ];
  const prose: string[] = [];
  registerClaudeSession(piSessionId, { cwd: "/tmp", workspaceTools: ["read"], customTools: [] });
  try {
    observeClaudeTurn(piSessionId, { onProse: (text) => prose.push(text) });
    const provider = createClaudeCodeProvider({
      query: scriptedQuery(messages, () => {}),
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    const context: Context = { systemPrompt: "eleven prompt", messages: [user("clean up")], tools: [] };
    const texts: string[] = [];
    for await (const event of provider.streamSimple(model, normalizeContext(context), { sessionId: piSessionId })) {
      if (event.type === "text_end") texts.push(event.content);
    }

    assert.deepEqual(prose, ["Done — cleaning up."]);
    assert.deepEqual(texts, ["Done — cleaning up."]);
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("native tool calls and results survive a runtime switch without entering Pi's execution stream", async () => {
  const sessionId = "11111111-1111-4111-8111-111111111112";
  const history: Message[] = [];
  const nativeResult = {
    type: "user", parent_tool_use_id: null, uuid: "tool-result", session_id: "session",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "the file contents", is_error: false }] },
  } as SDKMessage;
  registerClaudeSession(sessionId, {
    cwd: "/tmp", workspaceTools: ["read"], customTools: [],
    onHistory: (message) => history.push(message),
  });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery([successfulMessages[0], nativeResult, successfulMessages[1]], () => {}),
      deleteSession: (async () => {}) as never, state: fakeState(),
    });
    const events = [];
    for await (const event of provider.streamSimple(model, normalizeContext({ messages: [user("read the file")], tools: [] }), { sessionId })) events.push(event);
    assert.deepEqual(history.map((m) => m.role), ["assistant", "toolResult"]);
    const call = history[0] as AssistantMessage;
    const result = history[1] as ToolResultMessage;
    assert.deepEqual(call.content, [{ type: "toolCall", id: "tool-1", name: "Read", arguments: { file_path: "README.md" } }]);
    assert.equal(call.usage.totalTokens, 2, "the request that called the tool keeps its own usage");
    assert.equal(result.toolCallId, "tool-1");
    assert.equal(result.toolName, "Read");
    assert.deepEqual(result.content, [{ type: "text", text: "the file contents" }]);
    assert.equal(result.isError, false);
    assert.equal(events.some((event) => event.type.startsWith("toolcall")), false, "Pi must not execute native tools again");
  } finally {
    unregisterClaudeSession(sessionId);
  }
});

test("native history keeps repeated calls, parallel results, errors and images, but excludes child sessions", async () => {
  const sessionId = "11111111-1111-4111-8111-111111111113";
  const history: Message[] = [];
  const nativeCall = (id: string, parent: string | null = null) => ({
    ...successfulMessages[0], parent_tool_use_id: parent,
    message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: "same-file" } }] },
  }) as SDKMessage;
  const nativeResult = {
    type: "user", parent_tool_use_id: null, uuid: "results", session_id: "session",
    message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "second", is_error: true, content: "not found" },
      { type: "tool_result", tool_use_id: "first", content: [{ type: "image", source: { type: "base64", data: "aW1hZ2U=", media_type: "image/png" } }] },
    ] },
  } as SDKMessage;
  registerClaudeSession(sessionId, { cwd: "/tmp", customTools: [], onHistory: (message) => history.push(message) });
  try {
    const provider = createClaudeCodeProvider({
      query: scriptedQuery([
        nativeCall("first"), nativeCall("first"), nativeCall("child", "parent"), nativeCall("second"),
        nativeResult, nativeResult, successfulMessages[1],
      ], () => {}),
      deleteSession: (async () => {}) as never, state: fakeState(),
    });
    for await (const _event of provider.streamSimple(model, normalizeContext({ messages: [user("work")], tools: [] }), { sessionId })) { /* drain */ }
    assert.deepEqual(history.map((m) => m.role), ["assistant", "assistant", "toolResult", "toolResult"]);
    assert.deepEqual(history.flatMap((m) => m.role === "assistant" ? m.content.filter((c) => c.type === "toolCall").map((c) => c.id) : []), ["first", "second"]);
    const results = history.filter((m) => m.role === "toolResult");
    assert.equal(results[0].isError, true);
    assert.deepEqual(results[1].content, [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }]);
  } finally {
    unregisterClaudeSession(sessionId);
  }
});

test("each native request keeps its own usage, so the turn's last row is the real context size", async () => {
  const sessionId = "11111111-1111-4111-8111-111111111114";
  const history: Message[] = [];
  const request = (id: string, content: unknown[], usage: Record<string, number>) => ({
    type: "assistant", parent_tool_use_id: null, uuid: `${id}-${content.length}`, session_id: "session",
    message: { id, type: "message", role: "assistant", model: "claude-opus-5", content, usage, stop_reason: null, stop_sequence: null },
  }) as unknown as SDKMessage;
  const first = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 50 };
  const last = { input_tokens: 5, output_tokens: 10, cache_read_input_tokens: 1_200, cache_creation_input_tokens: 0 };
  const messages = [
    // The CLI splits one response into a message per block, each repeating its usage.
    request("first", [{ type: "text", text: "Reading." }], first),
    request("first", [{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "a" } }], first),
    { type: "user", parent_tool_use_id: null, uuid: "r", session_id: "session",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "a" }] } } as SDKMessage,
    request("last", [{ type: "text", text: "done" }], last),
    { type: "result", subtype: "success", is_error: false, result: "done", session_id: "session", duration_ms: 1, duration_api_ms: 1,
      num_turns: 2, total_cost_usd: 0.5, usage: { input_tokens: 105, output_tokens: 30, cache_read_input_tokens: 2_200, cache_creation_input_tokens: 50 },
      modelUsage: {}, permission_denials: [], uuid: "result" } as unknown as SDKMessage,
  ];
  registerClaudeSession(sessionId, { cwd: "/tmp", customTools: [], onHistory: (message) => history.push(message) });
  try {
    const provider = createClaudeCodeProvider({ query: scriptedQuery(messages, () => {}), deleteSession: (async () => {}) as never, state: fakeState() });
    let done: AssistantMessage | undefined;
    for await (const event of provider.streamSimple(model, normalizeContext({ messages: [user("work")], tools: [] }), { sessionId })) {
      if (event.type === "done") done = event.message;
    }
    const call = history[0] as AssistantMessage;
    assert.deepEqual([call.usage.input, call.usage.output, call.usage.cacheRead, call.usage.cacheWrite], [100, 20, 1_000, 50]);
    assert.deepEqual([done!.usage.input, done!.usage.output, done!.usage.cacheRead, done!.usage.cacheWrite], [5, 10, 1_200, 0]);
    assert.equal(call.usage.totalTokens + done!.usage.totalTokens, 105 + 30 + 2_200 + 50, "the turn still adds up to what the SDK billed");
    assert.equal(done!.usage.cost.total, 0.5);
  } finally {
    unregisterClaudeSession(sessionId);
  }
});

test("what subagents process is recorded apart from the answer, and a running cost is counted once", { timeout: 1_000 }, async () => {
  // Regression: a result's `usage` covers its main thread alone, while
  // `modelUsage` and `total_cost_usd` run up over the whole process. The answer
  // took the running cost of every result, so a steered turn paid its first
  // result twice, and a subagent's tokens appeared nowhere.
  const piSessionId = "cccccccc-3333-4333-8333-333333333333";
  const seen: string[] = [];
  const subagents: number[][] = [];
  const settle = (uuid: string, answered: Array<SDKUserMessage | undefined>, queued: number, main: number, all: [number, number], cost: number) => ({
    ...(resultMessage(uuid, uuid, answered, queued) as object),
    total_cost_usd: cost,
    usage: { input_tokens: main, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    modelUsage: { "claude-opus-5": { inputTokens: all[0], outputTokens: all[1], cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: cost, contextWindow: 1, maxOutputTokens: 1 } },
  }) as unknown as SDKMessage;
  registerClaudeSession(piSessionId, {
    cwd: "/tmp", workspaceTools: ["read"], customTools: [],
    onSubagentUsage: (usage) => subagents.push([usage.input, usage.output]),
  });
  try {
    const provider = createClaudeCodeProvider({
      query: ((input: { prompt: AsyncIterable<SDKUserMessage> }) => {
        const stream = input.prompt[Symbol.asyncIterator]();
        const iterator = (async function* () {
          const seed = await stream.next();
          seen.push(promptText(seed.value));
          assert.equal(steerClaudeSession(piSessionId, "and this"), true);
          const steered = await stream.next();
          seen.push(promptText(steered.value));
          // A subagent read 100 tokens and wrote 2 inside the first result;
          // the second ran on the main thread alone.
          yield settle("result-1", [seed.value], 1, 10, [110, 3], 0.3);
          yield settle("result-2", [steered.value], 0, 20, [130, 4], 0.5);
        })();
        return Object.assign(iterator, { close() {}, interrupt: async () => {}, initializationResult: async () => ({ account: {} }) }) as unknown as Query;
      }) as never,
      deleteSession: (async () => {}) as never,
      state: fakeState(),
    });
    let done: AssistantMessage | undefined;
    for await (const event of provider.streamSimple(model, normalizeContext({ messages: [user("work")], tools: [] }), { sessionId: piSessionId })) {
      if (event.type === "done") done = event.message;
    }
    assert.deepEqual(seen, ["work", "and this"]);
    assert.equal(done!.usage.input, 30, "the answer keeps the main thread's own tokens");
    assert.equal(done!.usage.cost.total, 0.5, "the last running total, not the sum of both");
    assert.deepEqual(subagents, [[100, 2]], "only what ran off the main thread, once");
  } finally {
    unregisterClaudeSession(piSessionId);
  }
});

test("background work keeps the conversation's registration through a session rebuild until it lets go", async () => {
  // Regression: a message steered into a turn made the turn rebuild its session
  // on the way out, which unregistered it, and every subagent a background
  // workflow started after that failed with "no active eleven session context".
  const { Runner } = await import("../src/agent/runner.ts");
  const ownerId = "abababab-abab-4bab-8bab-abababababab";
  const subagentId = "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd";
  const runner = new Runner() as unknown as {
    warm: Map<string, unknown>;
    hold(threadId: string): () => void;
    dropSession(threadId: string): void;
  };
  const provider = createClaudeCodeProvider({
    query: scriptedQuery(successfulMessages.slice(1), () => {}),
    deleteSession: (async () => {}) as never,
    state: fakeState(),
  });
  const nested = () => runWithClaudeSession(ownerId, async () => {
    const context: Context = { systemPrompt: "workflow subagent", messages: [user("research")], tools: [] };
    let error: string | undefined;
    for await (const event of provider.streamSimple(model, normalizeContext(context), { sessionId: subagentId })) {
      if (event.type === "error") error = event.error.errorMessage;
    }
    return error;
  });
  const warmSession = () => ({ session: { sessionId: ownerId, dispose() {} } });

  registerClaudeSession(ownerId, { cwd: "/tmp", customTools: [], workspaceTools: ["read"] });
  try {
    runner.warm.set("thread", warmSession());
    const release = runner.hold("thread");
    runner.dropSession("thread");
    assert.equal(await nested(), undefined, "the held registration outlives the dropped session");
    release();
    assert.match((await nested()) ?? "", /no active eleven session context/);

    // A rebuilt session reopening the same transcript owns the id again: a
    // later release must not take it away.
    registerClaudeSession(ownerId, { cwd: "/tmp", customTools: [], workspaceTools: ["read"] });
    runner.warm.set("thread", warmSession());
    const again = runner.hold("thread");
    runner.dropSession("thread");
    registerClaudeSession(ownerId, { cwd: "/tmp", customTools: [], workspaceTools: ["read"] });
    runner.warm.set("thread", warmSession());
    again();
    assert.equal(await nested(), undefined);
  } finally {
    unregisterClaudeSession(ownerId);
  }
});

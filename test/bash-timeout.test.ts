import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type ToolResultMessage, type TranscriptContext } from "@earendil-works/pi-ai";

const scratch = mkdtempSync(join(tmpdir(), "eleven-bash-timeout-"));
process.env.ELEVEN_STATE_DIR = join(scratch, "state");
process.env.ELEVEN_CONFIG_DIR = join(scratch, "config");
process.env.PI_CODING_AGENT_DIR = join(scratch, "pi");
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const { modelRuntime } = await import("../src/agent/pi.ts");
const { Runner } = await import("../src/agent/runner.ts");
const { bashTimeout, boundBashCalls, DEFAULT_BASH_TIMEOUT_S } = await import("../src/agent/bash-timeout.ts");

test("a bash call without a timeout gets the default, or room past its own `timeout N`", () => {
  assert.equal(bashTimeout("grep -r forró ~/.local/share/eleven/threads"), DEFAULT_BASH_TIMEOUT_S);
  assert.equal(bashTimeout("timeout 30 node eval.mjs"), DEFAULT_BASH_TIMEOUT_S);
  assert.equal(bashTimeout("cd repo && timeout 1800 node eval.mjs"), 1860);
  assert.equal(bashTimeout("LIM=500 timeout -k 10 -s KILL 1700 npm test; timeout 30m make"), 1860);
  assert.equal(bashTimeout("(timeout 2h ./render.sh)"), 7260);
  // A flag of another program, not coreutils' timeout.
  assert.equal(bashTimeout("curl --connect-timeout 3000 https://example.com"), DEFAULT_BASH_TIMEOUT_S);
});

test("the hook fills a missing timeout, keeps an explicit one, and leaves other tools alone", async () => {
  const handlers = new Map<string, (event: object) => unknown>();
  boundBashCalls({ on: (name: string, handler: (event: object) => unknown) => handlers.set(name, handler) } as never);
  const call = (toolName: string, input: Record<string, unknown>) => {
    handlers.get("tool_call")!({ type: "tool_call", toolCallId: "1", toolName, input });
    return input;
  };
  assert.equal(call("bash", { command: "sleep 1" }).timeout, DEFAULT_BASH_TIMEOUT_S);
  assert.equal(call("bash", { command: "sleep 1", timeout: 5 }).timeout, 5);
  assert.equal(call("read", { path: "x" }).timeout, undefined);
});

const model = {
  id: "shell", name: "shell", api: "bash-shell", provider: "bash", baseUrl: "local://bash",
  reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1_000,
} as Model;
const results: ToolResultMessage[] = [];
const stream = (_model: Model, context: TranscriptContext) => {
  const last = context.messages.at(-1);
  if (last?.role === "toolResult") results.push(last);
  const asked = last?.role === "user";
  const out = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    content: asked ? [{ type: "toolCall", id: "hang", name: "bash", arguments: { command: "sleep 30", timeout: 1 } }] : [{ type: "text", text: "done" }],
    api: model.api, provider: model.provider, model: model.id,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: asked ? "toolUse" : "stop", timestamp: Date.now(),
  };
  queueMicrotask(() => {
    out.push({ type: "done", reason: message.stopReason as "stop", message });
    out.end();
  });
  return out;
};
modelRuntime.registerNativeProvider({
  id: "bash", name: "Bash", baseUrl: "local://bash",
  auth: { apiKey: { name: "unused", resolve: async () => ({ auth: { apiKey: "unused" }, source: "stored" }) } },
  getModels: () => [model], stream, streamSimple: stream,
});

test("a bash call that times out tells the model how to ask for more time", async () => {
  const workspace = join(scratch, "workspace");
  mkdirSync(workspace);
  const started = Date.now();
  await new Runner().submit("thread", {
    runtime: { channel: "test", workspace: "test", workspacePath: workspace },
    sessionDir: join(scratch, "sessions"), workspacePath: workspace, tools: ["bash" as const], models: [{ model: "bash/shell" }],
    text: "run it",
  });
  assert.ok(Date.now() - started < 15_000, "the command was not killed at its timeout");
  assert.equal(results.length, 1);
  assert.equal(results[0].isError, true);
  const text = results[0].content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
  assert.match(text, /Command timed out after 1 seconds/);
  assert.match(text, /larger `timeout`/);
});

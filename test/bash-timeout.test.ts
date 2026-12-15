import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type ToolResultMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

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
  assert.equal(bashTimeout("LIM=500 timeout -k 10 -s KILL 1700 npm test; timeout 30m make"), 3560);
  assert.equal(bashTimeout("(timeout 2h ./render.sh)"), 7260);
  assert.equal(bashTimeout("timeout --kill-after 10 --signal KILL 1800 npm test"), 1860);
  assert.equal(bashTimeout("timeout --kill-after=10 --preserve-status 1800 npm test"), 1860);
  // In sequence, each job gets its own time.
  assert.equal(bashTimeout("timeout 1800 a; timeout 1800 b"), 3660);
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

test("the hint goes only on a result that ends in pi's timeout status", () => {
  const handlers = new Map<string, (event: object) => unknown>();
  boundBashCalls({ on: (name: string, handler: (event: object) => unknown) => handlers.set(name, handler) } as never);
  const hinted = (text: string) =>
    handlers.get("tool_result")!({ toolName: "bash", isError: true, content: [{ type: "text", text }] }) !== undefined;
  assert.ok(hinted("Command timed out after 600 seconds"));
  assert.ok(hinted("partial output\n\nCommand timed out after 1.5 seconds"));
  assert.ok(hinted("x\n\nCommand timed out after 600 seconds. The shell exited with code 0 after 2 seconds, but background processes it started kept writing output until the timeout."));
  // A test log that mentions a timeout is not one.
  assert.ok(!hinted("FAIL: Command timed out after 5 seconds\n1 failing\n\nCommand exited with code 1"));
});

const model = {
  id: "shell", name: "shell", api: "bash-shell", provider: "bash", baseUrl: "local://bash",
  reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1_000,
} as Model;
const results: ToolResultMessage[] = [];
let bashArguments: Record<string, unknown> = {};
const stream = (_model: Model, context: TranscriptContext) => {
  const last = context.messages.at(-1);
  if (last?.role === "toolResult") results.push(last);
  const asked = last?.role === "user";
  const out = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    content: asked ? [{ type: "toolCall", id: "hang", name: "bash", arguments: { ...bashArguments } }] : [{ type: "text", text: "done" }],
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

const toolText = (result: ToolResultMessage) => result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

test("a bash call that times out tells the model how to ask for more time", async () => {
  const workspace = join(scratch, "workspace");
  mkdirSync(workspace);
  results.length = 0;
  bashArguments = { command: "sleep 30", timeout: 1 };
  const started = Date.now();
  await new Runner().submit("thread", {
    runtime: { channel: "test", workspace: "test", workspacePath: workspace },
    sessionDir: join(scratch, "sessions"), workspacePath: workspace, tools: ["bash" as const], models: [{ model: "bash/shell" }],
    text: "run it",
  });
  assert.ok(Date.now() - started < 15_000, "the command was not killed at its timeout");
  assert.equal(results.length, 1);
  assert.equal(results[0].isError, true);
  assert.match(toolText(results[0]), /Command timed out after 1 seconds/);
  assert.match(toolText(results[0]), /larger `timeout`/);
});

// The runner test above names its timeout, so it cannot show that pi runs the
// command with the one the hook fills in. This one leaves it out, in a real pi
// session whose default is cut to a second.
test("pi runs a bash call that names no timeout with the one the hook filled in", async () => {
  const workspace = join(scratch, "bare");
  mkdirSync(workspace);
  results.length = 0;
  bashArguments = { command: "sleep 30" };
  const agentDir = join(scratch, "pi");
  const settingsManager = SettingsManager.create(workspace, agentDir);
  const resourceLoader = new DefaultResourceLoader({
    cwd: workspace, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [{ name: "bash-timeout", factory: (pi: ExtensionAPI) => boundBashCalls(pi, () => 1) }],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: workspace, agentDir, modelRuntime, model, tools: ["bash"],
    resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(workspace),
  });
  await session.bindExtensions({ mode: "print" });
  const started = Date.now();
  await session.prompt("run it");
  assert.ok(Date.now() - started < 15_000, "the command was not killed at the filled-in timeout");
  assert.equal(results.length, 1);
  assert.match(toolText(results[0]), /Command timed out after 1 seconds/);
  assert.match(toolText(results[0]), /larger `timeout`/);
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";

const scratch = mkdtempSync(join(tmpdir(), "eleven-sticky-fallback-"));
process.env.ELEVEN_STATE_DIR = join(scratch, "state");
process.env.ELEVEN_CONFIG_DIR = join(scratch, "config");
process.env.PI_CODING_AGENT_DIR = join(scratch, "pi");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude");
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const { modelRuntime } = await import("../src/agent/pi.ts");
const { Runner } = await import("../src/agent/runner.ts");

/** Models that refuse every request while listed here, the way a spent quota does. */
const down = new Set<string>();

function fakeModel(id: string): Model {
  return {
    id, name: id, api: `sticky-${id}`, provider: "sticky", baseUrl: "local://sticky",
    reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1_000,
  } as Model;
}

const models = ["lead", "fallback"].map(fakeModel);
const stream = (model: Model) => {
  const out = createAssistantMessageEventStream();
  const failing = down.has(model.id);
  const message: AssistantMessage = {
    role: "assistant", content: failing ? [] : [{ type: "text", text: `answer from ${model.id}` }],
    api: model.api, provider: model.provider, model: model.id,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: failing ? "error" : "stop", errorMessage: failing ? "usage limit reached" : undefined, timestamp: Date.now(),
  };
  queueMicrotask(() => {
    if (failing) out.push({ type: "error", reason: "error", error: message });
    else {
      out.push({ type: "text_delta", contentIndex: 0, delta: `answer from ${model.id}`, partial: message });
      out.push({ type: "done", reason: "stop", message });
    }
    out.end();
  });
  return out;
};
modelRuntime.registerNativeProvider({
  id: "sticky", name: "Sticky", baseUrl: "local://sticky",
  auth: { apiKey: { name: "unused", resolve: async () => ({ auth: { apiKey: "unused" }, source: "stored" }) } },
  getModels: () => models, stream, streamSimple: stream,
});

function setup(name: string) {
  const workspace = join(scratch, name);
  mkdirSync(workspace);
  return {
    runtime: { channel: "test", workspace: "test", workspacePath: workspace },
    sessionDir: join(scratch, `${name}-sessions`), workspacePath: workspace, tools: [],
    models: [{ model: "sticky/lead" }, { model: "sticky/fallback" }],
  };
}

test("a conversation that fell over stays on its fallback while active, and goes back to the lead after an idle hour", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-14T14:00:00Z") });
  const request = setup("sticky");
  const runner = new Runner();
  const turn = async (text: string, sessionFile?: string) => (await runner.submit("sticky", { ...request, sessionFile, text }))!;

  down.add("lead");
  const first = await turn("first");
  assert.equal(first.model, "sticky/fallback");

  down.delete("lead");
  t.mock.timers.setTime(new Date("2026-12-14T14:30:00Z").getTime());
  assert.equal((await turn("second", first.sessionFile)).model, "sticky/fallback", "a lead that recovered mid-conversation must not take it back");

  t.mock.timers.setTime(new Date("2026-12-14T15:31:00Z").getTime());
  assert.equal((await turn("third", first.sessionFile)).model, "sticky/lead");
});

test("a fallback that fails in turn hands the conversation back to the lead", async () => {
  const request = setup("sticky-back");
  const runner = new Runner();
  const turn = async (text: string, sessionFile?: string) => (await runner.submit("sticky-back", { ...request, sessionFile, text }))!;

  down.add("lead");
  const first = await turn("first");
  down.delete("lead");
  down.add("fallback");
  assert.equal((await turn("second", first.sessionFile)).model, "sticky/lead");
  down.delete("fallback");
  assert.equal((await turn("third", first.sessionFile)).model, "sticky/lead");
});

test("a conversation whose fallback failed as well starts over on the lead", async () => {
  const request = setup("sticky-spent");
  const runner = new Runner();
  const turn = (text: string, sessionFile?: string) => runner.submit("sticky-spent", { ...request, sessionFile, text });

  down.add("lead");
  const first = (await turn("first"))!;
  down.add("fallback");
  await assert.rejects(turn("second", first.sessionFile));
  down.clear();
  assert.equal((await turn("third", first.sessionFile))!.model, "sticky/lead");
});

test("a new conversation starts on the lead", async () => {
  const request = setup("sticky-new");
  const runner = new Runner();
  down.add("lead");
  await runner.submit("old-thread", { ...request, text: "first" });
  down.delete("lead");
  assert.equal((await runner.submit("new-thread", { ...request, text: "hello" }))!.model, "sticky/lead");
});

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
type FallbackRecord = import("../src/agent/sticky.ts").FallbackRecord;

/** Models that refuse every request while listed here, the way a spent quota does. */
const down = new Set<string>();
/** Every model asked, in order; a test reads and resets it per turn. */
let calls: string[] = [];
/** While set, an answer waits for it, so a test can act in the middle of a turn. */
let gate: Promise<void> | undefined;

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
  calls.push(model.id);
  const message: AssistantMessage = {
    role: "assistant", content: failing ? [] : [{ type: "text", text: `answer from ${model.id}` }],
    api: model.api, provider: model.provider, model: model.id,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: failing ? "error" : "stop", errorMessage: failing ? "usage limit reached" : undefined, timestamp: Date.now(),
  };
  void (gate ?? Promise.resolve()).then(() => {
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

function setup(name: string, plan = ["sticky/lead", "sticky/fallback"]) {
  const workspace = join(scratch, name);
  mkdirSync(workspace);
  return {
    runtime: { channel: "test", workspace: "test", workspacePath: workspace },
    sessionDir: join(scratch, `${name}-sessions`), workspacePath: workspace, tools: [],
    models: plan.map((model) => ({ model })),
  };
}

/** The thread store's part of the record: it outlives any one runner, the way it outlives a daemon. */
function durable() {
  const records = new Map<string, FallbackRecord>();
  return {
    fallbackOf: (threadId: string) => records.get(threadId),
    onFallbackChange: (threadId: string, record?: FallbackRecord) => (record ? records.set(threadId, record) : records.delete(threadId)),
  };
}

/** One turn, and the models it asked, in order. */
async function turnOn(runner: InstanceType<typeof Runner>, threadId: string, request: ReturnType<typeof setup>, text: string, sessionFile?: string) {
  calls = [];
  const result = (await runner.submit(threadId, { ...request, sessionFile, text }))!;
  return { ...result, calls };
}

test("a conversation that fell over stays on its fallback while active, and goes back to the lead after an idle hour", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-14T14:00:00Z") });
  const request = setup("sticky");
  const runner = new Runner(durable());
  const turn = (text: string, sessionFile?: string) => turnOn(runner, "sticky", request, text, sessionFile);

  down.add("lead");
  const first = await turn("first");
  assert.deepEqual(first.calls, ["lead", "fallback"]);

  down.delete("lead");
  t.mock.timers.setTime(new Date("2026-12-14T14:30:00Z").getTime());
  assert.deepEqual((await turn("second", first.sessionFile)).calls, ["fallback"], "a lead that recovered mid-conversation must not take it back");

  t.mock.timers.setTime(new Date("2026-12-14T15:31:00Z").getTime());
  assert.deepEqual((await turn("third", first.sessionFile)).calls, ["lead"]);
});

test("a turn that outlasts the idle window keeps the conversation on its fallback", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-14T14:00:00Z") });
  const request = setup("sticky-long");
  const runner = new Runner(durable());
  const turn = (text: string, sessionFile?: string) => turnOn(runner, "sticky-long", request, text, sessionFile);

  down.add("lead");
  const first = await turn("first");
  down.delete("lead");

  t.mock.timers.setTime(new Date("2026-12-14T14:59:00Z").getTime());
  let release!: () => void;
  gate = new Promise((resolve) => (release = resolve));
  const second = turn("second", first.sessionFile);
  await new Promise((resolve) => setImmediate(resolve));
  // The sweep runs mid-turn, past the hour since the last answer.
  t.mock.timers.setTime(new Date("2026-12-14T15:01:00Z").getTime());
  (runner as unknown as { evictIdleSessions(): void }).evictIdleSessions();
  t.mock.timers.setTime(new Date("2026-12-14T15:03:00Z").getTime());
  gate = undefined;
  release();
  assert.deepEqual((await second).calls, ["fallback"]);

  t.mock.timers.setTime(new Date("2026-12-14T15:04:00Z").getTime());
  assert.deepEqual((await turn("third", first.sessionFile)).calls, ["fallback"], "a minute idle is not an idle hour");
});

test("an entry the catalog does not know does not hand the conversation back to the lead", async () => {
  const request = setup("sticky-unknown", ["sticky/lead", "sticky/nowhere", "sticky/fallback"]);
  const runner = new Runner(durable());
  const turn = (text: string, sessionFile?: string) => turnOn(runner, "sticky-unknown", request, text, sessionFile);

  down.add("lead");
  const first = await turn("first");
  assert.deepEqual(first.calls, ["lead", "fallback"]);
  down.delete("lead");
  assert.deepEqual((await turn("second", first.sessionFile)).calls, ["fallback"]);
});

test("a restarted daemon resumes the conversation on its fallback until the idle hour passes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-14T14:00:00Z") });
  const request = setup("sticky-restart");
  const store = durable();

  down.add("lead");
  const first = await turnOn(new Runner(store), "sticky-restart", request, "first");
  down.delete("lead");

  t.mock.timers.setTime(new Date("2026-12-14T14:01:00Z").getTime());
  assert.deepEqual((await turnOn(new Runner(store), "sticky-restart", request, "second", first.sessionFile)).calls, ["fallback"]);

  t.mock.timers.setTime(new Date("2026-12-14T15:02:00Z").getTime());
  assert.deepEqual((await turnOn(new Runner(store), "sticky-restart", request, "third", first.sessionFile)).calls, ["lead"]);
});

test("a fallback that fails in turn hands the conversation back to the lead", async () => {
  const request = setup("sticky-back");
  const runner = new Runner(durable());
  const turn = (text: string, sessionFile?: string) => turnOn(runner, "sticky-back", request, text, sessionFile);

  down.add("lead");
  const first = await turn("first");
  down.delete("lead");
  down.add("fallback");
  assert.deepEqual((await turn("second", first.sessionFile)).calls, ["fallback", "lead"]);
  down.delete("fallback");
  assert.deepEqual((await turn("third", first.sessionFile)).calls, ["lead"]);
});

test("a conversation whose fallback failed as well starts over on the lead", async () => {
  const request = setup("sticky-spent");
  const runner = new Runner(durable());
  const turn = (text: string, sessionFile?: string) => turnOn(runner, "sticky-spent", request, text, sessionFile);

  down.add("lead");
  const first = await turn("first");
  down.add("fallback");
  await assert.rejects(turn("second", first.sessionFile));
  down.clear();
  assert.deepEqual((await turn("third", first.sessionFile)).calls, ["lead"]);
});

test("a new conversation starts on the lead", async () => {
  const request = setup("sticky-new");
  const runner = new Runner(durable());
  down.add("lead");
  await turnOn(runner, "old-thread", request, "first");
  down.delete("lead");
  assert.deepEqual((await turnOn(runner, "new-thread", request, "hello")).calls, ["lead"]);
});

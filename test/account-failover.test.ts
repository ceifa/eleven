import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";

// Node runs each test file in a process of its own, so pointing these at a
// scratch dir before the modules load keeps every account off the real disk.
const scratch = mkdtempSync(join(tmpdir(), "eleven-account-failover-"));
process.env.ELEVEN_STATE_DIR = join(scratch, "state");
process.env.ELEVEN_CONFIG_DIR = join(scratch, "config");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude");
process.env.PI_CODING_AGENT_DIR = join(scratch, "pi");
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const { accountDir } = await import("../src/accounts.ts");
const { modelRuntime } = await import("../src/agent/pi.ts");
const { Runner } = await import("../src/agent/runner.ts");
const { QuotaCooldowns } = await import("../src/agent/cooldown.ts");
const { accountFailure } = await import("../src/agent/turn.ts");
const { accountNotice } = await import("../src/channels/failover.ts");

test("account failures are told apart from request failures, in the wording providers use", () => {
  for (const quota of [
    "Codex error: The usage limit has been reached",
    "You've hit your 5-hour limit · resets 1:30pm (America/Sao_Paulo)",
    "You've hit your weekly limit · resets Nov 19, 9am (America/Sao_Paulo)",
    "You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit",
    'Kiro API error: {"message":"You have reached the limit.","reason":"MONTHLY_REQUEST_COUNT"}',
  ]) assert.equal(accountFailure(quota), "quota", quota);
  for (const auth of [
    "OAuth refresh failed for kiro: Token refresh failed: 400",
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    "No API key for provider: github-copilot",
  ]) assert.equal(accountFailure(auth), "auth", auth);
  for (const other of ["Claude Code process exited with code 1", "empty response from kiro/claude-opus-5-5"]) {
    assert.equal(accountFailure(other), undefined, other);
  }
});

test("a dead login is announced once a day, with where the turn went and how to sign back in", () => {
  const failover = {
    from: { model: "kiro/claude-opus-5-5" },
    to: { model: "kiro/claude-opus-5-5", account: "samara" },
    error: "provider error on kiro/claude-opus-5-5: OAuth refresh failed for kiro: Token refresh failed: 400",
  };

  const notice = accountNotice(failover, "Mon Dec 14 2026");
  assert.match(notice ?? "", /The kiro login failed — run `pi` and `\/login`\. Continuing on claude-opus-5-5 \(samara\)\./);
  assert.equal(accountNotice(failover, "Mon Dec 14 2026"), undefined);
  assert.ok(accountNotice(failover, "Tue Dec 15 2026"));

  const spent = { from: { model: "claude-code/opus", account: "wiv" }, to: { model: "codex/gpt" }, error: "You've hit your 5-hour limit" };
  assert.match(accountNotice(spent, "Mon Dec 14 2026") ?? "", /The claude-code \(wiv\) login is out of quota\. Continuing on gpt\./);
  assert.equal(accountNotice({ ...spent, from: { model: "claude-code/sonnet" }, error: "process exited" }, "Mon Dec 14 2026"), undefined);
});

test("a spent login sits out until the reset its provider reports, and comes back after", async () => {
  let report!: (at: number | undefined) => void;
  const cooldowns = new QuotaCooldowns(() => new Promise((resolve) => (report = resolve)));
  const spent = { entry: { model: "kiro/opus" } };
  const other = { entry: { model: "kiro/opus", account: "spare" } };
  const now = 1_000_000;

  cooldowns.note(spent.entry, "OAuth refresh failed for kiro", now);
  assert.deepEqual(cooldowns.ready([spent, other], now), [spent, other], "a dead login is not a spent quota");

  cooldowns.note(spent.entry, "You have reached the limit. MONTHLY_REQUEST_COUNT", now);
  assert.deepEqual(cooldowns.ready([spent, other], now), [other]);
  report(now + 5 * 60 * 60 * 1000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(cooldowns.ready([spent, other], now + 4 * 60 * 60 * 1000), [other]);
  assert.deepEqual(cooldowns.ready([spent, other], now + 5 * 60 * 60 * 1000), [spent, other]);
  assert.deepEqual(cooldowns.ready([spent], now), [spent], "a plan of only spent logins still runs");
});

test("a turn that falls over a spent login says so, and the next turn skips it", async () => {
  const model = {
    id: "m", name: "Fake", api: "fake-quota", provider: "fake-quota", baseUrl: "local://fake", reasoning: false,
    input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1_000,
  } as Model;
  const attempts: (string | undefined)[] = [];
  const stream = (_model: unknown, _context: unknown, options?: { apiKey?: string }) => {
    attempts.push(options?.apiKey);
    const events = createAssistantMessageEventStream();
    const output = {
      role: "assistant" as const, content: [] as { type: "text"; text: string }[], api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop" as "stop" | "error", errorMessage: undefined as string | undefined, timestamp: Date.now(),
    };
    queueMicrotask(() => {
      events.push({ type: "start", partial: output });
      if (options?.apiKey === "sk-spent") {
        output.stopReason = "error";
        output.errorMessage = 'Kiro API error: {"message":"You have reached the limit.","reason":"MONTHLY_REQUEST_COUNT"}';
        events.push({ type: "error", reason: "error", error: output });
      } else {
        const text = `answered with ${options?.apiKey}`;
        output.content.push({ type: "text", text });
        events.push({ type: "text_start", contentIndex: 0, partial: output });
        events.push({ type: "text_delta", contentIndex: 0, delta: text, partial: output });
        events.push({ type: "text_end", contentIndex: 0, content: text, partial: output });
        events.push({ type: "done", reason: "stop", message: output });
      }
      events.end();
    });
    return events;
  };
  modelRuntime.registerNativeProvider({
    id: "fake-quota", name: "Fake", baseUrl: "local://fake",
    auth: { apiKey: { name: "fake key", resolve: async ({ credential }) => credential?.key ? { auth: { apiKey: credential.key }, source: "stored" } : undefined } },
    getModels: () => [model],
    stream: stream as never,
    streamSimple: stream as never,
  });
  for (const [account, key] of [["spent", "sk-spent"], ["fresh", "sk-fresh"]]) {
    mkdirSync(accountDir(account), { recursive: true });
    writeFileSync(join(accountDir(account), "auth.json"), JSON.stringify({ "fake-quota": { type: "api_key", key } }));
  }

  const workspace = mkdtempSync(join(scratch, "workspace-"));
  const runner = new Runner();
  const failovers: unknown[] = [];
  const turn = (thread: string) => runner.submit(thread, {
    runtime: { channel: "test", workspace: "test", workspacePath: workspace },
    models: [{ model: "fake-quota/m", account: "spent" }, { model: "fake-quota/m", account: "fresh" }],
    sessionDir: join(workspace, "sessions"),
    workspacePath: workspace,
    tools: [],
    text: "hi",
  }, { onFailover: (failover) => failovers.push(failover) });

  assert.equal((await turn("one"))?.text, "answered with sk-fresh");
  assert.deepEqual(failovers, [{
    from: { model: "fake-quota/m", account: "spent" },
    to: { model: "fake-quota/m", account: "fresh" },
    error: 'provider error on fake-quota/m: Kiro API error: {"message":"You have reached the limit.","reason":"MONTHLY_REQUEST_COUNT"}',
  }]);

  attempts.length = 0;
  assert.equal((await turn("two"))?.text, "answered with sk-fresh");
  assert.deepEqual(attempts, ["sk-fresh"]);
  assert.equal(failovers.length, 1);
});

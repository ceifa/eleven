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
const { pickReset, QuotaCooldowns } = await import("../src/agent/cooldown.ts");
const { accountFailure, TurnFailure } = await import("../src/agent/turn.ts");
const { AccountNotices, accountNotice, FailoverOffers } = await import("../src/channels/failover.ts");
const { runChatTurn } = await import("../src/channels/turn.ts");
const { logger } = await import("../src/log.ts");

test("account failures are told apart from request failures, in the wording providers use", () => {
  for (const quota of [
    "Codex error: The usage limit has been reached",
    "You've hit your 5-hour limit · resets 1:30pm (America/Sao_Paulo)",
    "You've hit your weekly limit · resets Nov 19, 9am (America/Sao_Paulo)",
    "You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit",
    'Kiro API error: {"message":"You have reached the limit.","reason":"MONTHLY_REQUEST_COUNT"}',
    "provider error on openai/gpt-4o: 402 status code (no body)",
    "provider error on kiro/claude-opus-5-5: Kiro API error: 402 Payment Required ",
    "402 Insufficient credits",
    "request failed with HTTP 402",
  ]) assert.equal(accountFailure(quota), "quota", quota);
  for (const auth of [
    "OAuth refresh failed for kiro: Token refresh failed: 400",
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    "No API key for provider: github-copilot",
    "Error: No API key found for kiro.\n\nUse /login to log into a provider",
    'Authentication failed for "kiro". Credentials may have expired or network is unavailable. Run \'/login kiro\' to re-authenticate.',
    "Provider is not configured: kiro",
  ]) assert.equal(accountFailure(auth), "auth", auth);
  for (const other of [
    "Claude Code process exited with code 1",
    "empty response from kiro/claude-opus-5-5",
    "provider error on kiro/claude-opus-5-5: Kiro API error: 400 Bad Request The image was specified using the image/png media type",
    "Kiro API error: context_length_exceeded (400 Input is too long)",
    "Kiro API error: request window retry budget exhausted (USER_REQUEST_RATE_EXCEEDED)",
    "429 Too Many Requests: Rate limit reached for requests",
    "the agent read 402 files before the stream dropped",
  ]) assert.equal(accountFailure(other), undefined, other);
});

test("a login's notice says where the turn went and how to sign back in, never the provider's error", () => {
  const dead = accountNotice({ from: { model: "kiro/claude-opus-5-5" }, to: { model: "kiro/claude-opus-5-5", account: "samara" }, reason: "auth" });
  assert.equal(dead, "⚠️ The kiro login stopped working — to sign it back in, run `pi` and `/login`. Running on claude-opus-5-5 (samara) meanwhile.");

  const spent = accountNotice({ from: { model: "claude-code/opus", account: "wiv" }, to: { model: "codex/gpt" }, reason: "quota" });
  assert.match(spent, /^⚠️ The claude-code \(wiv\) login is out of quota\. Signing in again won't bring the quota back; only to put another subscription on it, run `eleven login claude-code wiv`\. Running on gpt meanwhile\.$/);
  const until = new Date(2026, 11, 14, 14, 30).getTime();
  assert.match(accountNotice({ from: { model: "kiro/opus" }, to: { model: "codex/gpt" }, reason: "quota", until }), /out of quota until (Mon 14 Dec )?14:30\./);
});

test("a login is announced once a day, and a notice the chat rejected is sent again", async () => {
  const notices = new AccountNotices();
  const change = { from: { model: "kiro/opus" }, to: { model: "kiro/opus", account: "spare" }, reason: "auth" as const };
  const sent: string[] = [];
  const send = async (text: string) => { sent.push(text); };

  await assert.rejects(notices.announce(change, async () => { throw new Error("chat offline"); }, "Mon Dec 14 2026"), /chat offline/);
  assert.equal(await notices.announce(change, send, "Mon Dec 14 2026"), true);
  assert.equal(await notices.announce(change, send, "Mon Dec 14 2026"), false);
  assert.equal(await notices.announce({ ...change, from: { model: "kiro/sonnet" } }, send, "Mon Dec 14 2026"), false, "same login, another model");
  assert.equal(await notices.announce(change, send, "Tue Dec 15 2026"), true);
  assert.equal(sent.length, 2);

  // Two turns failing together send one notice between them.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const both = [
    notices.announce(change, async (text) => { await held; sent.push(text); }, "Wed Dec 16 2026"),
    notices.announce(change, send, "Wed Dec 16 2026"),
  ];
  release();
  assert.deepEqual(await Promise.all(both), [true, false]);
});

test("a spent login sits out until the reset its provider reports, and a plan of only spent logins runs nothing", async () => {
  let report!: (reset: { at: number; model?: string } | undefined) => void;
  const cooldowns = new QuotaCooldowns(() => new Promise((resolve) => (report = resolve)));
  const spent = { entry: { model: "kiro/opus" } };
  const other = { entry: { model: "kiro/opus", account: "spare" } };
  const now = 1_000_000;

  cooldowns.note(spent.entry, "OAuth refresh failed for kiro", now);
  assert.deepEqual(cooldowns.ready([spent, other], now), [spent, other], "a dead login is not a spent quota");

  cooldowns.note(spent.entry, "You have reached the limit. MONTHLY_REQUEST_COUNT", now);
  assert.deepEqual(cooldowns.ready([spent, other], now), [other]);
  assert.equal(cooldowns.benched(spent.entry, now)?.known, false, "the default bench is a guess");
  report({ at: now + 5 * 60 * 60 * 1000 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(cooldowns.benched(spent.entry, now), { until: now + 5 * 60 * 60 * 1000, known: true });
  assert.deepEqual(cooldowns.ready([spent, other], now + 4 * 60 * 60 * 1000), [other]);
  assert.deepEqual(cooldowns.ready([spent, other], now + 5 * 60 * 60 * 1000), [spent, other]);
  assert.deepEqual(cooldowns.ready([spent], now + 60_000), [], "nothing is tried while every login is spent");
});

test("a window that limits one model family benches only that family on the login", async () => {
  let report!: (reset: { at: number; model?: string } | undefined) => void;
  const cooldowns = new QuotaCooldowns(() => new Promise((resolve) => (report = resolve)));
  const opus = { entry: { model: "claude-code/opus", account: "wiv" } };
  const sonnet = { entry: { model: "claude-code/sonnet", account: "wiv" } };
  const now = 1_000_000;

  cooldowns.note(opus.entry, "You've hit your weekly limit", now);
  assert.deepEqual(cooldowns.ready([opus, sonnet], now), [], "until the provider says otherwise, the whole login waits");
  report({ at: now + 3 * 24 * 60 * 60 * 1000, model: "opus" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(cooldowns.ready([opus, sonnet], now), [sonnet]);
});

test("a spent quota waits for the windows behind the failure, not for every window at 100%", () => {
  const hour = 60 * 60 * 1000;
  const windows = [
    { label: "5-hour", usedPercent: 100, resetAt: 2 * hour },
    { label: "7-day", usedPercent: 40, resetAt: 90 * hour },
    { label: "Opus weekly", usedPercent: 100, resetAt: 72 * hour, model: "opus" },
  ];
  assert.deepEqual(pickReset(windows, "claude-code/sonnet", "You've hit your 5-hour limit"), { at: 2 * hour });
  assert.deepEqual(pickReset(windows, "claude-code/sonnet", "usage limit"), { at: 2 * hour }, "Opus's window doesn't hold Sonnet back");
  assert.deepEqual(pickReset(windows, "claude-code/opus", "You've hit your weekly limit"), { at: 72 * hour, model: "opus" });
  assert.deepEqual(pickReset(windows, "claude-code/opus", "usage limit"), { at: 72 * hour });
  assert.equal(pickReset([{ label: "5-hour", usedPercent: 80, resetAt: hour }], "claude-code/opus", "usage limit"), undefined);
});

test("a spent login drops every model on it from the turn, the next turn skips it and says so, and an all-spent plan runs nothing", async () => {
  const model = (id: string) => ({
    id, name: id, api: "fake-quota", provider: "fake-quota", baseUrl: "local://fake", reasoning: false,
    input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1_000,
  }) as Model;
  const attempts: string[] = [];
  const stream = (called: Model, _context: unknown, options?: { apiKey?: string }) => {
    attempts.push(`${called.id}:${options?.apiKey}`);
    const events = createAssistantMessageEventStream();
    const output = {
      role: "assistant" as const, content: [] as { type: "text"; text: string }[], api: called.api, provider: called.provider, model: called.id,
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
    getModels: () => [model("opus"), model("sonnet")],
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
  const switches: unknown[] = [];
  const turn = (thread: string, models: { model: string; account?: string }[]) => runner.submit(thread, {
    runtime: { channel: "test", workspace: "test", workspacePath: workspace },
    models,
    sessionDir: join(workspace, "sessions"),
    workspacePath: workspace,
    tools: [],
    text: "hi",
  }, { onFailover: (failover) => failovers.push(failover), onAccountSwitch: (change) => switches.push(change) });
  const plan = [
    { model: "fake-quota/opus", account: "spent" },
    { model: "fake-quota/sonnet", account: "spent" },
    { model: "fake-quota/opus", account: "fresh" },
  ];

  assert.equal((await turn("one", plan))?.text, "answered with sk-fresh");
  assert.deepEqual(attempts, ["opus:sk-spent", "opus:sk-fresh"], "Sonnet on the spent login is never tried");
  const error = 'provider error on fake-quota/opus: Kiro API error: {"message":"You have reached the limit.","reason":"MONTHLY_REQUEST_COUNT"}';
  assert.deepEqual(failovers, [{ from: plan[0], to: plan[2], error }]);
  assert.deepEqual(switches, [{ from: plan[0], to: plan[2], reason: "quota" }]);

  attempts.length = 0;
  switches.length = 0;
  assert.equal((await turn("two", plan))?.text, "answered with sk-fresh");
  assert.deepEqual(attempts, ["opus:sk-fresh"]);
  assert.equal(failovers.length, 1, "a skipped login abandons no attempt");
  assert.deepEqual(switches, [{ from: plan[0], to: plan[2], reason: "quota" }], "the turn still says whose subscription it runs on");

  attempts.length = 0;
  await assert.rejects(turn("three", plan.slice(0, 2)), /every login in the plan is out of quota — the first is back at \d\d:\d\d/);
  assert.deepEqual(attempts, [], "no provider is called while every login is spent");
});

/** A chat turn whose gateway does what `handle` says, recording what reached the chat. */
function chatTurn(handle: (events: NonNullable<Parameters<Parameters<typeof runChatTurn>[0]["gateway"]["handle"]>[0]["events"]>, deliver: (text: string) => Promise<void>) => Promise<void>, autoFailover = true) {
  const chat: { text: string; silent?: boolean }[] = [];
  const answers: string[] = [];
  const turn = {
    gateway: {
      hasPendingReply: () => false,
      queueReply: (_id: string, _key: string, text: string) => answers.push(text),
      handle: async (incoming: { events?: never; deliver?: (result: never, threadId: string) => Promise<void> }) =>
        handle(incoming.events!, (text) => incoming.deliver!({ text, status: "completed" } as never, "thread")),
    } as never,
    sessionKey: "telegram:test:1",
    text: "question",
    images: [],
    incoming: {},
    sent: new Set<string>(),
    status: { start() {}, panels() {}, tool() {}, retry() {}, async finish() {}, cancel() {} },
    send: async (text: string, options: { silent?: boolean }) => { chat.push({ text, silent: options.silent }); },
    failovers: new FailoverOffers<undefined>(),
    replay: undefined,
    autoFailover: () => autoFailover,
    log: logger("account-failover-test"),
  };
  return { turn, chat, answers };
}

test("a chat turn that opens on another login because the plan's is benched says so, and keeps its prose", async () => {
  const { turn, chat, answers } = chatTurn(async (events, deliver) => {
    events.onAccountSwitch!({ from: { model: "kiro/opus", account: "benched" }, to: { model: "codex/gpt" }, reason: "quota" });
    events.onDelta!("the answer");
    events.onAssistantText!();
    await deliver("the answer");
  });
  await runChatTurn(turn);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(chat, [{ text: accountNotice({ from: { model: "kiro/opus", account: "benched" }, to: { model: "codex/gpt" }, reason: "quota" }), silent: undefined }]);
  assert.deepEqual(answers, ["the answer"]);
});

test("a login that dies after tools ran is announced when auto-failover continues the turn, then goes quiet for the day", async () => {
  const failed = { model: "kiro/opus", account: "after-tools" };
  const next = { model: "kiro/opus", account: "reserve" };
  const failure = () => new TurnFailure("provider error on kiro/opus: OAuth refresh failed for kiro: refresh_token=rt-secret-123", failed, [next]);

  const first = chatTurn(async () => { throw failure(); });
  const retry = await runChatTurn(first.turn);
  assert.deepEqual(retry?.models, [next]);
  assert.deepEqual(first.chat, [{ text: accountNotice({ from: failed, to: next, reason: "auth" }), silent: undefined }]);

  const second = chatTurn(async () => { throw failure(); });
  await runChatTurn(second.turn);
  assert.equal(second.chat.length, 1);
  assert.equal(second.chat[0]!.silent, true, "already announced today: a footnote");
  assert.match(second.chat[0]!.text, /^⚠️ The kiro \(after-tools\) login stopped working — to sign it back in, run `eleven login kiro after-tools`\. Continuing on opus \(reserve\)\.$/);
  for (const { text } of [...first.chat, ...second.chat]) assert.doesNotMatch(text, /rt-secret/);
});

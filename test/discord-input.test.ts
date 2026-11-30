import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MessageType } from "discord-api-types/v10";

const stateDir = mkdtempSync(join(tmpdir(), "eleven-discord-input-"));
process.env.ELEVEN_STATE_DIR = stateDir;
const { startDiscordBot } = await import("../src/channels/discord/bot.ts");
const { Bursts } = await import("../src/channels/burst.ts");
const { Conversations } = await import("../src/channels/conversations.ts");
test.after(() => rmSync(stateDir, { recursive: true, force: true }));

async function capture(t: TestContext, type: MessageType, content: string) {
  const enqueued: { target: { triggerMessageId?: string } }[] = [];
  if (content === "/stop") t.mock.method(Conversations.prototype, "command", async () => "Stopped");
  t.mock.method(Bursts.prototype, "enqueue", (_key, target) => { enqueued.push({ target }); });
  const calls: string[] = [];
  const rest = {
    get: async () => ({}),
    request: async (_method: string, path: string) => { calls.push(path); return {}; },
  };
  const gateway = Object.assign(new EventEmitter(), { ready: true, lastAckAt: Date.now(), start() {}, stop() {} });
  const config = { type: "discord", name: "home", users: { U: {} } };
  const bot = startDiscordBot("home", "test", {
    gateway: { threads: { list: () => [] } }, pairing: {},
    botConfig: () => config, workspace: () => undefined,
    transcribeCommand: () => undefined, autoFailover: () => false,
    updateGroup: () => {}, updateUser: () => {},
  } as never, { rest, gateway } as never);
  const dispatch = (id: string, type: MessageType, content: string) => gateway.emit("dispatch", {
    t: "MESSAGE_CREATE", d: {
      id, type, channel_id: "C", content, mentions: [], mention_roles: [], attachments: [],
      author: { id: "U", username: "fixture", discriminator: "0", global_name: null, avatar: null },
    },
  });
  try {
    gateway.emit("ready", { user: { id: "BOT", username: "test" }, application: { id: "APP" }, guilds: [] });
    dispatch("123", type, content);
    dispatch("124", MessageType.Default, "Control message");
    for (let i = 0; i < 50 && !enqueued.some(({ target }) => target.triggerMessageId === "124"); i++) await delay(10);
    assert.ok(enqueued.some(({ target }) => target.triggerMessageId === "124"), "the following user message reaches the burst");
    return { enqueued, calls };
  } finally {
    await bot.stop();
  }
}

for (const type of [MessageType.Default, MessageType.Reply]) {
  test(`user message type ${type} retains its reply target`, async (t) => {
    const { enqueued, calls } = await capture(t, type, "Ordinary user text");
    assert.deepEqual(enqueued.map(({ target }) => target.triggerMessageId), ["123", "124"]);
    assert.ok(calls.some((path) => path.includes("/messages/123/reactions/")));
  });
}

for (const type of [MessageType.ThreadCreated, MessageType.ThreadStarterMessage, MessageType.ChannelPinnedMessage, MessageType.UserJoin]) {
  test(`system message type ${type} cannot start a turn or receive an acknowledgement`, async (t) => {
    const { enqueued, calls } = await capture(t, type, "Nonempty system event");
    assert.deepEqual(enqueued.map(({ target }) => target.triggerMessageId), ["124"]);
    assert.ok(!calls.some((path) => path.includes("/messages/123/")));
  });
}

test("a system event cannot invoke a text command", async (t) => {
  const { enqueued, calls } = await capture(t, MessageType.ThreadCreated, "/stop");
  assert.deepEqual(enqueued.map(({ target }) => target.triggerMessageId), ["124"]);
  assert.ok(!calls.some((path) => path.endsWith("/messages")), "no command response is sent");
});

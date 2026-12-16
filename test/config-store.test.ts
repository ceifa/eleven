import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

// Node runs each test file in a process of its own, so pointing these at a
// scratch dir before the modules load keeps the real config and state off limits.
const scratch = mkdtempSync(join(tmpdir(), "eleven-config-"));
process.env.ELEVEN_CONFIG_DIR = scratch;
process.env.ELEVEN_STATE_DIR = join(scratch, "state");
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const { ConfigStore } = await import("../src/config.ts");
const { Channels } = await import("../src/channels/index.ts");
const { BotPool } = await import("../src/channels/bots.ts");
const { PairingStore } = await import("../src/channels/pairing.ts");
const { configRoutes } = await import("../src/dashboard/routes/config.ts");
const { errorStatus } = await import("../src/dashboard/http.ts");
const file = join(scratch, "eleven.json");
const write = (config: object) => writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
const onDisk = () => JSON.parse(readFileSync(file, "utf8"));
const within = <T>(promise: Promise<T>, ms = 3000) =>
  Promise.race([promise, sleep(ms).then(() => assert.fail(`nothing happened within ${ms} ms`))]);

const channel = { type: "telegram", name: "main", token: "t", groups: { "-1": { title: "old" } } };
const withChannel = (models: string) => ({ models: [{ model: models }], workspaces: { agent: { path: "/tmp", channels: [channel] } } });

test("a save never writes over an edit made to the file since it was read", () => {
  write({ models: [{ model: "a/one" }], workspaces: {} });
  const store = new ConfigStore();
  write({ models: [{ model: "a/two" }], workspaces: {} });

  const stale = structuredClone(store.raw);
  stale.autoFailover = true;
  assert.throws(() => store.save(stale), /edited on disk/);
  assert.deepEqual(onDisk().models, [{ model: "a/two" }]);
  assert.deepEqual(store.resolved.models, [{ model: "a/two" }]);

  const fresh = structuredClone(store.raw);
  fresh.autoFailover = true;
  store.save(fresh);
  assert.deepEqual(onDisk(), { ...fresh });
});

test("a copy read at an older revision is refused even once the store has adopted the edit", async () => {
  write({ models: [{ model: "a/one" }], workspaces: {} });
  const store = new ConfigStore();
  store.watch();
  const read = store.revision;
  const changed = once(store, "change");
  write({ models: [{ model: "a/two" }], workspaces: {} });
  await within(changed);

  const stale = { ...structuredClone(store.raw), models: [{ model: "a/one" }], autoFailover: true };
  assert.throws(() => store.save(stale, read), /changed since this copy was read/);
  assert.deepEqual(onDisk().models, [{ model: "a/two" }]);
  store.save({ ...structuredClone(store.raw), autoFailover: true }, store.revision);
  assert.equal(onDisk().autoFailover, true);
});

test("an edit made on disk reaches the running store", async () => {
  write({ models: [{ model: "a/one" }], workspaces: {} });
  const store = new ConfigStore();
  store.watch();
  const changed = once(store, "change");
  write({ models: [{ model: "a/three" }], workspaces: {} });
  await within(changed);
  assert.deepEqual(store.resolved.models, [{ model: "a/three" }]);
});

test("a pairing approval refused by an edit on disk keeps the request", async () => {
  write(withChannel("a/one"));
  const store = new ConfigStore();
  const pairing = new PairingStore();
  const { request } = pairing.request({ kind: "dm", bot: "main", userId: "42", chatId: "42", name: "Ana" });
  const channels = new Channels(store, pairing, []);
  write(withChannel("a/two"));

  await assert.rejects(() => channels.approvePairing(request.id), /edited on disk/);
  assert.deepEqual(pairing.list().map((r) => r.id), [request.id]);
  assert.deepEqual(onDisk().models, [{ model: "a/two" }]);

  await channels.approvePairing(request.id);
  assert.deepEqual(pairing.list(), []);
  assert.deepEqual(onDisk().workspaces.agent.channels[0].users, { "42": { name: "Ana" } });
  assert.deepEqual(onDisk().models, [{ model: "a/two" }]);
});

test("registry upkeep from live traffic shrugs off a refused save", () => {
  write(withChannel("a/one"));
  const store = new ConfigStore();
  let deps: { updateGroup: (id: string, mutate: (group: { title?: string }) => boolean) => void } | undefined;
  new BotPool("telegram", store, {} as never, (_name, _token, given) => ((deps = given), { stop: async () => {} }));
  write(withChannel("a/two"));

  assert.doesNotThrow(() => deps!.updateGroup("-1", (group) => ((group.title = "renamed"), true)));
  assert.deepEqual(onDisk().models, [{ model: "a/two" }]);
  assert.equal(onDisk().workspaces.agent.channels[0].groups["-1"].title, "old");
});

test("the dashboard's save of a stale copy is a conflict, not a bad request", async () => {
  write({ models: [{ model: "a/one" }], workspaces: {} });
  const store = new ConfigStore();
  const routes = configRoutes({ config: store } as never);
  const route = (method: string) => routes.find((r) => r.method === method && r.pattern === "/config")!;
  let answer: { status: number; payload: { revision: string } & Record<string, unknown> } | undefined;
  const send = (status: number, payload: never) => void (answer = { status, payload });
  const put = (payload: object) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), { headers: {} });
    return route("PUT").handler({ req, send } as never);
  };

  await route("GET").handler({ send } as never);
  const copy = answer!.payload;
  store.save({ ...structuredClone(store.raw), models: [{ model: "a/two" }] });

  const refused = await Promise.resolve(put({ ...copy, autoFailover: true })).catch((error) => error);
  assert.equal(errorStatus(refused), 409);
  assert.deepEqual(onDisk().models, [{ model: "a/two" }]);

  await route("GET").handler({ send } as never);
  await put({ ...answer!.payload, autoFailover: true });
  assert.equal(answer!.status, 200);
  assert.equal(onDisk().autoFailover, true);
  assert.equal("revision" in onDisk(), false);
});

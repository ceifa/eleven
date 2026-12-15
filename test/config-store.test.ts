import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Node runs each test file in a process of its own, so pointing this at a
// scratch dir before the module loads keeps the real config off limits.
const scratch = mkdtempSync(join(tmpdir(), "eleven-config-"));
process.env.ELEVEN_CONFIG_DIR = scratch;
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const { ConfigStore } = await import("../src/config.ts");
const file = join(scratch, "eleven.json");
const write = (config: object) => writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
const onDisk = () => JSON.parse(readFileSync(file, "utf8"));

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

test("an edit made on disk reaches the running store", async () => {
  write({ models: [{ model: "a/one" }], workspaces: {} });
  const store = new ConfigStore();
  const changed = once(store, "change");
  write({ models: [{ model: "a/three" }], workspaces: {} });
  await changed;
  assert.deepEqual(store.resolved.models, [{ model: "a/three" }]);
});

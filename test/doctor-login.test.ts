import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";

// Node runs each test file in a process of its own, so pointing these at a
// scratch dir before the modules load keeps every login off the real disk.
const scratch = mkdtempSync(join(tmpdir(), "eleven-doctor-login-"));
process.env.ELEVEN_STATE_DIR = join(scratch, "state");
process.env.ELEVEN_CONFIG_DIR = join(scratch, "config");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude");
process.env.PI_CODING_AGENT_DIR = join(scratch, "pi");
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
mkdirSync(process.env.ELEVEN_CONFIG_DIR, { recursive: true });
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const hour = 60 * 60 * 1000;
// A machine login whose access token is good for another hour, but whose
// refresh token was revoked: every turn works until the hour is up.
writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "auth.json"), JSON.stringify({
  "fake-oauth": { type: "oauth", access: "at-machine", refresh: "rt-revoked", expires: Date.now() + hour },
}));

const { accountDir } = await import("../src/accounts.ts");
const { modelRuntime } = await import("../src/agent/pi.ts");
const { runDoctor } = await import("../src/doctor.ts");

for (const account of ["good", "broken"]) mkdirSync(accountDir(account), { recursive: true });
writeFileSync(join(accountDir("good"), "auth.json"), JSON.stringify({
  "fake-oauth": { type: "oauth", access: "at-good", refresh: "rt-good", expires: Date.now() + hour },
}));
// A Claude Code account whose transcripts dir is a real one: setting the
// login up throws before the probe even runs.
mkdirSync(join(accountDir("broken"), "claude", "projects"), { recursive: true });

const model = {
  id: "m", name: "Fake", api: "fake-oauth", provider: "fake-oauth", baseUrl: "local://fake", reasoning: false,
  input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1_000,
} as Model;
modelRuntime.registerNativeProvider({
  id: "fake-oauth", name: "Fake OAuth", baseUrl: "local://fake",
  auth: {
    oauth: {
      name: "Fake OAuth",
      login: async () => { throw new Error("not in a test"); },
      refresh: async (credential) => {
        if (credential.refresh === "rt-revoked") throw new Error("invalid_grant: refresh token revoked");
        return { ...credential, access: "at-rotated", refresh: "rt-rotated", expires: Date.now() + hour };
      },
      toAuth: async (credential) => ({ apiKey: credential.access }),
    },
  },
  getModels: () => [model],
  stream: (() => { throw new Error("no streaming in a doctor test"); }) as never,
  streamSimple: (() => { throw new Error("no streaming in a doctor test"); }) as never,
});

test("doctor refreshes every OAuth login, fails a revoked one whose token still works, and checks past a broken login", async () => {
  writeFileSync(join(process.env.ELEVEN_CONFIG_DIR!, "eleven.json"), JSON.stringify({
    models: [
      { model: "fake-oauth/m" },
      { model: "claude-code/opus", account: "broken" },
      { model: "fake-oauth/m", account: "good" },
    ],
    workspaces: { w: { path: scratch } },
  }));
  const lines: string[] = [];
  const print = console.log;
  console.log = (line: string) => lines.push(line);
  let healthy: boolean;
  try {
    healthy = await runDoctor();
  } finally {
    console.log = print;
  }

  assert.equal(healthy, false, "the doctor exits non-zero");
  assert.ok(lines.includes(
    "✗ login fake-oauth — OAuth refresh failed for fake-oauth: invalid_grant: refresh token revoked — run `pi` and `/login`",
  ), lines.join("\n"));
  assert.ok(lines.some((line) =>
    line.startsWith("✗ login claude-code (broken) — ") && line.includes("is a real directory")), lines.join("\n"));
  assert.ok(lines.includes("✓ login fake-oauth (good) — OAuth, refreshed"), lines.join("\n"));
  assert.ok(lines.includes("✓ workspace w — " + scratch), "the report goes on past the logins");

  const rotated = JSON.parse(readFileSync(join(accountDir("good"), "auth.json"), "utf8"))["fake-oauth"];
  assert.equal(rotated.refresh, "rt-rotated", "the rotated refresh token is kept: the old one may be spent");
  const machine = JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "auth.json"), "utf8"))["fake-oauth"];
  assert.equal(machine.refresh, "rt-revoked", "a failed refresh leaves the stored login as it was");
});

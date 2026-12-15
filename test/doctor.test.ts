import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

test("doctor checks a Google Chat channel's service account, not a Telegram bot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eleven-doctor-"));
  const key = join(dir, "not-a-key.json");
  writeFileSync(key, JSON.stringify({ type: "authorized_user" }));
  writeFileSync(join(dir, "eleven.json"), JSON.stringify({
    models: [],
    workspaces: {
      w: {
        path: dir,
        channels: [{ type: "googlechat", name: "chat", token: key, googlechat: { port: 8790, audience: "123" } }],
      },
    },
  }));
  const result = await run(process.execPath, ["src/cli.ts", "doctor"], {
    env: { ...process.env, ELEVEN_CONFIG_DIR: dir, ELEVEN_STATE_DIR: join(dir, "state") },
  }).catch((error: { stdout: string }) => error);
  const line = result.stdout.split("\n").find((l: string) => l.includes("channel chat"));
  assert.ok(line, result.stdout);
  assert.doesNotMatch(line, /getMe/);
  assert.match(line, /service account check failed: .*not a service account key/);
});

test("doctor checks every login the config runs on, a named account's included", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eleven-doctor-"));
  mkdirSync(join(dir, "pi"));
  writeFileSync(join(dir, "pi", "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "sk-machine" } }));
  writeFileSync(join(dir, "eleven.json"), JSON.stringify({
    models: [{ model: "openai/gpt-4o" }, { model: "openai/gpt-4o", account: "spare" }],
    workspaces: { w: { path: dir } },
  }));
  const { OPENAI_API_KEY: _, ...env } = process.env;
  const result = await run(process.execPath, ["src/cli.ts", "doctor"], {
    env: { ...env, ELEVEN_CONFIG_DIR: dir, ELEVEN_STATE_DIR: join(dir, "state"), PI_CODING_AGENT_DIR: join(dir, "pi") },
  }).catch((error: { stdout: string }) => error);
  const lines = result.stdout.split("\n");
  assert.ok(lines.includes("✓ login openai — stored credential"), result.stdout);
  assert.ok(lines.includes("✗ login openai (spare) — not signed in — run `eleven login openai spare`"), result.stdout);
});

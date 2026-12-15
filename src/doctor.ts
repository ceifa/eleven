import { existsSync } from "node:fs";
import { Api } from "grammy";
import { ConfigStore, isUnresolved } from "./config.ts";
import { findModel, modelRuntime } from "./agent/pi.ts";
import { CLAUDE_CODE_PROVIDER } from "./agent/claude-code.ts";
import { probeClaudeCodeAuth } from "./agent/claude-env.ts";
import { CONFIG_FILE } from "./paths.ts";
import { reloginHint, runOnAccount } from "./accounts.ts";
import { ApplicationFlags } from "discord-api-types/v10";
import { DiscordRest } from "./channels/discord/rest.ts";
import { GoogleChatApi, readServiceAccountKey } from "./channels/googlechat/api.ts";

const MESSAGE_CONTENT_FLAGS = ApplicationFlags.GatewayMessageContent | ApplicationFlags.GatewayMessageContentLimited;

export async function runDoctor(): Promise<boolean> {
  let healthy = true;
  const check = (ok: boolean, label: string, detail?: string) => {
    console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
    if (!ok) healthy = false;
  };

  const [major] = process.versions.node.split(".").map(Number);
  check(major >= 24, `node ${process.versions.node}`, major >= 24 ? undefined : "eleven needs node >= 24");

  let config: ConfigStore;
  try {
    config = new ConfigStore();
    check(true, `config ${CONFIG_FILE}`);
  } catch (error) {
    check(false, `config ${CONFIG_FILE}`, String(error));
    return false;
  }

  const { workspaces, models } = config.resolved;

  if (!models.length) check(false, "model", "the models sequence is empty");
  for (const ref of config.configuredModelRefs()) {
    const known = !!findModel(ref);
    check(known, `model ${ref}`, known ? undefined : "not in the model registry");
  }
  for (const { provider, account } of config.configuredLogins()) {
    const auth = await runOnAccount(account, () => checkLogin(provider));
    check(auth.ok, `login ${provider}${account ? ` (${account})` : ""}`, auth.ok ? auth.detail : `${auth.detail} — ${reloginHint(provider, account)}`);
  }

  check(Object.keys(workspaces).length > 0, "workspaces", Object.keys(workspaces).length ? undefined : "none configured");
  for (const [name, workspace] of Object.entries(workspaces)) {
    check(existsSync(workspace.path), `workspace ${name}`, existsSync(workspace.path) ? workspace.path : `missing directory ${workspace.path}`);
  }

  for (const { workspace, channel } of config.channels()) {
    const label = `channel ${channel.name} (${channel.type} → ${workspace})`;
    if (isUnresolved(channel.token)) {
      check(false, label, `token unresolved (${channel.token || "empty"})`);
      continue;
    }
    if (channel.type === "discord") {
      try {
        const app = await new DiscordRest(channel.token).get<{ flags?: number; bot?: { username: string } }>("/applications/@me");
        const content = ((app.flags ?? 0) & MESSAGE_CONTENT_FLAGS) !== 0;
        check(content, label, content
          ? `@${app.bot?.username}`
          : "the Message Content intent is off — enable it under Bot → Privileged Gateway Intents in the Developer Portal");
      } catch (error) {
        check(false, label, `token check failed: ${error}`);
      }
      continue;
    }
    if (channel.type === "googlechat") {
      try {
        check(true, label, await new GoogleChatApi(readServiceAccountKey(channel.token)).checkCredentials());
      } catch (error) {
        check(false, label, `service account check failed: ${error}`);
      }
      continue;
    }
    try {
      const me = await new Api(channel.token).getMe();
      check(true, label, `@${me.username}`);
    } catch (error) {
      check(false, label, `getMe failed: ${error}`);
    }
  }

  console.log(healthy ? "\nall good" : "\nissues found");
  return healthy;
}

/** Whether a login still yields credentials. A stored login only says one was
 * made: resolving it refreshes an expiring OAuth token, as a turn would, so a
 * revoked refresh token fails here instead of in a chat. */
async function checkLogin(provider: string): Promise<{ ok: boolean; detail?: string }> {
  if (provider === CLAUDE_CODE_PROVIDER) {
    const probe = await probeClaudeCodeAuth();
    return { ok: probe.ok, detail: probe.detail ?? (probe.ok ? undefined : "not authenticated") };
  }
  try {
    const auth = await modelRuntime.getAuth(provider);
    return auth ? { ok: true, detail: auth.source } : { ok: false, detail: "not signed in" };
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
    return { ok: false, detail: `${error instanceof Error ? error.message : error}${cause}` };
  }
}

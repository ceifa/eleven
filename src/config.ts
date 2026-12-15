import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, watch } from "node:fs";
import { EventEmitter } from "node:events";
import { basename, dirname } from "node:path";
import { logger } from "./log.ts";
import { CONFIG_FILE, expandHome } from "./paths.ts";
import { writeJsonFile } from "./util.ts";

const log = logger("config");

/** Provider-neutral workspace capabilities. Pi consumes the four core tools;
 * Claude Code additionally understands web.
 *
 * Delegation is deliberately absent. A runtime's native subagents run as
 * sessions eleven does not own: extension tools are bridged into them, but each
 * one gets a session identity of its own, so an extension that keys state per
 * session forks it without knowing, and reports the fork under the parent's
 * activity scope. Nothing in the capability vocabulary can express "the same
 * conversation" across that boundary. A workspace that wants fan-out ships it
 * as an extension tool, where it has one identity and one place to report from. */
export const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "web"] as const;
export type WorkspaceTool = (typeof BUILTIN_TOOLS)[number];

/** The subset implemented by Pi itself. */
export const PI_BUILTIN_TOOLS = ["read", "bash", "edit", "write"] as const;

/**
 * Capability -> the runtime's own tools, for runtimes that bring their own
 * (Claude Code today). This lives with the config vocabulary rather than with
 * the adapter because it is what a workspace writes `excludeNativeTools`
 * against — the names have to be nameable before they can be withheld.
 *
 * An allowlist, not a denylist: a new tool in the runtime never appears in
 * eleven by surprise. That is why there is no entry for delegation — Agent,
 * SendMessage and the runtime's own TaskCreate/TaskGet/TaskList/TaskUpdate are
 * simply never named here, so they are never granted, and TaskOutput/TaskStop
 * with them (both only address background tasks, and eleven forces every native
 * task into the foreground).
 */
export const POLICY_TO_NATIVE: Record<WorkspaceTool, readonly string[]> = {
  read: ["Read", "Glob", "Grep"],
  bash: ["Bash"],
  edit: ["Edit"],
  write: ["Write"],
  web: ["WebFetch", "WebSearch"],
};

/** Every native tool name a workspace may withhold. */
export const NATIVE_TOOLS: readonly string[] = [...new Set(Object.values(POLICY_TO_NATIVE).flat())];

export const REASONING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];
/** What a ModelEntry without an explicit reasoning level runs at. The daemon
 * and the dashboard both take it from here (served via /api/overview). */
export const DEFAULT_REASONING: ReasoningLevel = "high";

/** Every capability a model's runtime can offer. The UI narrows this further
 * per catalog entry; the daemon treats unsupported names as simply inactive. */
export function runtimeTools(provider: string): readonly WorkspaceTool[] {
  return provider === "claude-code" ? BUILTIN_TOOLS : PI_BUILTIN_TOOLS;
}

/** Channel types eleven can speak. */
export const CHANNEL_TYPES = ["telegram", "discord", "googlechat"] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];

/** Whether a conversation lives on a chat platform, rather than the dashboard or the CLI. */
export function isChannelSessionKey(sessionKey: string): boolean {
  return (CHANNEL_TYPES as readonly string[]).includes(sessionKey.split(":", 1)[0]);
}

/** A "$VAR" value whose variable wasn't found in the environment. */
export function isUnresolved(value: string | undefined): boolean {
  return !value || value.startsWith("$");
}

/** What any scope (workspace, group, topic) may say about models: its own
 * sequence, replacing the inherited one outright. */
export interface ModelScope {
  models?: ModelEntry[];
}

export interface TopicConfig extends ModelScope {
  title?: string;
  /** The topic's icon as Telegram draws it: the bubble's colour (0xRRGGBB)… */
  iconColor?: number;
  /** …and the custom emoji drawn in its place — "" when it has none. Both
   * self-heal from live traffic, like the title. */
  iconEmojiId?: string;
  /** Extra instructions appended to this topic's system prompt. */
  appendSystemPrompt?: string;
  /** The topic this one sits in — a Discord channel's category. Its
   * instructions apply here too, and its models unless this one has its own.
   * Self-heals from live traffic. */
  parent?: string;
}

export interface GroupConfig extends ModelScope {
  requireMention?: boolean;
  title?: string;
  /** Extra instructions appended to this group's system prompt. */
  appendSystemPrompt?: string;
  /** Forum topics — on Discord, the server's categories and channels — keyed
   * by id. Each topic is its own thread/session. */
  topics?: Record<string, TopicConfig>;
  /** Discord threads and forum posts, keyed by id: named and placed under
   * their channel, never configured on their own — a thread runs on its
   * channel's settings. Self-heals from live traffic. */
  threads?: Record<string, ThreadPlacement>;
}

export interface ThreadPlacement {
  title?: string;
  /** The channel (or forum) the thread hangs off. */
  parent: string;
}

export interface UserConfig extends ModelScope {
  /** Display name — self-heals from live traffic, like group titles. */
  name?: string;
  username?: string;
  /** Extra instructions appended to this user's DM system prompt. */
  appendSystemPrompt?: string;
  /** Topics of the DM itself, keyed by topic id — available once the bot has
   * topic mode enabled (BotFather). Same deal as a forum's: one thread each,
   * with their own instructions and models. */
  topics?: Record<string, TopicConfig>;
}

export interface ChannelConfig {
  type: ChannelType;
  /** Unique across all workspaces — it names the bot inside thread session keys. */
  name: string;
  /** The bot token; for Google Chat, the path to the app's service account JSON key. */
  token: string;
  /** Google Chat only: where the app's HTTP endpoint listens, and the audience
   *  Chat signs its requests for (the project number, or the endpoint URL). */
  googlechat?: { port: number; host?: string; audience: string };
  /** Users allowed to DM, keyed by numeric id. Deny by default; grown via pairing. */
  users?: Record<string, UserConfig>;
  /** Group chats the channel participates in, keyed by chat id (a Discord
   * server's id). Grown via pairing. */
  groups?: Record<string, GroupConfig>;
  /** User ids listened to inside groups (falls back to the DM users). Discord
   * ids only fit as strings. */
  groupAllowedUsers?: (number | string)[];
}

export interface WorkspaceConfig extends ModelScope {
  path: string;
  /** Provider-neutral capability allowlist. Omit for the curated full set. */
  tools?: WorkspaceTool[];
  /**
   * Runtime-native tools this workspace withholds, by name. For a workspace
   * that ships its own plan or its own delegation as an extension: two tools
   * for one job means the model has to choose between them, and they report
   * differently. eleven ships the natives; the workspace decides.
   */
  excludeNativeTools?: string[];
  /** Custom personality/style block; omit to use the built-in gateway prompt. */
  systemPrompt?: string;
  /** Chat channels routed to this workspace. */
  channels?: ChannelConfig[];
}

/** One step of the model sequence: the ref plus how it should run. */
export interface ModelEntry {
  /** "provider/model-id" from pi's registry ("claude-code/…" for the native runtime). */
  model: string;
  /** Thinking level while this model drives a turn (default "high"). */
  reasoning?: ReasoningLevel;
  /** Capability allowlist while this model drives a turn; omit for everything
   * its runtime supports. Always intersected with the workspace's own tools. */
  tools?: WorkspaceTool[];
  /** The named login this entry runs on, instead of the machine's own
   * (`eleven login <provider> <account>`). Listing a model twice under two
   * accounts is how a spent subscription fails over to another one. */
  account?: string;
  /** Compact the conversation once its context passes this many tokens,
   * instead of near the model's own window. */
  compactAt?: number;
}

/** Claude Code accepts a compaction window only inside this range. */
const COMPACT_AT_RANGE = [100_000, 1_000_000] as const;

/** An account names a directory under eleven's state dir. */
export const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]*$/i;

/** Identity of an entry within a plan: the same model on another account is another candidate. */
export function entryKey(entry: ModelEntry): string {
  return entry.account ? `${entry.model}@${entry.account}` : entry.model;
}

export interface ElevenConfig {
  dashboard: { port: number; host: string };
  /** Ordered model sequence: the first entry leads every turn, the rest are
   * fallbacks tried in order when it fails. */
  models: ModelEntry[];
  /**
   * Fail over without asking when the turn died with its tools already run —
   * the one case the runner refuses to decide on its own, because a rewind
   * cannot undo what those tools did. On, the next model picks the turn up
   * where it stopped; off (the default), the chat gets the choice as buttons.
   */
  autoFailover?: boolean;
  workspaces: Record<string, WorkspaceConfig>;
  /** Shell command that prints a transcript for {{file}} (voice messages). */
  transcription?: { command: string };
  session?: {
    /** Days a conversation may idle before it gets a fresh thread (default 7). */
    idleDays?: number;
    /** Days thread files (pi sessions + request logs) are kept on disk (default 30). */
    retentionDays?: number;
  };
}

export const DEFAULT_CONFIG: ElevenConfig = {
  dashboard: { port: 1111, host: "127.0.0.1" },
  models: [],
  workspaces: {},
};

/** Values like "$TELEGRAM_BOT_TOKEN" are resolved from the environment at load time. */
function interpolate(value: unknown): unknown {
  if (typeof value === "string" && value.startsWith("$")) {
    return process.env[value.slice(1)] ?? value;
  }
  if (Array.isArray(value)) return value.map(interpolate);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v)]));
  }
  return value;
}

/** raw → resolved: env references and ~ in workspace paths. */
function resolve(raw: ElevenConfig): ElevenConfig {
  const resolved = interpolate(raw) as ElevenConfig;
  for (const workspace of Object.values(resolved.workspaces)) {
    workspace.path = expandHome(workspace.path);
  }
  return resolved;
}

/** A save refused because the file changed since the config it was built from. */
export class ConfigConflict extends Error {}

const revisionOf = (text: string | undefined) => createHash("sha1").update(text ?? "").digest("base64url");

export class ConfigStore extends EventEmitter {
  /** Config as written on disk ($VAR references intact) — what the dashboard edits. */
  raw: ElevenConfig;
  /** Config with environment references resolved — what the daemon consumes. */
  resolved: ElevenConfig;

  /** The file as this store last read or wrote it: any other text on disk is
   *  an edit made outside the daemon. */
  private text: string | undefined;
  /** Names the file's current text, so a copy handed out (the dashboard's) can
   *  prove on its way back that nothing changed since it was read. */
  revision: string;

  constructor() {
    super();
    this.text = readConfigText();
    this.revision = revisionOf(this.text);
    this.raw = parse(this.text);
    this.resolved = resolve(this.raw);
  }

  // Keyed on the config object itself: saves swap in fresh objects, so
  // invalidation is structural. Channels get looked up per message.
  private channelLists = new WeakMap<ElevenConfig, { workspace: string; channel: ChannelConfig }[]>();

  /** Write `next`, built from the config in memory or, with `base`, from the
   *  copy at that revision. Refused if the file changed since. */
  save(next: ElevenConfig, base?: string) {
    validate(next);
    // Writing a config built from an older file would undo whatever changed in it.
    if (this.reload()) {
      this.emit("change", this.resolved);
      throw new ConfigConflict(`${CONFIG_FILE} was edited on disk and has been reloaded; make the change again`);
    }
    if (base !== undefined && base !== this.revision) throw new ConfigConflict(`${CONFIG_FILE} changed since this copy was read; make the change again`);
    this.raw = next;
    this.resolved = resolve(next);
    this.text = writeJsonFile(CONFIG_FILE, next);
    this.revision = revisionOf(this.text);
    this.emit("change", this.resolved);
  }

  /** Adopt the file if it changed outside this store. A deleted file is not an
   *  edit: the next save writes it back. */
  private reload(): boolean {
    const text = readConfigText();
    if (text === undefined || text === this.text) return false;
    this.raw = parse(text);
    this.resolved = resolve(this.raw);
    this.text = text;
    this.revision = revisionOf(text);
    log.info(`${CONFIG_FILE} was edited on disk, reloaded`);
    return true;
  }

  /** Pick up edits made to the file while the daemon runs. Only the daemon
   *  calls this: a store that just reads the config once has nothing to apply
   *  them to. */
  watch() {
    let timer: NodeJS.Timeout | undefined;
    const settle = () => {
      let changed: boolean;
      try {
        changed = this.reload();
      } catch (error) {
        log.warn(`keeping the previous config: ${error instanceof Error ? error.message : error}`);
        return;
      }
      if (!changed) return;
      try {
        this.emit("change", this.resolved);
      } catch (error) {
        log.error(`applying the edited ${CONFIG_FILE} failed: ${error instanceof Error ? error.stack ?? error.message : error}`);
      }
    };
    // The directory rather than the file: an editor that saves by renaming
    // replaces the inode a watch on the file would hold. It may not exist yet
    // on a fresh install, before the first save creates it.
    mkdirSync(dirname(CONFIG_FILE), { recursive: true });
    watch(dirname(CONFIG_FILE), (_, file) => {
      if (file !== basename(CONFIG_FILE)) return;
      clearTimeout(timer);
      timer = setTimeout(settle, 100).unref();
    })
      .on("error", (error) => log.warn(`stopped watching ${CONFIG_FILE}: ${error.message}`))
      .unref();
  }

  /** All channels across workspaces, each with the workspace it routes to. */
  channels(config: ElevenConfig = this.resolved): { workspace: string; channel: ChannelConfig }[] {
    let list = this.channelLists.get(config);
    if (!list) {
      list = Object.entries(config.workspaces).flatMap(([workspace, w]) =>
        (w.channels ?? []).map((channel) => ({ workspace, channel })),
      );
      this.channelLists.set(config, list);
    }
    return list;
  }

  /**
   * Ordered model plan for a turn. Scopes go most-specific first (topic →
   * group → workspace); the first one carrying its own `models` sequence
   * replaces the global one outright. A thread's model override is promoted
   * to the front — matching a sequence entry adopts its reasoning/tools, an
   * unknown ref runs with defaults.
   */
  turnModels(threadModel?: string, scopes: (ModelScope | undefined)[] = []): ModelEntry[] {
    const sequence = scopes.find((scope) => scope?.models?.length)?.models ?? this.resolved.models;
    const plan: ModelEntry[] = [];
    const seen = new Set<string>();
    const push = (entry: ModelEntry) => {
      if (!entry.model || seen.has(entryKey(entry))) return;
      seen.add(entryKey(entry));
      plan.push(entry);
    };
    if (threadModel) push(sequence.find((entry) => entry.model === threadModel) ?? { model: threadModel });
    for (const entry of sequence) push(entry);
    return plan;
  }

  /** Every model entry the config mentions, across all scopes. */
  configuredModels(): ModelEntry[] {
    const { models, workspaces } = this.resolved;
    const scopeModels = (scope: ModelScope) => scope.models ?? [];
    return [
      ...models,
      ...Object.values(workspaces).flatMap((w) => [
        ...scopeModels(w),
        ...(w.channels ?? []).flatMap((channel) =>
          [...Object.values(channel.groups ?? {}), ...Object.values(channel.users ?? {})].flatMap((scope) => [
            ...scopeModels(scope),
            ...Object.values(scope.topics ?? {}).flatMap((topic) => scopeModels(topic)),
          ]),
        ),
      ]),
    ];
  }

  /** Every model reference the config mentions (doctor validates all of them). */
  configuredModelRefs(): string[] {
    return [...new Set(this.configuredModels().map((entry) => entry.model).filter(Boolean))];
  }

  /** Every login the config runs on, once per provider and account; an
   * absent account is the machine's own. */
  configuredLogins(): { provider: string; account?: string }[] {
    const logins = new Map<string, { provider: string; account?: string }>();
    for (const { model, account } of this.configuredModels()) {
      const provider = model?.split("/", 1)[0];
      if (provider) logins.set(`${provider}@${account ?? ""}`, { provider, ...(account && { account }) });
    }
    return [...logins.values()];
  }
}

function readConfigText(): string | undefined {
  try {
    return readFileSync(CONFIG_FILE, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Could not read ${CONFIG_FILE}: ${error}`);
  }
}

function parse(text: string | undefined): ElevenConfig {
  if (text === undefined) return structuredClone(DEFAULT_CONFIG);
  let parsed: ElevenConfig;
  try {
    parsed = JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(`Could not parse ${CONFIG_FILE}: ${error}`);
  }
  // Spread merges only the top level, so a partial "dashboard" object in a
  // hand-edited file would drop the sibling defaults (e.g. host). Merge it.
  const defaults = structuredClone(DEFAULT_CONFIG);
  const config: ElevenConfig = {
    ...defaults,
    ...parsed,
    dashboard: { ...defaults.dashboard, ...parsed.dashboard },
    models: parsed.models ?? [],
  };
  validate(config);
  return config;
}

function validateTools(tools: WorkspaceTool[] | undefined, where: string) {
  for (const tool of tools ?? []) {
    if (!(BUILTIN_TOOLS as readonly string[]).includes(tool)) {
      throw new Error(`${where}: unknown tool capability "${tool}"`);
    }
  }
}

/** A misspelled name here would silently withhold nothing, which is the one
 *  failure mode this list must not have. */
function validateExclusions(names: string[] | undefined, where: string) {
  for (const name of names ?? []) {
    if (!(NATIVE_TOOLS as readonly string[]).includes(name)) {
      throw new Error(`${where}: unknown native tool "${name}" in excludeNativeTools`);
    }
  }
}

function validateSequence(entries: ModelEntry[] | undefined, where: string) {
  if (entries === undefined) return;
  if (!Array.isArray(entries)) throw new Error(`${where}: models must be an array`);
  entries.forEach((entry, index) => {
    const label = `${where}[${index}]`;
    if (!entry.model || typeof entry.model !== "string") throw new Error(`${label}: missing model reference`);
    if (!entry.model.includes("/")) throw new Error(`${label}: "${entry.model}" is not a provider/model reference`);
    if (entry.reasoning && !(REASONING_LEVELS as readonly string[]).includes(entry.reasoning)) {
      throw new Error(`${label}: unknown reasoning level "${entry.reasoning}"`);
    }
    validateTools(entry.tools, label);
    if (entry.account !== undefined && (typeof entry.account !== "string" || !ACCOUNT_NAME.test(entry.account))) {
      throw new Error(`${label}: invalid account name "${entry.account}"`);
    }
    const [min, max] = COMPACT_AT_RANGE;
    if (entry.compactAt !== undefined && !(Number.isInteger(entry.compactAt) && entry.compactAt >= min && entry.compactAt <= max)) {
      throw new Error(`${label}: compactAt must be a whole number of tokens from ${min} to ${max}`);
    }
  });
}

export function validate(config: ElevenConfig) {
  validateSequence(config.models ?? [], "models");
  // A hand-edited "yes" here would be truthy — and silently replay turns nobody
  // agreed to replay.
  if (config.autoFailover !== undefined && typeof config.autoFailover !== "boolean") {
    throw new Error("autoFailover must be true or false");
  }
  const seen = new Set<string>();
  for (const [workspace, w] of Object.entries(config.workspaces)) {
    validateSequence(w.models, `workspace "${workspace}" models`);
    validateTools(w.tools, `workspace "${workspace}"`);
    validateExclusions(w.excludeNativeTools, `workspace "${workspace}"`);
    for (const channel of w.channels ?? []) {
      for (const group of Object.values(channel.groups ?? {})) {
        validateSequence(group.models, `group "${group.title ?? "?"}" models`);
        for (const topic of Object.values(group.topics ?? {})) {
          validateSequence(topic.models, `topic "${topic.title ?? "?"}" models`);
        }
      }
      for (const user of Object.values(channel.users ?? {})) {
        validateSequence(user.models, `user "${user.name ?? user.username ?? "?"}" models`);
        for (const topic of Object.values(user.topics ?? {})) {
          validateSequence(topic.models, `topic "${topic.title ?? "?"}" models`);
        }
      }
      if (!(CHANNEL_TYPES as readonly string[]).includes(channel.type)) {
        throw new Error(`workspace "${workspace}": unknown channel type "${channel.type}"`);
      }
      if (!channel.name) throw new Error(`workspace "${workspace}": channel needs a name`);
      if (seen.has(channel.name)) throw new Error(`duplicate channel name "${channel.name}" — names identify threads and must be unique`);
      seen.add(channel.name);
      if (!channel.token) throw new Error(`channel "${channel.name}" has no token`);
    }
  }
  if (!Number.isInteger(config.dashboard.port) || config.dashboard.port < 1 || config.dashboard.port > 65535) {
    throw new Error(`invalid dashboard port: ${config.dashboard.port}`);
  }
}

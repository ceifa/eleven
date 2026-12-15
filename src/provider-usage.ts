import { credentials, modelRuntime } from "./agent/pi.ts";
import { currentAccount, reloginHint, runOnAccount, signedInAccounts } from "./accounts.ts";
import { fetchClaudeCodeRateLimits } from "./agent/claude-env.ts";
import { logger } from "./log.ts";

const log = logger("usage");

const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const COPILOT_USAGE_URL = "https://api.github.com/copilot_internal/user";
const REQUEST_TIMEOUT_MS = 10_000;

type RawUsageWindow = {
  used_percent?: unknown;
  limit_window_seconds?: unknown;
  reset_at?: unknown;
  reset_after_seconds?: unknown;
};

type CodexUsageResponse = {
  plan_type?: unknown;
  rate_limit?: {
    primary_window?: RawUsageWindow | null;
    secondary_window?: RawUsageWindow | null;
  };
  credits?: {
    balance?: unknown;
  };
};

type KiroUsageResponse = {
  subscriptionTitle?: unknown;
  usageBuckets?: { label?: unknown; resourceType?: unknown; used?: unknown; limit?: unknown; resetAt?: unknown }[];
};

type CopilotQuota = {
  percent_remaining?: unknown;
  unlimited?: unknown;
  quota_reset_at?: unknown;
  credits_used?: unknown;
  entitlement?: unknown;
  remaining?: unknown;
};

type CopilotUsageResponse = {
  copilot_plan?: unknown;
  token_based_billing?: unknown;
  quota_reset_date_utc?: unknown;
  quota_snapshots?: {
    premium_interactions?: CopilotQuota | null;
    chat?: CopilotQuota | null;
  };
};

export interface UsageWindow {
  label: string;
  usedPercent: number;
  resetAt?: number;
  unlimited?: boolean;
  /** Set on a window that limits only one model family (Claude's weekly Opus,
   * say): the lowercase name a model id carries when the window applies to it. */
  model?: string;
}

export interface ProviderUsage {
  provider: string;
  plan?: string;
  windows: UsageWindow[];
  credits?: number;
  facts?: { label: string; value: string }[];
}

/** Quota fetchers by provider — the single source of which providers report
 * subscription usage. */
const USAGE_FETCHERS: Record<string, () => Promise<ProviderUsage>> = {
  "openai-codex": () => fetchCodexUsage("openai-codex"),
  "github-copilot": () => fetchCopilotUsage("github-copilot"),
  "claude-code": () => fetchClaudeUsage(),
  kiro: () => fetchKiroUsage(),
};

/** Providers whose subscription quota eleven knows how to read. */
export const USAGE_PROVIDERS = Object.keys(USAGE_FETCHERS);

/** Fetch the subscription quota of one provider. */
export async function fetchUsageForProvider(provider: string): Promise<ProviderUsage> {
  const fetcher = USAGE_FETCHERS[provider];
  if (!fetcher) throw new Error(`subscription usage is not available for ${provider}`);
  return fetcher();
}

/** Fetch the subscription quota for the provider behind a model reference. */
export async function fetchProviderUsage(modelRef: string): Promise<ProviderUsage> {
  return fetchUsageForProvider(modelRef.split("/", 1)[0]);
}

export interface ProviderUsageReport {
  provider: string;
  /** The named login this report is for; absent for the machine's own. */
  account?: string;
  usage?: ProviderUsage;
  error?: string;
  /** This provider has no usage API eleven can read. */
  unsupported?: boolean;
}

/** Collect quota reports for a set of logins, one entry per provider and
 * account, never throwing — consumers decide how to present errors and
 * unsupported ones. */
export async function collectProviderUsage(logins: { provider: string; account?: string }[]): Promise<ProviderUsageReport[]> {
  return Promise.all(logins.map(({ provider, account }) => runOnAccount(account, async (): Promise<ProviderUsageReport> => {
    const login = { provider, ...(account && { account }) };
    if (!(provider in USAGE_FETCHERS)) return { ...login, unsupported: true };
    try {
      const usage = await fetchUsageForProvider(provider);
      return { ...login, usage: account ? { ...usage, provider: `${usage.provider} (${account})` } : usage };
    } catch (error) {
      return { ...login, error: error instanceof Error ? error.message : String(error) };
    }
  })));
}

/** The logins a quota report covers: the ones the config runs on, plus every
 * account signed in to a provider it uses — a spare login has a quota worth
 * watching before any entry points at it. */
export function usageLogins(configured: { provider: string; account?: string }[]): { provider: string; account?: string }[] {
  const providers = [...new Set(configured.map((login) => login.provider))];
  const accounts = signedInAccounts();
  const logins = providers.flatMap((provider) => [
    ...configured.filter((login) => login.provider === provider && !login.account),
    ...[...new Set([
      ...configured.filter((login) => login.provider === provider && login.account).map((login) => login.account!),
      ...accounts.filter((login) => login.provider === provider).map((login) => login.account),
    ])].map((account) => ({ provider, account })),
  ]);
  return logins;
}

/** How to sign the login the running operation is on (back) in. */
function loginHint(provider: string): string {
  return reloginHint(provider, currentAccount());
}

/**
 * Resolve a provider's token, refreshing OAuth under pi's file lock. pi rejects
 * when that refresh fails (expired or revoked login) and carries the raw
 * provider response — worth logging, far too noisy for a chat reply.
 */
async function providerToken(provider: string, label: string): Promise<string> {
  let token: string | undefined;
  try {
    token = (await modelRuntime.getAuth(provider))?.auth.apiKey;
  } catch (error) {
    log.warn(`${provider} auth failed: ${error instanceof Error ? error.message : error}`);
    throw new Error(`${label} login is not usable — ${loginHint(provider)}`);
  }
  if (!token) throw new Error(`${provider} is not authenticated — ${loginHint(provider)}`);
  return token;
}

async function fetchClaudeUsage(): Promise<ProviderUsage> {
  let data: Awaited<ReturnType<typeof fetchClaudeCodeRateLimits>>;
  try {
    data = await fetchClaudeCodeRateLimits();
  } catch (error) {
    throw new Error(`Claude Code usage lookup failed: ${error instanceof Error ? error.message : error}`);
  }
  const limits = data.rate_limits;
  const windows: UsageWindow[] = [];
  const add = (label: string, value: { utilization: number | null; resets_at: string | null } | null | undefined, model?: string) => {
    if (!value || typeof value.utilization !== "number") return;
    const reset = value.resets_at ? Date.parse(value.resets_at) : Number.NaN;
    windows.push({
      label,
      usedPercent: value.utilization,
      ...(Number.isFinite(reset) ? { resetAt: reset } : {}),
      ...(model && { model: model.toLowerCase() }),
    });
  };
  add("5-hour", limits?.five_hour);
  add("7-day", limits?.seven_day);
  add("OAuth apps", limits?.seven_day_oauth_apps);
  add("Opus weekly", limits?.seven_day_opus, "opus");
  add("Sonnet weekly", limits?.seven_day_sonnet, "sonnet");
  for (const scoped of limits?.model_scoped ?? []) add(scoped.display_name, scoped, scoped.display_name);
  if (!windows.length && !data.subscription_type) {
    throw new Error(currentAccount() ? `not signed in — ${loginHint("claude-code")}` : "Claude Code did not report subscription limits");
  }
  return {
    provider: "Claude Code",
    plan: data.subscription_type ? titleCase(data.subscription_type) : undefined,
    windows,
  };
}

async function fetchCodexUsage(provider: string): Promise<ProviderUsage> {
  const token = await providerToken(provider, "OpenAI");

  // getAuth may refresh OAuth and update the stored credential, so read the
  // account id afterwards. ChatGPT team accounts need this header for the
  // correct subscription quota.
  const credential = await credentials.read(provider);
  const accountId = credential?.type === "oauth" && typeof credential.accountId === "string"
    ? credential.accountId
    : undefined;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    originator: "eleven",
    "User-Agent": "eleven",
  };
  if (accountId) headers["ChatGPT-Account-Id"] = accountId;

  let response: Response;
  try {
    response = await fetch(CODEX_USAGE_URL, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`OpenAI usage request failed: ${error instanceof Error ? error.message : error}`);
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(`OpenAI login expired — ${loginHint(provider)}`);
    }
    throw new Error(`OpenAI usage request returned HTTP ${response.status}`);
  }

  let data: CodexUsageResponse;
  try {
    data = await response.json() as CodexUsageResponse;
  } catch {
    throw new Error("OpenAI returned an invalid usage response");
  }

  const windows = [data.rate_limit?.primary_window, data.rate_limit?.secondary_window]
    .flatMap((window) => parseWindow(window));
  const balance = finiteNumber(data.credits?.balance);
  const plan = typeof data.plan_type === "string" && data.plan_type.trim()
    ? titleCase(data.plan_type)
    : undefined;

  if (!windows.length && balance === undefined) {
    throw new Error("OpenAI did not report any subscription limits");
  }
  return {
    provider: "OpenAI Codex",
    plan,
    windows,
    ...(balance !== undefined && balance >= 0 ? { credits: balance } : {}),
  };
}

async function fetchCopilotUsage(provider: string): Promise<ProviderUsage> {
  // Pi stores both the short-lived Copilot API token (`access`) and the GitHub
  // OAuth token (`refresh`). The account endpoint expects the latter. Calling
  // getAuth first validates/refreshes the credential under Pi's file lock.
  await providerToken(provider, "GitHub Copilot");
  const credential = await credentials.read(provider);
  const token = credential?.type === "oauth" && typeof credential.refresh === "string"
    ? credential.refresh
    : undefined;
  if (!token) throw new Error("GitHub Copilot OAuth credentials are unavailable");

  let response: Response;
  try {
    response = await fetch(COPILOT_USAGE_URL, {
      headers: {
        Authorization: `token ${token}`,
        "Accept-Encoding": "identity",
        "Editor-Version": "vscode/1.107.0",
        "Editor-Plugin-Version": "copilot-chat/0.35.0",
        "User-Agent": "GitHubCopilotChat/0.35.0",
        "X-Github-Api-Version": "2025-04-01",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`GitHub Copilot usage request failed: ${error instanceof Error ? error.message : error}`);
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(`GitHub Copilot login expired — ${loginHint(provider)}`);
    }
    throw new Error(`GitHub Copilot usage request returned HTTP ${response.status}`);
  }

  let data: CopilotUsageResponse;
  try {
    data = await response.json() as CopilotUsageResponse;
  } catch {
    throw new Error("GitHub returned an invalid Copilot usage response");
  }
  const planId = typeof data.copilot_plan === "string" ? data.copilot_plan.trim().toLowerCase() : "";
  const organizationPool = planId === "business" || planId === "enterprise";
  const quota = data.quota_snapshots?.premium_interactions;
  const tokenBased = data.token_based_billing === true;
  const windows = tokenBased
    ? parseCopilotCreditWindow(quota)
    : [parseCopilotWindow("Premium", quota)].flatMap((window) => window ? [window] : []);
  const facts: { label: string; value: string }[] = [];
  if (tokenBased && !windows.length) {
    const used = finiteNumber(quota?.credits_used);
    if (used !== undefined) {
      facts.push({ label: organizationPool ? "Organization pool used" : "AI credits used", value: formatNumber(used) });
    }
    // Business/Enterprise credits are pooled across the organization. This
    // account endpoint exposes consumption but not pool size, so `unlimited`
    // means base completions — it must not be presented as unlimited AI usage.
    facts.push({
      label: organizationPool ? "Organization pool left" : "AI credits left",
      value: organizationPool ? "Unavailable from Copilot account endpoint" : "Unavailable",
    });
  }
  const reset = typeof data.quota_reset_date_utc === "string"
    ? Date.parse(data.quota_reset_date_utc)
    : Number.NaN;
  if (Number.isFinite(reset)) facts.push({ label: "Resets", value: formatDate(reset) });
  if (!windows.length && !facts.length) throw new Error("GitHub did not report any Copilot subscription limits");
  const plan = typeof data.copilot_plan === "string" && data.copilot_plan.trim()
    ? titleCase(data.copilot_plan)
    : undefined;
  return { provider: "GitHub Copilot", plan, windows, facts };
}

/** Kiro comes from pi-provider-kiro, which hangs its quota reader on the
 * provider's OAuth config — outside pi's types, hence the narrow cast. */
async function fetchKiroUsage(): Promise<ProviderUsage> {
  const oauth = modelRuntime.getRegisteredProviderConfig("kiro")?.oauth as
    { fetchUsage?: (credential: unknown) => Promise<KiroUsageResponse> } | undefined;
  if (!oauth?.fetchUsage) throw new Error("the installed pi-provider-kiro does not report usage");
  await providerToken("kiro", "Kiro");
  const credential = await credentials.read("kiro");
  if (credential?.type !== "oauth") throw new Error("Kiro OAuth credentials are unavailable");

  let data: KiroUsageResponse;
  try {
    data = await oauth.fetchUsage(credential);
  } catch (error) {
    throw new Error(`Kiro usage request failed: ${error instanceof Error ? error.message : error}`);
  }
  const windows: UsageWindow[] = [];
  let credits: number | undefined;
  for (const bucket of data.usageBuckets ?? []) {
    const used = finiteNumber(bucket.used);
    const limit = finiteNumber(bucket.limit);
    if (used === undefined || limit === undefined || limit <= 0) continue;
    const reset = typeof bucket.resetAt === "string" ? Date.parse(bucket.resetAt) : Number.NaN;
    windows.push({
      label: typeof bucket.label === "string" && bucket.label ? bucket.label : "Usage",
      usedPercent: Math.min(100, Math.max(0, used / limit * 100)),
      ...(Number.isFinite(reset) ? { resetAt: reset } : {}),
    });
    if (bucket.resourceType === "CREDIT") credits = Math.max(0, limit - used);
  }
  if (!windows.length) throw new Error("Kiro did not report any subscription limits");
  const plan = typeof data.subscriptionTitle === "string" && data.subscriptionTitle.trim()
    ? titleCase(data.subscriptionTitle.toLowerCase())
    : undefined;
  return { provider: "Kiro", plan, windows, ...(credits !== undefined ? { credits } : {}) };
}

export function formatProviderUsage(usage: ProviderUsage, now = Date.now()): string {
  const title = `**${usage.provider}${usage.plan ? ` · ${usage.plan}` : ""}**`;
  const lines = usage.windows.map((window) => {
    if (window.unlimited) return `- **${window.label}:** Unlimited`;
    const left = Math.max(0, 100 - window.usedPercent);
    const reset = window.resetAt ? ` · resets ${formatRelativeTime(window.resetAt, now)}` : "";
    return `- **${window.label}:** ${formatNumber(left)}% left${reset}`;
  });
  if (usage.credits !== undefined) lines.push(`- **Credits:** ${formatNumber(usage.credits)} left`);
  for (const fact of usage.facts ?? []) lines.push(`- **${fact.label}:** ${fact.value}`);
  return [title, ...lines].join("\n");
}

function parseCopilotCreditWindow(raw: CopilotQuota | null | undefined): UsageWindow[] {
  if (!raw) return [];
  const entitlement = finiteNumber(raw.entitlement);
  const remaining = finiteNumber(raw.remaining);
  if (entitlement === undefined || entitlement <= 0 || remaining === undefined) return [];
  return [{
    label: "AI credits",
    usedPercent: Math.min(100, Math.max(0, 100 - remaining / entitlement * 100)),
  }];
}

function parseCopilotWindow(label: string, raw: CopilotQuota | null | undefined): UsageWindow | undefined {
  if (!raw) return undefined;
  const remaining = finiteNumber(raw.percent_remaining);
  if (remaining === undefined && raw.unlimited !== true) return undefined;
  const resetAtSeconds = finiteNumber(raw.quota_reset_at);
  return {
    label,
    usedPercent: Math.min(100, Math.max(0, 100 - (remaining ?? 100))),
    ...(raw.unlimited === true ? { unlimited: true } : {}),
    ...(resetAtSeconds !== undefined && resetAtSeconds > 0 ? { resetAt: resetAtSeconds * 1000 } : {}),
  };
}

function parseWindow(raw: RawUsageWindow | null | undefined): UsageWindow[] {
  if (!raw) return [];
  const usedPercent = finiteNumber(raw.used_percent);
  if (usedPercent === undefined) return [];
  const seconds = finiteNumber(raw.limit_window_seconds);
  const resetAtSeconds = finiteNumber(raw.reset_at);
  const resetAfterSeconds = finiteNumber(raw.reset_after_seconds);
  const resetAt = resetAtSeconds !== undefined
    ? resetAtSeconds * 1000
    : resetAfterSeconds !== undefined
      ? Date.now() + resetAfterSeconds * 1000
      : undefined;
  return [{
    label: windowLabel(seconds),
    usedPercent: Math.min(100, Math.max(0, usedPercent)),
    resetAt,
  }];
}

function windowLabel(seconds: number | undefined): string {
  if (seconds === undefined) return "Limit";
  const hours = Math.round(seconds / 3600);
  if (hours >= 24 * 7 && hours % (24 * 7) === 0) {
    const weeks = hours / (24 * 7);
    return weeks === 1 ? "Week" : `${weeks} weeks`;
  }
  if (hours >= 24 && hours % 24 === 0) {
    const days = hours / 24;
    return days === 1 ? "Day" : `${days} days`;
  }
  return `${hours}h`;
}

function formatDate(timestamp: number): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(timestamp);
}

function formatRelativeTime(target: number, now: number): string {
  let minutes = Math.max(0, Math.ceil((target - now) / 60_000));
  const days = Math.floor(minutes / (24 * 60));
  minutes -= days * 24 * 60;
  const hours = Math.floor(minutes / 60);
  minutes -= hours * 60;
  if (days) return `in ${days}d ${hours}h`;
  if (hours) return `in ${hours}h ${minutes}m`;
  return `in ${minutes}m`;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function formatNumber(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 1 });
}

function titleCase(value: string): string {
  return value.trim().replace(/(^|[_\s-])\p{L}/gu, (match) => match.toUpperCase()).replaceAll("_", " ");
}

/** Every configured login's subscription windows, as the markdown `/usage` answers with. */
export async function providerUsageSummary(configured: { provider: string; account?: string }[]): Promise<string> {
  const logins = usageLogins(configured);
  if (!logins.length) throw new Error("no providers configured");
  const reports = await collectProviderUsage(logins);
  return reports
    .map((report) => report.usage
      ? formatProviderUsage(report.usage)
      : `**${report.provider}${report.account ? ` (${report.account})` : ""}**\n- ⚠️ ${report.error ?? `subscription usage is not available for ${report.provider}`}`)
    .join("\n\n");
}

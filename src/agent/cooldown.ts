import { runOnAccount } from "../accounts.ts";
import type { ModelEntry } from "../config.ts";
import { fetchUsageForProvider, USAGE_PROVIDERS, type UsageWindow } from "../provider-usage.ts";
import { accountFailure, loginKey } from "./turn.ts";

/** How long a spent login sits out when its provider can't say when it resets. */
const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;

/** When a spent quota comes back, and whether it binds only one model family. */
export interface QuotaReset {
  at: number;
  /** Set when every window that ran out limits a single model family: the
   * login's other models stay usable. */
  model?: string;
}

interface Bench {
  until: number;
  /** Whether `until` is the provider's reported reset, not the default guess. */
  known: boolean;
}

/**
 * Logins whose quota ran out, benched until it comes back. Without this every
 * turn opens on the spent login, fails, and only then falls over.
 */
export class QuotaCooldowns {
  /** Keyed by login, and by model family after `#` for a model-scoped window. */
  private readonly benches = new Map<string, Bench>();
  private readonly resetAt: (entry: ModelEntry, error: string) => Promise<QuotaReset | undefined>;

  constructor(resetAt = usageReset) {
    this.resetAt = resetAt;
  }

  /** Bench the entry's login when `error` says its quota is spent. */
  note(entry: ModelEntry, error: string, now = Date.now()): void {
    if (accountFailure(error) !== "quota") return;
    const login = loginKey(entry);
    this.benches.set(`${login}#`, { until: now + DEFAULT_COOLDOWN_MS, known: false });
    void this.resetAt(entry, error).then((reset) => {
      if (!reset || reset.at <= now) return;
      // A window of one model family spares the login's other models.
      if (reset.model && !this.benches.get(`${login}#`)?.known) this.benches.delete(`${login}#`);
      this.benches.set(`${login}#${reset.model ?? ""}`, { until: reset.at, known: true });
    }).catch(() => {});
  }

  /** Until when the entry sits out, if it does: the latest bench on its login
   * that applies to its model. */
  benched(entry: ModelEntry, now = Date.now()): Bench | undefined {
    const login = `${loginKey(entry)}#`;
    const model = entry.model.toLowerCase();
    let latest: Bench | undefined;
    for (const [key, bench] of this.benches) {
      if (bench.until <= now || !key.startsWith(login)) continue;
      const family = key.slice(login.length);
      if (family && !model.includes(family)) continue;
      if (!latest || bench.until > latest.until) latest = bench;
    }
    return latest;
  }

  /** The candidates that are not benched — none, when every one is. */
  ready<T extends { entry: ModelEntry }>(candidates: T[], now = Date.now()): T[] {
    return candidates.filter(({ entry }) => !this.benched(entry, now));
  }
}

/** When the windows behind a spent quota reset. Only windows that limit the
 * failing model count, and when the error names the window that ran out (a
 * 5-hour or a weekly one), only those — another window at 100% can reset
 * much later and would bench the login for nothing in between. */
export function pickReset(windows: UsageWindow[], model: string, error: string): QuotaReset | undefined {
  const id = model.toLowerCase();
  const spent = windows.filter((window) =>
    window.usedPercent >= 100 && window.resetAt && (!window.model || id.includes(window.model)));
  const named = /5-hour|five.hour/i.test(error)
    ? spent.filter((window) => /5-hour/i.test(window.label))
    : /weekly|7-day|seven.day/i.test(error)
      ? spent.filter((window) => /7-day|weekly/i.test(window.label) || window.model)
      : [];
  const binding = named.length ? named : spent;
  if (!binding.length) return undefined;
  const at = Math.max(...binding.map((window) => window.resetAt!));
  const families = new Set(binding.map((window) => window.model));
  const [family] = families;
  return { at, ...(families.size === 1 && family && { model: family }) };
}

/** When the login's spent windows reset, as its provider reports them. */
async function usageReset({ model, account }: ModelEntry, error: string): Promise<QuotaReset | undefined> {
  const provider = model.split("/", 1)[0];
  if (!USAGE_PROVIDERS.includes(provider)) return undefined;
  const usage = await runOnAccount(account, () => fetchUsageForProvider(provider));
  return pickReset(usage.windows, model, error);
}

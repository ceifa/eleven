import { runOnAccount } from "../accounts.ts";
import type { ModelEntry } from "../config.ts";
import { fetchUsageForProvider, USAGE_PROVIDERS } from "../provider-usage.ts";
import { accountFailure, loginKey } from "./turn.ts";

/** How long a spent login sits out when its provider can't say when it resets. */
const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;

/**
 * Logins whose quota ran out, benched until it comes back. Without this every
 * turn opens on the spent login, fails, and only then falls over.
 */
export class QuotaCooldowns {
  private readonly until = new Map<string, number>();
  private readonly resetAt: (entry: ModelEntry) => Promise<number | undefined>;

  constructor(resetAt = usageResetAt) {
    this.resetAt = resetAt;
  }

  /** Bench the entry's login when `error` says its quota is spent. */
  note(entry: ModelEntry, error: string, now = Date.now()): void {
    if (accountFailure(error) !== "quota") return;
    const key = loginKey(entry);
    this.until.set(key, now + DEFAULT_COOLDOWN_MS);
    void this.resetAt(entry).then((at) => {
      if (at && at > now) this.until.set(key, at);
    }).catch(() => {});
  }

  /** The candidates whose login is not benched — all of them when every one is,
   * since a turn that tries is better than one that refuses outright. */
  ready<T extends { entry: ModelEntry }>(candidates: T[], now = Date.now()): T[] {
    const ready = candidates.filter(({ entry }) => (this.until.get(loginKey(entry)) ?? 0) <= now);
    return ready.length ? ready : candidates;
  }
}

/** When the login's last spent window resets, as its provider reports it. */
async function usageResetAt({ model, account }: ModelEntry): Promise<number | undefined> {
  const provider = model.split("/", 1)[0];
  if (!USAGE_PROVIDERS.includes(provider)) return undefined;
  const usage = await runOnAccount(account, () => fetchUsageForProvider(provider));
  const resets = usage.windows.flatMap((window) => window.usedPercent >= 100 && window.resetAt ? [window.resetAt] : []);
  return resets.length ? Math.max(...resets) : undefined;
}

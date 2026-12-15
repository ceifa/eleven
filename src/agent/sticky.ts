import { entryKey, type ModelEntry } from "../config.ts";
import { findModel } from "./pi.ts";

/** Where a thread's turns landed: the entry that last answered, the entries
 * that failed before it, and when the last turn settled. */
export interface FallbackRecord {
  answered?: string;
  failed: string[];
  at: number;
}

// Past the longest prompt cache a provider keeps (Claude's hour), staying on a
// fallback saves nothing, so the next turn may go back to the lead.
const FALLBACK_IDLE_MS = 60 * 60 * 1000;

/** The record while the conversation is still active, read when a turn starts. */
export function activeFallback(record: FallbackRecord | undefined, now = Date.now()): FallbackRecord | undefined {
  return record && now - record.at <= FALLBACK_IDLE_MS ? record : undefined;
}

/**
 * The plan with the entry that last answered in front, when every usable entry
 * ahead of it failed in this thread: switching back mid-conversation hands a
 * long transcript to a model with none of it cached (see handOff). The entries
 * it skips stay its fallbacks, in order. A lead that never failed here (a
 * config edit) leads as usual.
 */
export function stickyPlan(models: ModelEntry[], record: FallbackRecord | undefined): ModelEntry[] {
  const live = activeFallback(record);
  if (!live?.answered) return models;
  const usable = models.filter((entry) => findModel(entry.model));
  const at = usable.findIndex((entry) => entryKey(entry) === live.answered);
  if (at <= 0 || !usable.slice(0, at).every((entry) => live.failed.includes(entryKey(entry)))) return models;
  return [usable[at]!, ...models.filter((entry) => entry !== usable[at])];
}

/** The record after a turn on top of the one it started from; undefined once nothing is failing. */
export function noteTurn(record: FallbackRecord | undefined, failed: ModelEntry[], answered?: ModelEntry): FallbackRecord | undefined {
  const failing = new Set(record?.failed);
  let last = record?.answered;
  for (const entry of failed) {
    failing.add(entryKey(entry));
    if (entryKey(entry) === last) last = undefined;
  }
  if (answered) {
    last = entryKey(answered);
    failing.delete(last);
  }
  return failing.size ? { answered: last, failed: [...failing], at: Date.now() } : undefined;
}

import { randomUUID } from "node:crypto";
import type { ModelEntry } from "../config.ts";
import { loginKey, type AccountFailure, type AccountSwitch, type TurnFailure } from "../agent/turn.ts";
import { reloginHint } from "../accounts.ts";
import type { RecordedToolCall } from "../threads/reader.ts";
import { formatReset, summarizeToolArgs } from "../util.ts";

/** A button as every channel draws one: a label, and the data a press sends back. */
export interface ChatButton {
  label: string;
  data: string;
}

/** Namespaces our own callback data, so buttons the agent built with its
 * channel tool can never be mistaken for a failover offer. */
export const FAILOVER_PREFIX = "eleven:failover:";

/** How long the buttons stay live. Past it the conversation has moved on far
 * enough that replaying the turn is more surprising than useful. */
const OFFER_TTL_MS = 30 * 60 * 1000;
const MAX_OFFERS = 20;

/** `continue` picks the dead turn up where it stopped, keeping what its tools
 * already did; `restart` branches that attempt away and runs the original
 * request again from nothing. */
export type FailoverMode = "continue" | "restart";

export interface FailoverOffer<T> {
  /** Whatever the channel needs to run the turn again — never inspected here. */
  replay: T;
  /** The plan the retry runs: the next model leads, the rest stay its fallbacks. */
  models: ModelEntry[];
  /** How a restart discards the failed attempt; absent when it cannot be branched away. */
  rewind?: { from: string; to: string };
  /** What the failed attempt ran that the transcript won't show the next model. */
  hiddenToolCalls: RecordedToolCall[];
  sessionKey: string;
  at: number;
}

/** What a failed turn does next: run the continue retry itself, or put the two
 * ways out in the chat and let the person pick. */
export interface FailureResolution {
  /** Set when the failover runs unattended: the untried tail and the prompt
   * that picks the dead turn up on it. */
  retry?: { models: ModelEntry[]; text: string };
  /** Set when the choice went to the chat — the buttons the failure carries. */
  buttons?: ChatButton[][];
}

/** Calls past this are dropped from the prompt, oldest first — a long attempt
 * can run hundreds, and the recent ones are the ones still worth not redoing. */
const MAX_LISTED_CALLS = 15;

/**
 * What a `continue` retry is prompted with. Terse by default: the request and
 * the failed attempt's tool calls sit right above it in the transcript, and the
 * error the last model died on says nothing the next one can use.
 *
 * Isolated nested calls are the exception: they are display-only and never
 * enter the owning model's context. Telling the next model not to repeat
 * side effects it cannot see is worthless, and the ones that matter most are
 * exactly the ones it cannot re-derive by reading the workspace. Those get
 * listed.
 */
export function continuePrompt(hidden: { name: string; args?: Record<string, unknown> }[] = []): string {
  const tail = hidden.slice(-MAX_LISTED_CALLS);
  const dropped = hidden.length - tail.length;
  if (!tail.length) {
    return "[the attempt above was cut off mid-turn. Its tool calls already ran — don't repeat them. Pick it up from there and finish.]";
  }
  const lines = tail.map((call) => {
    const argument = summarizeToolArgs(call.args, 80);
    return `- ${call.name}${argument ? ` ${argument}` : ""}`;
  });
  return [
    "[the attempt above was cut off mid-turn. It ran these tools, which this transcript does not show —",
    "they already happened, so don't repeat them:",
    ...(dropped > 0 ? [`(${dropped} earlier calls omitted)`] : []),
    ...lines,
    "Pick it up from there and finish.]",
  ].join("\n");
}

/** The provider prefix is noise on a button; the account is not, once the
 * same model runs on two of them. */
export function modelName(entry: ModelEntry): string {
  const name = entry.model.split("/").pop() || entry.model;
  return entry.account ? `${name} (${entry.account})` : name;
}

/** A login in the chat's words: its provider, and its account when it has one. */
function loginName(entry: ModelEntry): string {
  const provider = entry.model.split("/", 1)[0]!;
  return entry.account ? `${provider} (${entry.account})` : provider;
}

/**
 * What a login's failure amounts to, said without the provider's own error:
 * that carries request ids, token fragments and whatever else an auth
 * endpoint echoes back. The log keeps it.
 */
export function accountProblem(entry: ModelEntry, reason: AccountFailure, until?: number): string {
  const provider = entry.model.split("/", 1)[0]!;
  const relogin = reloginHint(provider, entry.account);
  if (reason === "auth") return `The ${loginName(entry)} login stopped working — to sign it back in, ${relogin}.`;
  const back = until ? ` until ${formatReset(until)}` : "";
  return `The ${loginName(entry)} login is out of quota${back}. Signing in again won't bring the quota back; ` +
    `only to put another subscription on it, ${relogin}.`;
}

/**
 * What the chat hears when a turn leaves a login whose sign-in or quota
 * failed: the turn now runs on someone else's subscription, and a dead login
 * stays dead until a person signs it back in.
 */
export function accountNotice({ from, to, reason, until }: AccountSwitch): string {
  return `⚠️ ${accountProblem(from, reason, until)} Running on ${modelName(to)} meanwhile.`;
}

/**
 * Announces each login's failure once a day — every turn after the first
 * moves off it the same way, and repeating that is noise. The day is reserved
 * while the notice is in flight, so two turns failing together send one, and
 * given back if the send fails, so the next one tries again.
 */
export class AccountNotices {
  private announced = new Map<string, string>();

  /** Send the notice unless the login was announced today; true when it went out. */
  async announce(change: AccountSwitch, send: (text: string) => Promise<unknown>, today = new Date().toDateString()): Promise<boolean> {
    const key = loginKey(change.from);
    if (this.announced.get(key) === today) return false;
    this.announced.set(key, today);
    try {
      await send(accountNotice(change));
      return true;
    } catch (error) {
      if (this.announced.get(key) === today) this.announced.delete(key);
      throw error;
    }
  }
}

/** One per daemon: a login is the same login in every chat. */
export const accountNotices = new AccountNotices();

/**
 * Pending failover offers, one per failure message.
 *
 * The runner refuses to fail over on its own once an attempt ran tools, because
 * a rewind cannot undo what those tools did. That leaves a turn dead on a spent
 * quota with usable models still in the plan — so the two ways forward go into
 * the chat as buttons and the replay becomes the person's call.
 */
export class FailoverOffers<T> {
  private offers = new Map<string, FailoverOffer<T>>();

  /**
   * Settle a failed turn: with `auto` on, the Continue button's own retry runs
   * unattended — same untried tail, same prompt — and no offer is made at all,
   * so there is no stale keyboard left for anyone to press. Off, or with the
   * plan spent, this is just `offer`.
   *
   * A restart is never the automatic answer: the attempt being failed over
   * already ran tools, so branching it away would hide side effects that
   * happened instead of undoing them.
   */
  resolve(
    sessionKey: string,
    replay: T,
    failure: Pick<TurnFailure, "remaining" | "rewind" | "hiddenToolCalls">,
    auto: boolean,
  ): FailureResolution {
    if (auto && failure.remaining.length) {
      return { retry: { models: failure.remaining, text: continuePrompt(failure.hiddenToolCalls) } };
    }
    return { buttons: this.offer(sessionKey, replay, failure) };
  }

  /** Attach an offer to a conversation's failure, returning its buttons. */
  offer(
    sessionKey: string,
    replay: T,
    failure: Pick<TurnFailure, "remaining" | "rewind" | "hiddenToolCalls">,
  ): ChatButton[][] | undefined {
    const next = failure.remaining[0];
    if (!next) return undefined;
    const id = randomUUID().slice(0, 8);
    this.offers.set(id, {
      replay,
      models: failure.remaining,
      rewind: failure.rewind,
      hiddenToolCalls: failure.hiddenToolCalls,
      sessionKey,
      at: Date.now(),
    });
    // Insertion-ordered: the oldest offer is the first to go.
    if (this.offers.size > MAX_OFFERS) this.offers.delete(this.offers.keys().next().value!);
    const on = modelName(next);
    return [[
      { label: `▶ Continue on ${on}`, data: `${FAILOVER_PREFIX}${id}:continue` },
      { label: `↻ Restart on ${on}`, data: `${FAILOVER_PREFIX}${id}:restart` },
    ]];
  }

  /**
   * Claim the offer behind a callback press. Consumed on the way out, so a
   * double press (or a redelivered update) can only run one retry — the two
   * buttons are two ways to answer the same failure, not two turns. The
   * conversation must match: a stale button must never fire a turn somewhere
   * it wasn't pressed.
   */
  take(callbackData: string, sessionKey: string, now = Date.now()): (FailoverOffer<T> & { mode: FailoverMode }) | undefined {
    if (!callbackData.startsWith(FAILOVER_PREFIX)) return undefined;
    const [id, mode] = callbackData.slice(FAILOVER_PREFIX.length).split(":");
    if (!id || (mode !== "continue" && mode !== "restart")) return undefined;
    const offer = this.offers.get(id);
    if (!offer) return undefined;
    this.offers.delete(id);
    if (offer.sessionKey !== sessionKey || now - offer.at > OFFER_TTL_MS) return undefined;
    return { ...offer, mode };
  }

  /** Retire a conversation's offers — a new turn ran, so its failed one is history. */
  clear(sessionKey: string): void {
    for (const [id, offer] of this.offers) {
      if (offer.sessionKey === sessionKey) this.offers.delete(id);
    }
  }
}

import type { ImageContent } from "@earendil-works/pi-ai";

/** Where a turn lands. The message that triggered it is the one acked and
 *  replied to — the newest one that has an id. */
export interface BurstTarget {
  triggerMessageId?: unknown;
}

interface Burst<T> {
  target: T;
  prompts: string[];
  images: ImageContent[];
}

/**
 * Prepared messages per conversation, waiting for their siblings still in
 * preparation before becoming (or steering into) one turn. A message alone
 * flushes the moment it is prepared; messages that arrive together (an album,
 * a photo sent with a voice note still being transcribed) flush as one. The
 * flush runs outside the channel's per-chat preparation lane, so a message
 * landing mid-turn reaches the runner (which steers it into the live turn)
 * instead of waiting the whole turn out.
 */
export class Bursts<T extends BurstTarget> {
  private bursts = new Map<string, Burst<T>>();
  // Messages of a conversation between arrival and end of preparation. A burst
  // must not flush while this is non-zero: a fast photo would start a turn
  // without the slow audio (whisper) sent along with it.
  private preparing = new Map<string, number>();
  private run: (target: T, text: string, images: ImageContent[]) => void;

  constructor(run: (target: T, text: string, images: ImageContent[]) => void) {
    this.run = run;
  }

  /** A message of `key` entered preparation (queued, downloading, being
   *  transcribed). Call the returned release once it is done, whatever happened. */
  prepare(key: string): () => void {
    this.preparing.set(key, (this.preparing.get(key) ?? 0) + 1);
    return () => {
      const left = (this.preparing.get(key) ?? 1) - 1;
      if (left > 0) {
        this.preparing.set(key, left);
        return;
      }
      this.preparing.delete(key);
      this.flush(key);
    };
  }

  /** Queue a prepared message for its conversation's next turn. */
  enqueue(key: string, target: T, prompt: string, images: ImageContent[]): void {
    const burst = this.bursts.get(key);
    if (!burst) this.bursts.set(key, { target, prompts: [prompt], images: [...images] });
    else {
      burst.prompts.push(prompt);
      burst.images.push(...images);
      burst.target = { ...target, triggerMessageId: target.triggerMessageId ?? burst.target.triggerMessageId };
    }
    this.flush(key);
  }

  /** Drop a conversation's pending burst (/stop and /new discard queued input). */
  discard(key: string): boolean {
    return this.bursts.delete(key);
  }

  /** Flush every pending burst now: the turn registers as in-flight, so a
   *  restart wakes the conversation instead of silently dropping the messages. */
  flushAll(): void {
    for (const key of [...this.bursts.keys()]) this.flush(key);
  }

  private flush(key: string): void {
    const burst = this.bursts.get(key);
    // A sibling message is still being prepared (e.g. a long transcription):
    // its release flushes once it drains.
    if (!burst || this.preparing.get(key)) return;
    this.bursts.delete(key);
    this.run(burst.target, burst.prompts.join("\n\n"), burst.images);
  }
}

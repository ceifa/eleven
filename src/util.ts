import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Read a JSON state file. Only a *missing* file yields `fallback`: a permission
 * or I/O failure, or unparsable content, throws.
 *
 * Collapsing those into `fallback` made a transient read failure look like a
 * fresh install — and since every store writes itself back, the next write
 * persisted that emptiness over real state. An unreadable thread index became a
 * permanently empty one; an unreadable pending-turn ledger silently dropped the
 * very turns it exists to recover. Loud beats laundered — which is what
 * `load()` in config.ts has always done for the config file.
 */
export function readJsonFile<T>(file: string, fallback: T): T {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw new Error(`Could not read ${file}: ${error}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error: unknown) {
    throw new Error(`Could not parse ${file}: ${error}`);
  }
}

/** Write a JSON state file atomically (tmp + rename), creating parent dirs. */
export function writeJsonFile(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, file);
}

const PERSIST_DELAY_MS = 500;

/**
 * Debounced persistence for state files touched on the message hot path: a
 * burst of updates costs one write, at most PERSIST_DELAY_MS after the first.
 * Flushes on process exit; a hard kill loses at most half a second of state.
 */
export function debouncedWriter(write: () => void): () => void {
  let timer: NodeJS.Timeout | undefined;
  const flush = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    write();
  };
  process.on("exit", flush);
  return () => {
    if (timer) return; // a write is already scheduled; it will pick up this change
    timer = setTimeout(() => {
      timer = undefined;
      write();
    }, PERSIST_DELAY_MS);
    timer.unref();
  };
}

/**
 * Chain `op` onto a keyed promise lane so ops on the same key never overlap,
 * cleaning up the map entry once the lane drains. Rejections propagate to the
 * caller of `op` but never poison the lane for the next op.
 */
export function keyedLane<T>(lanes: Map<string, Promise<unknown>>, key: string, op: () => Promise<T>): Promise<T> {
  const lane = (lanes.get(key) ?? Promise.resolve()).catch(() => {}).then(op);
  lanes.set(key, lane);
  void lane.catch(() => {}).finally(() => {
    if (lanes.get(key) === lane) lanes.delete(key);
  });
  return lane;
}

/** Mark `key` most-recently-used (Maps iterate in insertion order, so the
 * oldest entry is always `map.keys().next().value`). */
export function lruTouch<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value !== undefined) {
    map.delete(key);
    map.set(key, value);
  }
  return value;
}

/** Read `length` bytes at `offset`; shorter if the file shrank meanwhile. */
export async function readFileSlice(file: string, offset: number, length: number): Promise<Buffer> {
  const handle = await open(file, "r");
  try {
    // allocUnsafe: every byte is either overwritten by read() or cut by subarray.
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** The text blocks of a pi message content array, as one string. A message with
 *  more than one — a runtime that spoke between its own tool calls — settled
 *  them apart, so they are paragraphs and not one sentence cut in half. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is { type: "text"; text: string } => (c as { type?: string }).type === "text")
    .map((c) => c.text)
    .join("\n\n");
}

/** One-line preview of a tool call's args for live chips and transcript rows —
 * the most telling string field, capped. The full object travels separately. */
export function summarizeToolArgs(args: unknown, cap = 120): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, unknown>;
  // Claude Code's shell tools have the model label each command for a human reader.
  const label = typeof a.description === "string" ? a.description.trim() : "";
  const command = label && typeof a.command === "string" ? `${label} · ${a.command}` : a.command;
  const value = a.path ?? a.file_path ?? command ?? a.pattern ?? Object.values(a)[0];
  return typeof value === "string" ? value.slice(0, cap) : "";
}

/** A reset time as the chat reads it: the hour today, the day too past it. */
export function formatReset(at: number, now = Date.now()): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === new Date(now).toDateString()) return time;
  return `${date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })} ${time}`;
}

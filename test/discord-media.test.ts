import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { APIAttachment } from "discord-api-types/v10";

// The media store resolves its directory from the environment at import time.
const STATE_DIR = mkdtempSync(join(tmpdir(), "eleven-discord-media-"));
process.env.ELEVEN_STATE_DIR = STATE_DIR;

const { collectInboundMedia } = await import("../src/channels/discord/media.ts");

test.after(() => rmSync(STATE_DIR, { recursive: true, force: true }));

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

test("an image goes to the model typed by its bytes, not by what Discord declared", async () => {
  const files: Record<string, Buffer> = { "https://cdn/png": PNG, "https://cdn/heic": Buffer.from("....ftypheic") };
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string) => new Response(new Uint8Array(files[url]!))) as typeof fetch;
  try {
    const attachment = (url: string, content_type: string) => ({ id: url, filename: "image.png", size: 12, url, proxy_url: url, content_type }) as APIAttachment;
    const media = await collectInboundMedia([attachment("https://cdn/png", "image/webp"), attachment("https://cdn/heic", "image/heic")]);
    assert.deepEqual(media.images, [{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }]);
    assert.deepEqual(media.notes.map((note) => note.match(/\(([^)]+)\)\]$/)?.[1]), ["image/png", "image/heic"]);
  } finally {
    globalThis.fetch = original;
  }
});

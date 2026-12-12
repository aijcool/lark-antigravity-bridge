import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, utimes, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  detectExtensionFromMagic,
  downloadMessageAttachment,
  formatResourceDownloadError,
  pruneMediaDir,
  resolveAttachmentFileName,
  type MessageResourceGetter,
} from "../src/lark/media.ts";

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

describe("lark media download", () => {
  it("detects extensions from magic bytes", () => {
    assert.equal(detectExtensionFromMagic(PNG_HEADER), ".png");
    assert.equal(detectExtensionFromMagic(JPEG_HEADER), ".jpg");
    assert.equal(detectExtensionFromMagic(Buffer.from("%PDF-1.7\n")), ".pdf");
    assert.equal(detectExtensionFromMagic(Buffer.from("plain text")), null);
  });

  it("downloads image stream and assigns extension from magic bytes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lark-agy-media-"));
    try {
      const mockClient: MessageResourceGetter = {
        im: {
          v1: {
            messageResource: {
              get: async ({ params, path }) => {
                assert.equal(params.type, "image");
                assert.equal(path.message_id, "om_1234567890");
                assert.equal(path.file_key, "img_v3_abcdef");
                return {
                  getReadableStream: () => Readable.from([PNG_HEADER]),
                  headers: { "content-type": "application/octet-stream" },
                };
              },
            },
          },
        },
      };

      const item = await downloadMessageAttachment(
        mockClient,
        "om_1234567890",
        { kind: "image", fileKey: "img_v3_abcdef" },
        { destDir: dir, index: 0 },
      );
      assert.equal(item.kind, "image");
      assert.ok(item.path.endsWith(".png"), `expected .png, got ${item.path}`);
      const written = await readFile(item.path);
      assert.deepEqual(written, PNG_HEADER);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves sanitized filename for file attachments and enforces size cap", async () => {
    const name = resolveAttachmentFileName({
      messageId: "om_999999",
      index: 1,
      ref: { kind: "file", fileKey: "file_1", fileName: "../../财务 报告(2026).PDF" },
      buffer: Buffer.from("%PDF-1.4"),
      nowMs: 1700000000000,
    });
    assert.match(name, /^1700000000000_om_999999_1_.*\.pdf$/);
    assert.ok(!name.includes(".."));
    assert.ok(!name.includes("/"));

    const dir = await mkdtemp(join(tmpdir(), "lark-agy-limit-"));
    try {
      const mockClient: MessageResourceGetter = {
        im: {
          v1: {
            messageResource: {
              get: async () => ({
                getReadableStream: () => Readable.from([Buffer.alloc(2048)]),
                headers: { "content-type": "image/png" },
              }),
            },
          },
        },
      };
      await assert.rejects(
        () =>
          downloadMessageAttachment(
            mockClient,
            "om_1",
            { kind: "image", fileKey: "img_big" },
            { destDir: dir, maxBytes: 1024 },
          ),
        /超过/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("formats Feishu permission error with actionable hint", () => {
    const err = {
      response: {
        data: Buffer.from(JSON.stringify({ code: 99991672, msg: "Access denied. One of the following scopes is required: [im:resource]" })),
      },
    };
    const msg = formatResourceDownloadError(err);
    assert.match(msg, /im:resource/);
    assert.match(msg, /99991672/);
  });

  it("prunes expired and excess files in media directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lark-agy-prune-"));
    try {
      const now = Date.now();
      const oldFile = join(dir, "old.png");
      const f1 = join(dir, "f1.png");
      const f2 = join(dir, "f2.png");
      const f3 = join(dir, "f3.png");
      await writeFile(oldFile, "a");
      await writeFile(f1, "b");
      await writeFile(f2, "c");
      await writeFile(f3, "d");

      await utimes(oldFile, new Date(now - 10_000), new Date(now - 10_000));
      await utimes(f1, new Date(now - 3000), new Date(now - 3000));
      await utimes(f2, new Date(now - 2000), new Date(now - 2000));
      await utimes(f3, new Date(now - 1000), new Date(now - 1000));

      await pruneMediaDir(dir, { maxFiles: 2, maxAgeMs: 5000, now });
      const remaining = (await readdir(dir)).sort();
      assert.deepEqual(remaining, ["f2.png", "f3.png"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

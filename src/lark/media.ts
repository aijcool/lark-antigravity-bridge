import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { extname, join, basename } from "node:path";
import type { Readable } from "node:stream";
import type * as Lark from "@larksuiteoapi/node-sdk";
import type { DownloadedAttachmentRef, IncomingAttachmentRef } from "../bot/text.js";
import { mediaDir } from "../paths.js";

export const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_FILES = 200;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function detectExtensionFromMagic(buf: Buffer): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return ".png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return ".jpg";
  }
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return ".gif";
  }
  if (buf.length >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return ".webp";
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return ".bmp";
  }
  if (buf.length >= 4 &&
      ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
       (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))) {
    return ".tiff";
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-") {
    return ".pdf";
  }
  return null;
}

const CONTENT_TYPE_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/svg+xml": ".svg",
  "image/tiff": ".tiff",
  "image/heic": ".heic",
  "image/heif": ".heic",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
  "text/csv": ".csv",
};

export function extensionFromContentType(contentType?: string): string | null {
  if (!contentType) return null;
  const mime = contentType.split(";")[0]?.trim().toLowerCase();
  if (!mime) return null;
  return CONTENT_TYPE_EXT[mime] ?? null;
}

export function sanitizeFileNamePart(raw: string, maxLen = 48): string {
  const cleaned = raw
    .replace(/[/\\]/g, "_")
    .replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]+/g, "_")
    .replace(/^\.+/, "")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
  return cleaned.slice(0, maxLen) || "attachment";
}

export function resolveAttachmentFileName(opts: {
  messageId: string;
  index: number;
  ref: IncomingAttachmentRef;
  buffer: Buffer;
  contentType?: string;
  nowMs?: number;
}): string {
  const ts = opts.nowMs ?? Date.now();
  const msgPart = sanitizeFileNamePart(opts.messageId.slice(-10), 12);
  const magicExt = detectExtensionFromMagic(opts.buffer);
  const headerExt = extensionFromContentType(opts.contentType);

  if (opts.ref.kind === "file" && opts.ref.fileName) {
    const base = basename(opts.ref.fileName);
    const rawExt = extname(base);
    const safeExt = rawExt && /^\.[a-zA-Z0-9]{1,10}$/.test(rawExt) ? rawExt.toLowerCase() : "";
    const stem = sanitizeFileNamePart(rawExt ? base.slice(0, -rawExt.length) : base, 48);
    const ext = safeExt || magicExt || headerExt || ".bin";
    return `${ts}_${msgPart}_${opts.index}_${stem}${ext}`;
  }

  const keyPart = sanitizeFileNamePart(opts.ref.fileKey.slice(-12), 16);
  const fallbackExt = opts.ref.kind === "image" ? ".png" : ".bin";
  const ext = magicExt || headerExt || fallbackExt;
  return `${ts}_${msgPart}_${opts.index}_${keyPart}${ext}`;
}

export async function readStreamWithLimit(stream: Readable, maxBytes = MAX_MEDIA_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) {
      stream.destroy();
      const mb = Math.round(maxBytes / (1024 * 1024));
      throw new Error(`附件大小超过 ${mb} MB 限制`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

interface FeishuErrorShape {
  code?: number;
  msg?: string;
}

function tryParseFeishuErrorBody(data: unknown): FeishuErrorShape | null {
  if (!data) return null;
  if (Buffer.isBuffer(data)) {
    try {
      const parsed = JSON.parse(data.toString("utf8")) as FeishuErrorShape;
      if (typeof parsed.code === "number" || typeof parsed.msg === "string") return parsed;
    } catch {
      return null;
    }
  }
  if (typeof data === "string") {
    try {
      const parsed = JSON.parse(data) as FeishuErrorShape;
      if (typeof parsed.code === "number" || typeof parsed.msg === "string") return parsed;
    } catch {
      return null;
    }
  }
  if (typeof data === "object") {
    const obj = data as FeishuErrorShape;
    if (typeof obj.code === "number" || typeof obj.msg === "string") return obj;
  }
  return null;
}

export function formatResourceDownloadError(err: unknown): string {
  const e = err as {
    message?: string;
    code?: number;
    msg?: string;
    response?: { data?: unknown; status?: number };
  };
  const body = tryParseFeishuErrorBody(e?.response?.data) ?? (typeof e?.code === "number" ? { code: e.code, msg: e.msg } : null);
  const detail = body?.msg
    ? `${body.msg}${body.code !== undefined ? ` (code ${body.code})` : ""}`
    : e?.message || String(err);

  if (body?.code === 99991672 || /99991672|im:resource|no permission|access denied/i.test(detail)) {
    return `缺少飞书读取消息资源权限，请在飞书开放平台为应用开通 im:resource 权限并发布版本（${detail}）`;
  }
  return detail;
}

export interface MessageResourceGetter {
  im: {
    v1: {
      messageResource: {
        get: (payload: {
          params: { type: string };
          path: { message_id: string; file_key: string };
        }) => Promise<{
          getReadableStream: () => Readable;
          headers?: Record<string, string | string[] | undefined>;
        }>;
      };
    };
  };
}

export async function downloadMessageAttachment(
  client: Pick<Lark.Client, "im"> | MessageResourceGetter,
  messageId: string,
  ref: IncomingAttachmentRef,
  opts?: { destDir?: string; index?: number; maxBytes?: number },
): Promise<DownloadedAttachmentRef> {
  const destDir = opts?.destDir ?? mediaDir();
  const index = opts?.index ?? 0;
  const maxBytes = opts?.maxBytes ?? MAX_MEDIA_BYTES;
  const type = ref.kind === "image" ? "image" : "file";

  const res = await (client as MessageResourceGetter).im.v1.messageResource.get({
    path: { message_id: messageId, file_key: ref.fileKey },
    params: { type },
  });

  const rawHeader = res.headers?.["content-type"] ?? res.headers?.["Content-Type"];
  const contentType = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const buffer = await readStreamWithLimit(res.getReadableStream(), maxBytes);

  if (ref.kind === "image" && contentType && contentType.toLowerCase().includes("application/json")) {
    const errBody = tryParseFeishuErrorBody(buffer);
    if (errBody && errBody.code && errBody.code !== 0) {
      throw Object.assign(new Error(errBody.msg || `Feishu error ${errBody.code}`), {
        code: errBody.code,
        msg: errBody.msg,
      });
    }
  }

  if (buffer.length === 0) {
    throw new Error("下载到的附件为空");
  }

  await mkdir(destDir, { recursive: true, mode: 0o700 });
  const fileName = resolveAttachmentFileName({
    messageId,
    index,
    ref,
    buffer,
    contentType,
  });
  const filePath = join(destDir, fileName);
  await writeFile(filePath, buffer, { mode: 0o600 });

  void pruneMediaDir(destDir).catch(() => undefined);

  return {
    kind: ref.kind,
    path: filePath,
    fileName: ref.fileName,
  };
}

export async function pruneMediaDir(
  dir: string,
  opts?: { maxFiles?: number; maxAgeMs?: number; now?: number },
): Promise<void> {
  const maxFiles = opts?.maxFiles ?? DEFAULT_MAX_FILES;
  const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = opts?.now ?? Date.now();

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }

  const files: { path: string; mtimeMs: number }[] = [];
  for (const name of entries) {
    const full = join(dir, name);
    try {
      const s = await stat(full);
      if (s.isFile()) files.push({ path: full, mtimeMs: s.mtimeMs });
    } catch {
      // ignore vanished files
    }
  }

  const kept: { path: string; mtimeMs: number }[] = [];
  for (const f of files) {
    if (now - f.mtimeMs > maxAgeMs) {
      await unlink(f.path).catch(() => undefined);
    } else {
      kept.push(f);
    }
  }

  if (kept.length > maxFiles) {
    kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excess = kept.length - maxFiles;
    for (let i = 0; i < excess; i += 1) {
      await unlink(kept[i].path).catch(() => undefined);
    }
  }
}

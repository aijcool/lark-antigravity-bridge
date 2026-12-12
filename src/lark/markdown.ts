/**
 * Feishu Card JSON 2.0 Markdown preprocessor and smart chunker.
 *
 * Addresses three Feishu rendering quirks:
 * 1. Card 1.0 `markdown` lacked GFM tables and inline code backticks; Card 2.0
 *    supports both, provided tables are separated from preceding prose by a
 *    blank line and fenced code blocks are balanced.
 * 2. H1/H2 (`#` / `##`) render overly large inside chat cards, so top-level
 *    headings are normalized to H4/H5 while leaving fenced code untouched.
 * 3. Card payloads have a 30 KB UTF-8 JSON limit. Long replies are split by
 *    UTF-8 byte budget while preserving code fences and repeating GFM table
 *    headers across continuation cards.
 */

export const DEFAULT_CARD_MAX_BYTES = 20_000;

const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})([^\n]*)$/;
const TABLE_ROW_RE = /^[ \t]*\|.+\|[ \t]*$/;
const TABLE_ALIGN_RE = /^[ \t]*\|[ \t]*:?-{2,}:?(?:[ \t]*\|[ \t]*:?-{2,}:?)*[ \t]*\|?[ \t]*$/;

/**
 * If `text` ends inside an unclosed fenced code block (common mid-stream),
 * append a matching closing fence so Feishu Card 2.0 does not misparse the
 * incomplete block or swallow trailing elements.
 */
export function closeUnbalancedCodeFence(text: string): string {
  const lines = text.split("\n");
  let activeMarker: string | null = null;

  for (const line of lines) {
    const m = line.match(FENCE_OPEN_RE);
    if (!m) continue;
    const marker = m[2];
    const info = m[3].trim();
    if (activeMarker === null) {
      activeMarker = marker;
    } else if (
      marker[0] === activeMarker[0] &&
      marker.length >= activeMarker.length &&
      info === ""
    ) {
      activeMarker = null;
    }
  }

  if (activeMarker !== null) {
    return `${text}${text.endsWith("\n") ? "" : "\n"}${activeMarker}`;
  }
  return text;
}

export interface FormatMarkdownOptions {
  /** Close any unclosed code fence for live streaming previews. */
  streaming?: boolean;
  /** Demote H1/H2 headings to H4/H5 so chat bubbles stay compact (default true). */
  demoteHeadings?: boolean;
}

/**
 * Normalize GFM Markdown for Feishu Card JSON 2.0 `tag: "markdown"`.
 */
export function formatFeishuMarkdown(raw: string, opts?: FormatMarkdownOptions): string {
  if (!raw) return "";
  let text = raw.replace(/\r\n?/g, "\n");
  if (opts?.streaming) {
    text = closeUnbalancedCodeFence(text);
  }

  // 1. Extract balanced fenced code blocks so nothing inside code is mutated.
  const codeBlocks: string[] = [];
  const lines = text.split("\n");
  const outLines: string[] = [];
  let inFence = false;
  let fenceMarker = "";
  let fenceBuf: string[] = [];

  for (const line of lines) {
    const m = line.match(FENCE_OPEN_RE);
    if (!inFence) {
      if (m) {
        inFence = true;
        fenceMarker = m[2];
        fenceBuf = [line];
      } else {
        outLines.push(line);
      }
    } else {
      fenceBuf.push(line);
      if (
        m &&
        m[2][0] === fenceMarker[0] &&
        m[2].length >= fenceMarker.length &&
        m[3].trim() === ""
      ) {
        const idx = codeBlocks.push(fenceBuf.join("\n")) - 1;
        outLines.push(`\u0000CB_${idx}\u0000`);
        inFence = false;
        fenceMarker = "";
        fenceBuf = [];
      }
    }
  }
  if (inFence && fenceBuf.length > 0) {
    const idx = codeBlocks.push(`${fenceBuf.join("\n")}\n${fenceMarker}`) - 1;
    outLines.push(`\u0000CB_${idx}\u0000`);
  }

  // 2. Process prose lines: heading normalization + table spacing + code spacing.
  const demoteHeadings = opts?.demoteHeadings ?? true;
  const hasLargeHeading = demoteHeadings && outLines.some((l) => /^#{1,3}\s+\S/.test(l));

  const spaced: string[] = [];
  for (let i = 0; i < outLines.length; i += 1) {
    let line = outLines[i];
    const prev = spaced.length > 0 ? spaced[spaced.length - 1] : "";
    const next = i + 1 < outLines.length ? outLines[i + 1] : "";

    const isPlaceholder = /^\u0000CB_\d+\u0000$/.test(line);
    if (isPlaceholder) {
      if (prev.trim() !== "") spaced.push("");
      spaced.push(line);
      if (next.trim() !== "" && !/^\u0000CB_\d+\u0000$/.test(next)) {
        spaced.push("");
      }
      continue;
    }

    if (hasLargeHeading) {
      if (/^#\s+(.+)$/.test(line)) {
        line = line.replace(/^#\s+(.+)$/, "#### $1");
      } else if (/^#{2,6}\s+(.+)$/.test(line)) {
        line = line.replace(/^#{2,6}\s+(.+)$/, "##### $1");
      }
    }

    // Ensure a blank line before the start of a GFM table (header + separator row).
    const startsTable =
      TABLE_ROW_RE.test(line) &&
      TABLE_ALIGN_RE.test(next) &&
      !TABLE_ROW_RE.test(prev);
    if (startsTable && prev.trim() !== "") {
      spaced.push("");
    }

    spaced.push(line);

    // Ensure a blank line after a GFM table before non-table prose.
    const inTable =
      TABLE_ROW_RE.test(line) &&
      (TABLE_ALIGN_RE.test(line) || TABLE_ROW_RE.test(prev));
    if (inTable && next.trim() !== "" && !TABLE_ROW_RE.test(next)) {
      spaced.push("");
    }
  }

  let result = spaced.join("\n");
  // Collapse 3+ consecutive blank lines into a single blank line.
  result = result.replace(/\n{3,}/g, "\n\n");

  // 3. Restore fenced code blocks verbatim.
  for (let i = 0; i < codeBlocks.length; i += 1) {
    result = result.replace(`\u0000CB_${i}\u0000`, () => codeBlocks[i]);
  }

  return result.trim();
}

export interface SplitMarkdownOptions {
  /** Maximum UTF-8 byte budget per chunk (default 20,000 bytes). */
  maxBytes?: number;
}

function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

function sliceByUtf8Bytes(line: string, maxBytes: number): string[] {
  if (utf8Bytes(line) <= maxBytes) return [line];
  const parts: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of line) {
    const b = utf8Bytes(ch);
    if (currentBytes + b > maxBytes && current.length > 0) {
      parts.push(current);
      current = ch;
      currentBytes = b;
    } else {
      current += ch;
      currentBytes += b;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

/**
 * Split formatted Markdown into chunks within `maxBytes` UTF-8 bytes:
 * - Closes and reopens active fenced code blocks (` ```lang `) across chunks.
 * - Repeats GFM table header + alignment rows when a large table spans chunks.
 * - Prefers breaking before headings or blank lines when past 75% capacity.
 */
export function splitMarkdownChunks(text: string, opts?: SplitMarkdownOptions): string[] {
  const maxBytes = Math.max(512, opts?.maxBytes ?? DEFAULT_CARD_MAX_BYTES);
  if (!text) return [""];
  if (utf8Bytes(text) <= maxBytes) return [text];

  const rawLines = text.split("\n");
  const lines: string[] = [];
  for (const l of rawLines) {
    if (utf8Bytes(l) > maxBytes - 64) {
      lines.push(...sliceByUtf8Bytes(l, maxBytes - 64));
    } else {
      lines.push(l);
    }
  }

  const chunks: string[] = [];
  let buf: string[] = [];
  let bufBytes = 0;

  let activeFenceOpen: string | null = null;
  let activeFenceMarker: string | null = null;
  let tableHeader: [string, string] | null = null;

  const flush = () => {
    if (buf.length === 0) return;
    let chunk = buf.join("\n");
    if (activeFenceMarker !== null) {
      chunk += `\n${activeFenceMarker}`;
    }
    chunks.push(chunk.trim());
    buf = [];
    bufBytes = 0;

    if (activeFenceOpen !== null) {
      buf.push(activeFenceOpen);
      bufBytes += utf8Bytes(activeFenceOpen) + 1;
    } else if (tableHeader !== null) {
      buf.push(tableHeader[0], tableHeader[1]);
      bufBytes += utf8Bytes(tableHeader[0]) + utf8Bytes(tableHeader[1]) + 2;
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const next = i + 1 < lines.length ? lines[i + 1] : "";
    const lineBytes = utf8Bytes(line) + (buf.length > 0 ? 1 : 0);
    const closeReserve = activeFenceMarker ? utf8Bytes(activeFenceMarker) + 2 : 0;

    const isHeading = activeFenceMarker === null && /^#{1,6}\s/.test(line);
    const isBlank = activeFenceMarker === null && line.trim() === "";
    const nearCapacity = bufBytes > maxBytes * 0.78;

    // Avoid splitting immediately between a table header row and its alignment row.
    const isTableHeaderStart =
      activeFenceMarker === null &&
      tableHeader === null &&
      TABLE_ROW_RE.test(line) &&
      TABLE_ALIGN_RE.test(next);
    const headerPairBytes = isTableHeaderStart ? lineBytes + utf8Bytes(next) + 1 : lineBytes;

    if (
      buf.length > 0 &&
      (bufBytes + headerPairBytes + closeReserve > maxBytes ||
        ((isHeading || isBlank) && nearCapacity))
    ) {
      flush();
      if (isBlank && buf.length === 0) {
        continue;
      }
    }

    // Update code fence tracking
    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const marker = fenceMatch[2];
      const info = fenceMatch[3].trim();
      if (activeFenceMarker === null) {
        activeFenceOpen = line;
        activeFenceMarker = marker;
        tableHeader = null;
      } else if (
        marker[0] === activeFenceMarker[0] &&
        marker.length >= activeFenceMarker.length &&
        info === ""
      ) {
        activeFenceOpen = null;
        activeFenceMarker = null;
      }
    } else if (activeFenceMarker === null) {
      // Update GFM table tracking
      if (tableHeader === null) {
        if (TABLE_ROW_RE.test(line) && TABLE_ALIGN_RE.test(next)) {
          tableHeader = [line, next];
        }
      } else if (!TABLE_ROW_RE.test(line)) {
        tableHeader = null;
      }
    }

    buf.push(line);
    bufBytes += utf8Bytes(line) + 1;
  }

  if (buf.length > 0) {
    let chunk = buf.join("\n");
    if (activeFenceMarker !== null) {
      chunk += `\n${activeFenceMarker}`;
    }
    const trimmed = chunk.trim();
    if (trimmed) chunks.push(trimmed);
  }

  return chunks.length > 0 ? chunks : [""];
}

/**
 * Produce a single-line plain summary for Card 2.0 `config.summary.content`
 * (displayed in the Feishu chat list preview).
 */
export function summarizeForCardPreview(markdown: string, fallback = "Antigravity", maxChars = 60): string {
  const cleaned = markdown
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^[#>*|\-\s]+/gm, " ")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`;
}

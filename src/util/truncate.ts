/**
 * Output truncation helper for release-scribe.
 *
 * All tool and command output that can be exposed to the model or
 * pasted into a UI must flow through `truncateText` to enforce the
 * project-mandated 50 KB / 2000 line ceiling. The helper is pure (no
 * I/O, no globals) so callers can use it from sync or async paths
 * without re-implementing the same bounds.
 *
 * The default mode is "tail" (keep the most recent content) because
 * release-context output (commit messages, status text) is usually
 * more useful at the bottom of a buffer. Callers that want the
 * opposite should pass `mode: "head"`.
 */

import { Buffer } from "node:buffer";

/** Default byte ceiling — matches Pi's tool-output limits. */
export const DEFAULT_MAX_BYTES = 50_000;

/** Default line ceiling — matches Pi's tool-output limits. */
export const DEFAULT_MAX_LINES = 2_000;

/** Default truncation mode: keep tail. */
export const DEFAULT_MODE: TruncateMode = "tail";

/** Strategy used when the input exceeds the configured limits. */
export type TruncateMode = "head" | "tail";

/** Options accepted by {@link truncateText}. */
export interface TruncateOptions {
  /** Maximum number of bytes kept in the output. */
  maxBytes?: number;
  /** Maximum number of lines kept in the output. */
  maxLines?: number;
  /** Whether to keep the beginning or the end of the input. */
  mode?: TruncateMode;
  /** Marker inserted between the two halves when truncating by lines. */
  marker?: string;
}

/** Result of a truncation pass. */
export interface TruncateResult {
  /** Final text after truncation. */
  text: string;
  /** True when any limit forced content to be dropped. */
  truncated: boolean;
  /** Total bytes in the input. */
  totalBytes: number;
  /** Total lines in the input. */
  totalLines: number;
  /** Bytes kept in the output. */
  outputBytes: number;
  /** Lines kept in the output. */
  outputLines: number;
  /** Limit that triggered truncation, if any. */
  truncatedBy?: "bytes" | "lines" | "none";
}

/** Default marker inserted at the truncation point. */
export const DEFAULT_MARKER = "\n[truncated]\n";

/**
 * Truncate `text` to the configured byte/line limits.
 *
 * The function never throws. Invalid options (e.g. negative limits) are
 * clamped to safe defaults so callers can pass user-provided values without
 * wrapping them in try/catch.
 */
export function truncateText(input: string, options: TruncateOptions = {}): TruncateResult {
  const text = typeof input === "string" ? input : "";
  const maxBytes = clampLimit(options.maxBytes, DEFAULT_MAX_BYTES, 1);
  const maxLines = clampLimit(options.maxLines, DEFAULT_MAX_LINES, 1);
  const mode: TruncateMode = options.mode === "head" ? "head" : DEFAULT_MODE;
  const marker = typeof options.marker === "string" ? options.marker : DEFAULT_MARKER;

  const totalBytes = byteLength(text);
  const totalLines = countLines(text);

  if (totalBytes <= maxBytes && totalLines <= maxLines) {
    return {
      text,
      truncated: false,
      totalBytes,
      totalLines,
      outputBytes: totalBytes,
      outputLines: totalLines,
      truncatedBy: "none",
    };
  }

  if (totalLines > maxLines) {
    const { text: limitedText } = limitByLines(text, maxLines, mode, marker);
    return {
      text: limitedText,
      truncated: true,
      totalBytes,
      totalLines,
      outputBytes: byteLength(limitedText),
      outputLines: countLines(limitedText),
      truncatedBy: "lines",
    };
  }

  const limitedText = limitByBytes(text, maxBytes, mode, marker);
  return {
    text: limitedText,
    truncated: true,
    totalBytes,
    totalLines,
    outputBytes: byteLength(limitedText),
    outputLines: countLines(limitedText),
    truncatedBy: "bytes",
  };
}

/** Return UTF-8 byte length of a string. */
export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Count lines using LF as separator. Trailing empty line is not counted. */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  let count = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) count += 1;
  }
  // A trailing LF does not add a logical line.
  if (text.charCodeAt(text.length - 1) === 10) {
    count -= 1;
  }
  return Math.max(0, count);
}

function limitByLines(
  text: string,
  maxLines: number,
  mode: TruncateMode,
  marker: string,
): { text: string; dropped: number } {
  // Splitting once is cheaper than splitting for every line, but for
  // precision we walk the buffer manually so we preserve the original
  // line endings (LF, CRLF, CR).
  const lines: { start: number; end: number }[] = [];
  let lineStart = 0;
  for (let index = 0; index <= text.length; index += 1) {
    if (index === text.length || text.charCodeAt(index) === 10) {
      // Line includes the trailing LF (except for the very last logical
      // line that has no terminator).
      const lineEnd = index < text.length ? index + 1 : index;
      lines.push({ start: lineStart, end: lineEnd });
      lineStart = lineEnd;
    }
  }
  if (lines.length <= maxLines) {
    return { text, dropped: 0 };
  }

  const kept = mode === "head" ? lines.slice(0, maxLines) : lines.slice(-maxLines);
  if (kept.length === 0) {
    return { text, dropped: lines.length };
  }
  const first = kept[0] as { start: number; end: number };
  const last = kept[kept.length - 1] as { start: number; end: number };
  const dropped = lines.length - kept.length;
  const keptSlice = text.slice(first.start, last.end);
  // In tail mode, prepend the marker so the reader sees that the
  // beginning was dropped. In head mode, append it. The marker is
  // expected to be a self-contained line (newline-terminated) so the
  // visual layout stays clean on both sides.
  const result = mode === "head" ? `${keptSlice}${marker}` : `${marker}${keptSlice}`;
  return { text: result, dropped };
}

function limitByBytes(text: string, maxBytes: number, mode: TruncateMode, marker: string): string {
  // Convert the byte budget to a character index by walking the string.
  // We are conservative: a single character can be up to 4 bytes, so we
  // keep checking as we go.
  if (mode === "head") {
    return sliceByBytes(text, 0, maxBytes, marker, "head");
  }
  return sliceByBytes(text, 0, maxBytes, marker, "tail");
}

function sliceByBytes(
  text: string,
  _unused: number,
  maxBytes: number,
  marker: string,
  mode: TruncateMode,
): string {
  const markerBytes = byteLength(marker);
  const budget = Math.max(1, maxBytes - markerBytes);
  if (mode === "head") {
    let end = 0;
    let used = 0;
    for (; end < text.length; end += 1) {
      const code = text.codePointAt(end);
      if (code === undefined) break;
      const charBytes = code > 0xffff ? 4 : code > 0x7ff ? 3 : code > 0x7f ? 2 : 1;
      if (used + charBytes > budget) break;
      used += charBytes;
      if (charBytes > 1) end += charBytes - 1;
    }
    return `${text.slice(0, end)}${marker}`;
  }
  let start = text.length;
  let used = 0;
  for (let index = text.length - 1; index >= 0; index -= 1) {
    const code = text.codePointAt(index);
    if (code === undefined) break;
    const charBytes = code > 0xffff ? 4 : code > 0x7ff ? 3 : code > 0x7f ? 2 : 1;
    if (used + charBytes > budget) break;
    used += charBytes;
    if (charBytes > 1) index -= charBytes - 1;
    start = index;
  }
  return `${marker}${text.slice(start)}`;
}

function clampLimit(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (value < min) return min;
  return Math.floor(value);
}

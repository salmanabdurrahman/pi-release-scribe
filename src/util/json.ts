/**
 * Marker-delimited JSON extraction for release-scribe.
 *
 * Release drafts carry structured metadata in HTML comment markers so the
 * surrounding markdown stays human-readable. The PRD mandates the
 * `<!-- pi-release-scribe-json -->` … `<!-- /pi-release-scribe-json -->`
 * pair (fase 6.4). This module is the single source of truth for parsing
 * that block, recovering gracefully when markers are missing or the JSON
 * is malformed, and surfacing the original parse error so callers can warn
 * the user without crashing the entire draft command.
 */

/** Default opening marker. */
export const DEFAULT_OPEN_MARKER = "<!-- pi-release-scribe-json -->";

/** Default closing marker. */
export const DEFAULT_CLOSE_MARKER = "<!-- /pi-release-scribe-json -->";

/** Options accepted by {@link extractMarkerJson}. */
export interface ExtractMarkerJsonOptions {
  /** Override the opening marker. */
  open?: string;
  /** Override the closing marker. */
  close?: string;
}

/** Result of a marker extraction. */
export interface MarkerJsonResult<T> {
  /** Parsed value, or `undefined` when markers are present but JSON is invalid. */
  value?: T;
  /** Raw JSON text between the markers (post-trim). */
  raw: string;
  /** Index in the source where the JSON block starts. */
  startIndex: number;
  /** Index in the source just after the closing marker. */
  endIndex: number;
  /** Reason describing why the value is missing, when applicable. */
  parseError?: string;
}

/**
 * Extract the JSON block between the configured markers.
 *
 * Returns `undefined` when neither marker pair is present, so callers can
 * treat the surrounding text as pure markdown. When markers are present
 * but the JSON is malformed, the result includes the parse error message
 * and the raw text, allowing callers to render a warning without losing
 * the source draft.
 */
export function extractMarkerJson<T = unknown>(
  text: string,
  options: ExtractMarkerJsonOptions = {},
): MarkerJsonResult<T> | undefined {
  const source = typeof text === "string" ? text : "";
  const open = options.open ?? DEFAULT_OPEN_MARKER;
  const close = options.close ?? DEFAULT_CLOSE_MARKER;

  const openIndex = source.indexOf(open);
  if (openIndex === -1) return undefined;

  const jsonStart = openIndex + open.length;
  const closeIndex = source.indexOf(close, jsonStart);
  if (closeIndex === -1) {
    return {
      raw: "",
      startIndex: openIndex,
      endIndex: openIndex,
      parseError: `opening marker found at ${openIndex} but closing marker is missing`,
    };
  }

  const raw = source.slice(jsonStart, closeIndex).trim();
  const endIndex = closeIndex + close.length;

  if (raw.length === 0) {
    return {
      raw,
      startIndex: openIndex,
      endIndex,
      parseError: "marker block is empty",
    };
  }

  try {
    const value = JSON.parse(raw) as T;
    return { value, raw, startIndex: openIndex, endIndex };
  } catch (error) {
    return {
      raw,
      startIndex: openIndex,
      endIndex,
      parseError: (error as Error).message,
    };
  }
}

/**
 * Replace the JSON block in `text` with `replacement`. Useful when callers
 * want to strip the metadata from a user-facing markdown view.
 *
 * The replacement is inserted at the opening marker position, so the
 * returned string keeps the surrounding markdown intact. When no marker
 * pair is found, the input is returned unchanged.
 */
export function stripMarkerJson(text: string, options: ExtractMarkerJsonOptions = {}): string {
  const result = extractMarkerJson(text, options);
  if (!result) return text;
  const { startIndex, endIndex } = result;
  return `${text.slice(0, startIndex)}${text.slice(endIndex)}`;
}

/**
 * Build a markdown-safe JSON block that round-trips through
 * {@link extractMarkerJson}. The payload is pretty-printed with two-space
 * indentation for readability.
 */
export function buildMarkerJson(payload: unknown, options: ExtractMarkerJsonOptions = {}): string {
  const open = options.open ?? DEFAULT_OPEN_MARKER;
  const close = options.close ?? DEFAULT_CLOSE_MARKER;
  return `${open}\n${JSON.stringify(payload, null, 2)}\n${close}`;
}

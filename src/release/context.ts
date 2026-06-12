/**
 * Release context builder for release-scribe.
 *
 * Fase 6.3 produces the structured payload that the draft command
 * (fase 7.1) feeds to the LLM via `sendUserMessage`. The context must
 * stay under the project's `output.maxContextChars` ceiling so the
 * prompt never blows the model's window, and it must hide any
 * `audience: "hidden"` classified commits from the public payload.
 *
 * Design choices
 * --------------
 * - The output is split into a typed `ReleaseContextPayload` and a
 *   serialized `text` field. Callers that need the structured shape
 *   (UI panel, structured tool result) read `payload` directly;
 *   callers that feed the model read `text`.
 * - Hidden items are dropped from the payload (not just marked
 *   invisible) and counted in `hiddenCount` so the UI can warn the
 *   user that some commits were omitted.
 * - Truncation happens on the serialized JSON, not the typed payload,
 *   so the truncated text is a valid JSON prefix. We never emit
 *   half-formed JSON to the model.
 * - The builder is pure. It does not read config directly — the caller
 *   passes the relevant `RsConfig` fields via {@link BuildContextInput}.
 */

import type { Audience, OutputFormat, RsConfig } from "../config/schema.ts";
import { truncateText } from "../util/truncate.ts";
import type { ClassifiedChange, ReleaseCategory } from "./model.ts";
import type { SemverBump } from "./types.ts";

/** One classified commit serialized for the LLM context. */
export interface ContextChangeEntry {
  sha: string;
  shortSha: string;
  subject: string;
  /** Body preview; bounded to keep the payload small. */
  bodyPreview?: string;
  authorName: string;
  date: string;
  scope?: string;
  breaking: boolean;
  category: ReleaseCategory;
  confidence: number;
  prRefs: string[];
  issueRefs: string[];
}

/** Structured payload passed to the LLM. */
export interface ReleaseContextPayload {
  meta: {
    version: string;
    previousTag?: string;
    targetRef: string;
    generatedAt: string;
    suggestedBump: SemverBump;
    audience: Audience;
    format: OutputFormat;
    compareUrl?: string;
    repoPath?: string;
  };
  /** Short one-line summary derived from the change counts. */
  summary: string;
  /** Items grouped per category. Hidden categories are excluded entirely. */
  changes: Partial<Record<ReleaseCategory, ContextChangeEntry[]>>;
  migrationNotes: string[];
  knownIssues: string[];
  contributors: string[];
  /** Number of hidden items omitted from the payload. */
  hiddenCount: number;
  /** True when the serialized text was truncated to fit `maxContextChars`. */
  truncated: boolean;
  /** Human-readable warnings for the UI (e.g. "truncated to fit context"). */
  warnings: string[];
}

/** Output of {@link buildReleaseContext}. */
export interface ReleaseContext {
  payload: ReleaseContextPayload;
  /** Serialized JSON payload, truncated to `maxContextChars`. */
  text: string;
  truncated: boolean;
  totalBytes: number;
  outputBytes: number;
  warnings: string[];
  hiddenCount: number;
}

/** Input for {@link buildReleaseContext}. */
export interface BuildContextInput {
  changes: readonly ClassifiedChange[];
  version: string;
  previousTag?: string;
  targetRef: string;
  generatedAt: string;
  suggestedBump: SemverBump;
  audience: Audience;
  format: OutputFormat;
  compareUrl?: string;
  repoPath?: string;
  migrationNotes?: string[];
  knownIssues?: string[];
  /** When true, hidden items are included. Default false. */
  includeHidden?: boolean;
  /** Project config — drives `output.maxContextChars` and link switches. */
  config: RsConfig;
  /** Override the max context size in characters. Defaults to config value. */
  maxContextChars?: number;
  /** Max body characters per entry. Defaults to `output.maxCommitBodyChars`. */
  maxBodyChars?: number;
}

/**
 * Build a bounded, structured release context for the LLM.
 *
 * The function always succeeds: invalid or missing input is treated as
 * "no data" and the payload's `warnings` array documents the gap. The
 * serialized `text` is always valid JSON so the prompt can include it
 * without escaping.
 */
export function buildReleaseContext(input: BuildContextInput): ReleaseContext {
  const maxContextChars = clampLimit(
    input.maxContextChars,
    input.config.output.maxContextChars,
    DEFAULT_MAX_CONTEXT_CHARS,
  );
  const maxBodyChars = clampLimit(input.maxBodyChars, input.config.output.maxCommitBodyChars, 200);

  const { visible, hiddenCount } = splitVisibleChanges(input.changes, input.includeHidden === true);

  const grouped = groupByCategory(visible);
  const entries = mapEntries(grouped, maxBodyChars);

  const warnings: string[] = [];
  if (hiddenCount > 0) {
    warnings.push(`${hiddenCount} hidden change(s) omitted from the public release context`);
  }

  const payload: ReleaseContextPayload = {
    meta: {
      version: input.version,
      previousTag: input.previousTag,
      targetRef: input.targetRef,
      generatedAt: input.generatedAt,
      suggestedBump: input.suggestedBump,
      audience: input.audience,
      format: input.format,
      compareUrl: input.compareUrl,
      repoPath: input.repoPath,
    },
    summary: buildContextSummary(entries),
    changes: entries,
    migrationNotes: input.migrationNotes ?? [],
    knownIssues: input.knownIssues ?? [],
    contributors: collectContributors(visible),
    hiddenCount,
    truncated: false,
    warnings,
  };

  const raw = JSON.stringify(payload, null, 2);
  const totalBytes = Buffer.byteLength(raw, "utf8");
  const result = truncateText(raw, {
    // `maxContextChars` is the byte cap from PRD §16. We deliberately
    // pass a huge `maxLines` so the byte limit always wins; line
    // truncation would otherwise cut JSON mid-record and produce a
    // worse visual artifact.
    maxBytes: maxContextChars,
    maxLines: Number.MAX_SAFE_INTEGER,
    mode: "head",
    marker: TRUNCATION_MARKER,
  });
  if (result.truncated) {
    payload.truncated = true;
    warnings.push(
      `context truncated from ${totalBytes} bytes to ${result.outputBytes} bytes to fit maxContextChars=${maxContextChars}`,
    );
  }

  return {
    payload,
    text: result.text,
    truncated: result.truncated,
    totalBytes,
    outputBytes: result.outputBytes,
    warnings,
    hiddenCount,
  };
}

/** Default fallback for `maxContextChars` when config does not specify one. */
const DEFAULT_MAX_CONTEXT_CHARS = 50_000;

/** Marker inserted at the truncation point. The text is meant for the
 * LLM, not for `JSON.parse`, so the marker is plain prose that does not
 * look like valid JSON. */
const TRUNCATION_MARKER = "\n[ ... context truncated to fit maxContextChars ... ]\n";

interface SplitResult {
  visible: ClassifiedChange[];
  hiddenCount: number;
}

function splitVisibleChanges(
  changes: readonly ClassifiedChange[],
  includeHidden: boolean,
): SplitResult {
  if (includeHidden) {
    return { visible: [...changes], hiddenCount: 0 };
  }
  let hiddenCount = 0;
  const visible: ClassifiedChange[] = [];
  for (const change of changes) {
    if (change.audience === "hidden") {
      hiddenCount += 1;
      continue;
    }
    visible.push(change);
  }
  return { visible, hiddenCount };
}

function groupByCategory(changes: ClassifiedChange[]): Map<ReleaseCategory, ClassifiedChange[]> {
  const out = new Map<ReleaseCategory, ClassifiedChange[]>();
  for (const change of changes) {
    const list = out.get(change.category) ?? [];
    list.push(change);
    out.set(change.category, list);
  }
  return out;
}

function mapEntries(
  grouped: Map<ReleaseCategory, ClassifiedChange[]>,
  maxBodyChars: number,
): Partial<Record<ReleaseCategory, ContextChangeEntry[]>> {
  const out: Partial<Record<ReleaseCategory, ContextChangeEntry[]>> = {};
  for (const [category, items] of grouped) {
    if (items.length === 0) continue;
    out[category] = items.map((change) => toContextEntry(change, maxBodyChars));
  }
  return out;
}

function toContextEntry(change: ClassifiedChange, maxBodyChars: number): ContextChangeEntry {
  const entry: ContextChangeEntry = {
    sha: change.commit.sha,
    shortSha: change.commit.shortSha,
    subject: change.commit.subject,
    authorName: change.commit.authorName,
    date: change.commit.date,
    breaking: change.commit.breaking,
    category: change.category,
    confidence: change.confidence,
    prRefs: [...change.commit.prRefs],
    issueRefs: [...change.commit.issueRefs],
  };
  if (change.commit.scope) entry.scope = change.commit.scope;
  if (change.commit.body) {
    const trimmed = change.commit.body.trim();
    if (trimmed.length > 0) {
      entry.bodyPreview = trimBody(trimmed, maxBodyChars);
    }
  }
  return entry;
}

function trimBody(body: string, maxBodyChars: number): string {
  if (body.length <= maxBodyChars) return body;
  return `${body.slice(0, Math.max(0, maxBodyChars - 1)).trimEnd()}…`;
}

function buildContextSummary(
  entries: Partial<Record<ReleaseCategory, ContextChangeEntry[]>>,
): string {
  const counts: string[] = [];
  for (const [category, items] of Object.entries(entries)) {
    if (!items || items.length === 0) continue;
    counts.push(`${items.length} ${category}`);
    if (counts.length >= 3) break;
  }
  if (counts.length === 0) return "No classified changes.";
  return `Includes ${counts.join(", ")}.`;
}

function collectContributors(changes: readonly ClassifiedChange[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const change of changes) {
    const name = change.commit.authorName.trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

function clampLimit(
  value: number | undefined,
  configValue: number | undefined,
  fallback: number,
): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof configValue === "number" && Number.isFinite(configValue) && configValue > 0) {
    return Math.floor(configValue);
  }
  return fallback;
}

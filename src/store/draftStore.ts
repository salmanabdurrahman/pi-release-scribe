/**
 * In-memory + file-backed draft storage for release-scribe.
 *
 * Stores draft metadata in extension session state so the panel can
 * show the latest draft without re-queuing the prompt. Local draft
 * files (`.pi/release-scribe/latest-draft.md` and
 * `.pi/release-scribe/latest-draft.json`) are written only when the
 * user or config allows.
 *
 * The store is intentionally simple: a single module-level variable
 * holds the latest draft state. The `message_end` hook updates it, the
 * panel reads it, and the changelog / publish commands read it when
 * they need the most recent release notes.
 *
 * No secrets, tokens, or raw diffs are stored. The structured JSON payload
 * is bounded to the same size limits as the release context builder.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Module-level session state
// ---------------------------------------------------------------------------

/** Stored assistant response shape. */
export interface StoredDraft {
  /** Version tag used for the draft. */
  version: string;
  /** Previous tag used for the range, when available. */
  previousTag?: string;
  /** Target ref (HEAD or explicit --to). */
  targetRef: string;
  /** Full markdown text emitted by the assistant. */
  markdown: string;
  /** Parsed structured JSON from the marker block, when valid. */
  structured?: Record<string, unknown>;
  /** ISO timestamp when the draft was stored. */
  storedAt: string;
  /** ISO timestamp when the draft was generated. */
  generatedAt?: string;
  /** Audience used for the draft. */
  audience: string;
  /** Format used for the draft. */
  format: string;
  /** True when the JSON marker could not be parsed. */
  parseWarning?: boolean;
}

/** Latest assistant response captured by the `message_end` hook. */
let latestStoredDraft: StoredDraft | undefined;

/** Version logged for dedup — only store if version differs. */
let lastStoredVersion: string | undefined;

/** Track queued prompt metadata for busy-agent handling. */
export interface QueuedDraftRequest {
  /** Repo root used to persist local draft files. */
  repoRoot?: string;
  /** Version tag used for the draft. */
  version: string;
  /** Previous tag used for the range, when available. */
  previousTag?: string;
  /** Target ref (HEAD or explicit --to). */
  targetRef: string;
  /** Audience used for the draft. */
  audience: string;
  /** Format used for the draft. */
  format: string;
  /** ISO timestamp when the request was queued. */
  queuedAt: string;
  /** True when the message was delivered to the assistant. */
  delivered: boolean;
}

/** Track the latest queued request. */
let latestQueuedDraftRequest: QueuedDraftRequest | undefined;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Return the latest stored draft, or undefined when no draft exists. */
export function getLatestDraft(): StoredDraft | undefined {
  return latestStoredDraft;
}

/** Overwrite the latest stored draft. Used by the message_end hook. */
export function setLatestDraft(draft: StoredDraft): void {
  latestStoredDraft = draft;
  lastStoredVersion = draft.version;
}

/** Clear the stored draft. Used on extension reload or explicit clear. */
export function clearLatestDraft(): void {
  latestStoredDraft = undefined;
  lastStoredVersion = undefined;
}

/** Return true when the given version is the same as the last stored one. */
export function isVersionStored(version: string): boolean {
  return lastStoredVersion === version;
}

/** Return the latest queued draft request metadata. */
export function getLatestQueuedRequest(): QueuedDraftRequest | undefined {
  return latestQueuedDraftRequest;
}

/** Set the latest queued draft request. */
export function setLatestQueuedRequest(request: QueuedDraftRequest): void {
  latestQueuedDraftRequest = request;
}

/** Mark the latest queued request as delivered. */
export function markQueuedRequestDelivered(): void {
  if (latestQueuedDraftRequest) {
    latestQueuedDraftRequest.delivered = true;
  }
}

/** Clear the latest queued request. */
export function clearLatestQueuedRequest(): void {
  latestQueuedDraftRequest = undefined;
}

// ---------------------------------------------------------------------------
// Local file helpers
// ---------------------------------------------------------------------------

/** Path to the repo-local draft directory. */
export function getDraftDir(repoRoot: string): string {
  return join(repoRoot, ".pi", "release-scribe");
}

/** Path to the latest markdown draft file. */
export function getDraftMarkdownPath(repoRoot: string): string {
  return join(repoRoot, ".pi", "release-scribe", "latest-draft.md");
}

/** Path to the latest structured JSON draft file. */
export function getDraftJsonPath(repoRoot: string): string {
  return join(repoRoot, ".pi", "release-scribe", "latest-draft.json");
}

/** Options for {@link writeLocalDraftFiles}. */
export interface WriteDraftFilesOptions {
  /** Repo root path. */
  repoRoot: string;
  /** Markdown content to write. */
  markdown: string;
  /** Structured JSON payload to write. */
  structured?: Record<string, unknown>;
  /** Override the default max JSON file size (default 100 KB). */
  maxJsonBytes?: number;
}

/**
 * Write local draft files to `.pi/release-scribe/`.
 *
 * Creates the directory when it does not exist. Never writes secrets,
 * tokens, or raw diffs. The markdown file is written as-is; the JSON
 * file is bounded to `maxJsonBytes` (default 100 KB) so a malformed
 * assistant response cannot write an unbounded file.
 */
export async function writeLocalDraftFiles(options: WriteDraftFilesOptions): Promise<void> {
  const dir = getDraftDir(options.repoRoot);
  await mkdir(dir, { recursive: true });

  // Write markdown unconditionally.
  await writeFile(getDraftMarkdownPath(options.repoRoot), options.markdown, "utf8");

  // Write JSON when present, bounded.
  if (options.structured) {
    const raw = JSON.stringify(options.structured, null, 2);
    const maxBytes = options.maxJsonBytes ?? 100_000;
    const trimmed = raw.length > maxBytes ? `${raw.slice(0, maxBytes)}\n[truncated]` : raw;
    await writeFile(getDraftJsonPath(options.repoRoot), trimmed, "utf8");
  }
}

/**
 * Read the local draft markdown file. Returns undefined when missing.
 */
export async function readLocalDraftMarkdown(repoRoot: string): Promise<string | undefined> {
  try {
    return await readFile(getDraftMarkdownPath(repoRoot), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Read the local draft JSON file. Returns undefined when missing.
 */
export async function readLocalDraftJson(
  repoRoot: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await readFile(getDraftJsonPath(repoRoot), "utf8");
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

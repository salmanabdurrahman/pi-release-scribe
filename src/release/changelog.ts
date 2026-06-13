/**
 * Changelog parser and updater for release-scribe.
 *
 * Core changelog manipulation utilities:
 *
 *   1. Detect an existing `CHANGELOG.md` (or configured path).
 *   2. Detect "Keep a Changelog" style headings.
 *   3. Insert a new version section at the top, below the main heading.
 *   4. Avoid duplicate version headings (idempotent insertion).
 *   5. Support a configured changelog path.
 *
 * Dry-run patch preview is exposed via {@link buildChangelogDiff} for
 * callers that need to render a preview without writing; this module
 * stays pure and side-effect free for testability.
 *
 * Changelog format detection
 * ---------------------------
 * The module recognises two styles:
 *
 *   - **Keep a Changelog**: starts with a `# Changelog` heading, may
 *     have `## [Unreleased]` or `## [0.1.0] - 2025-01-01` format.
 *   - **Simple**: a single `# Changelog` (or `# Release Notes`) heading
 *     followed by version headings of the form `## vX.Y.Z`.
 *
 * Insertion strategy
 * -------------------
 * The new version section is always inserted right after the first H1
 * heading and its trailing blank line. For Keep a Changelog, the
 * `[Unreleased]` section (if present) stays at the top, and the new
 * version is inserted right after the Unreleased block. This matches
 * the Keep a Changelog convention of maintaining Unreleased at the top.
 *
 * The module is pure and never writes to disk. Callers (command, tool)
 * are responsible for reading and writing the file through the safe
 * mutation queue.
 */

import type { RsConfig } from "../config/schema.ts";

// ---------------------------------------------------------------------------
// Detection helpers
// ---------------------------------------------------------------------------

/** Result of detecting an existing changelog. */
export interface ChangelogInfo {
  /** Full path to the changelog (resolved from the repo root). */
  path: string;
  /** True when the file exists on disk. */
  exists: boolean;
  /** True when the file uses Keep a Changelog formatting conventions. */
  keepAChangelog: boolean;
  /** The detected main heading text (e.g. "Changelog" or "Release Notes"). */
  mainHeading: string;
}

/** Content analysis result returned by the parser. */
export interface ChangelogContent {
  /** Raw file content. */
  content: string;
  /** Lines of the file split by newline. */
  lines: string[];
  /** Index of the first H1 heading line. */
  headingIndex: number;
  /** Index where a new version section should be inserted. */
  insertIndex: number;
}

/**
 * Parse a changelog file's content and return structural metadata.
 *
 * Never throws. When the content does not match any expected pattern,
 * the fallback is to insert at a reasonable default (after line 1).
 */
export function parseChangelogContent(content: string): ChangelogContent {
  const lines = content.split("\n");
  const trimmedLines = content.split("\n");
  let headingIndex = -1;
  let insertIndex = lines.length;
  let foundUnreleased = false;

  for (let i = 0; i < trimmedLines.length; i++) {
    const line = trimmedLines[i] ?? "";

    // Detect the main H1 heading.
    if (line.startsWith("# ") && !line.startsWith("## ")) {
      headingIndex = i;
      continue;
    }

    // If we've found the H1 and are past it, look for the Unreleased
    // section in Keep a Changelog format.
    if (headingIndex >= 0 && i > headingIndex) {
      const trimmed = line.trim();

      // Detect `## [Unreleased]` heading.
      if (trimmed.startsWith("## [Unreleased]")) {
        foundUnreleased = true;
        insertIndex = i + 1; // Start looking after this line
        continue;
      }

      // If we found Unreleased and now find another version heading,
      // mark the insert point just before it (after Unreleased section).
      if (foundUnreleased && /^##\s+/.test(trimmed)) {
        insertIndex = i;
        break;
      }

      // If no Unreleased, find the first version heading after H1.
      if (!foundUnreleased && /^##\s+/.test(trimmed)) {
        insertIndex = i;
        break;
      }
    }

    // If we never found H1, keep looking.
  }

  // If we found an H1 but no version heading or Unreleased, insert
  // right after the H1 + its trailing blank line(s).
  if (headingIndex >= 0 && insertIndex === lines.length) {
    // Skip blank lines after H1.
    let idx = headingIndex + 1;
    while (idx < lines.length && lines[idx]?.trim() === "") {
      idx++;
    }
    insertIndex = idx;
  }

  return {
    content,
    lines,
    headingIndex,
    insertIndex,
  };
}

/**
 * Check whether a changelog already has a section for the given version.
 *
 * The check is case-sensitive on the version string (e.g. `v1.3.0` or
 * `[1.3.0]`). Returns true when a matching `##` heading is found.
 */
export function hasVersionSection(content: string, version: string): boolean {
  const lines = content.split("\n");
  // Common heading patterns: `## v1.3.0`, `## [1.3.0]`, `## 1.3.0`
  const patterns = [
    `## ${version}`,
    `## [${version.replace(/^v/i, "")}]`,
    `## ${version.replace(/^v/i, "")}`,
  ];

  for (const line of lines) {
    const trimmed = line.trim();
    for (const pattern of patterns) {
      if (trimmed.startsWith(pattern)) {
        // Make sure it's a heading, not a substring in prose.
        // A heading is `## ` followed by content.
        if (trimmed.startsWith("## ")) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Detect whether the content uses Keep a Changelog formatting.
 *
 * Heuristic: starts with `# Changelog` and contains
 * `## [Unreleased]` or a version heading with the `[#.#.#]` pattern.
 */
export function detectKeepAChangelogStyle(content: string): boolean {
  const lines = content.split("\n");
  let hasChangelogHeading = false;
  let hasKeepAChangelogPattern = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed === "# Changelog") {
      hasChangelogHeading = true;
      continue;
    }

    if (trimmed.startsWith("## [Unreleased]")) {
      hasKeepAChangelogPattern = true;
      continue;
    }

    // Detect `## [X.Y.Z]` pattern
    if (/^##\s+\[\d+\.\d+\.\d+\]/.test(trimmed)) {
      hasKeepAChangelogPattern = true;
    }
  }

  return hasChangelogHeading && hasKeepAChangelogPattern;
}

/**
 * Detect whether the file at the given path looks like a changelog.
 *
 * Content-based detection (not file existence). Works on the raw content
 * string so it can be tested without a real filesystem.
 */
export function detectChangelogStyle(content: string | undefined): ChangelogInfo["keepAChangelog"] {
  if (!content || content.trim().length === 0) return false;
  return detectKeepAChangelogStyle(content);
}

/** Detect the main heading text from a changelog file. */
export function detectMainHeading(content: string): string {
  const lines = content.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("# ") && !trimmed.startsWith("## ")) {
      return trimmed.slice(2).trim();
    }
  }
  return "Changelog";
}

// ---------------------------------------------------------------------------
// Content builder
// ---------------------------------------------------------------------------

/** Options for {@link buildChangelogEntry}. */
export interface BuildEntryOptions {
  /** Configuration (used for changelogPath, versionPrefix). */
  config: RsConfig;
  /** The version string (e.g. `1.3.0` or `v1.3.0`). */
  version: string;
  /** The release markdown content to insert under the version heading. */
  markdown: string;
  /** Override the date string. Defaults to the current date in ISO format. */
  date?: string;
  /** When true, use Keep a Changelog format `[version] - date`. Default false. */
  keepAChangelog?: boolean;
}

/** Formatted changelog entry string. */
export interface ChangelogEntry {
  /** The version heading line. */
  heading: string;
  /** The full entry block (heading + markdown content). */
  block: string;
}

/**
 * Build a formatted changelog entry for the given version.
 *
 * The entry is a complete block including the `## version` heading,
 * a blank line, and the release markdown content. Insertion is the
 * caller's responsibility (via {@link insertVersionSection}).
 */
export function buildChangelogEntry(options: BuildEntryOptions): ChangelogEntry {
  const date = options.date ?? formatDate(new Date());
  const prefix = options.config.versionPrefix;

  let heading: string;
  if (options.keepAChangelog) {
    // Keep a Changelog format: `## [version] - YYYY-MM-DD`
    const cleanVersion = options.version.replace(/^v/i, "");
    heading = `## [${cleanVersion}] - ${date}`;
  } else if (options.version.startsWith(prefix)) {
    // Already prefixed
    heading = `## ${options.version}`;
  } else {
    heading = `## ${prefix}${options.version}`;
  }

  const block = `${heading}\n\n${options.markdown.trim()}\n`;
  return { heading, block };
}

/**
 * Insert a new version section into changelog content.
 *
 * The insertion is idempotent: if the version already exists (detected by
 * `hasVersionSection`), the original content is returned unchanged.
 *
 * For Keep a Changelog style, the new section is inserted after the
 * `[Unreleased]` block (if present). For simple style, it is inserted
 * right after the main H1 heading.
 */
export function insertVersionSection(
  content: string,
  version: string,
  sectionBlock: string,
): {
  updated: string;
  inserted: boolean;
  reason: string;
} {
  if (!content || content.trim().length === 0) {
    // Empty or missing file — create a new changelog.
    const header = "# Changelog\n\n";
    return {
      updated: `${header}${sectionBlock.trim()}\n`,
      inserted: true,
      reason: "created new changelog file",
    };
  }

  // Idempotency check: skip when version already exists.
  if (hasVersionSection(content, version)) {
    return {
      updated: content,
      inserted: false,
      reason: `version ${version} already exists in changelog`,
    };
  }

  // Parse content structure.
  const parsed = parseChangelogContent(content);
  const insertAt = parsed.insertIndex;
  const before = content.slice(0, findOffset(content, insertAt));
  const after = content.slice(findOffset(content, insertAt));

  const updated = `${before.trimEnd()}\n\n${sectionBlock.trim()}\n${after.trimStart()}\n`;

  return {
    updated,
    inserted: true,
    reason: `inserted version ${version} at line ${insertAt + 1}`,
  };
}

/**
 * Find the character offset for a given line index in a multi-line string.
 */
function findOffset(content: string, lineIndex: number): number {
  const lines = content.split("\n");
  let offset = 0;
  for (let i = 0; i < lineIndex && i < lines.length; i++) {
    // +1 for the newline character
    offset += (lines[i]?.length ?? 0) + 1;
  }
  // Cap at content length to avoid slicing beyond the string
  return Math.min(offset, content.length);
}

// ---------------------------------------------------------------------------
// Date formatting
// ---------------------------------------------------------------------------

/**
 * Format a date as `YYYY-MM-DD` for Keep a Changelog entries.
 */
export function formatDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// ---------------------------------------------------------------------------
// Diff preview helpers
// ---------------------------------------------------------------------------

/** Options for {@link buildChangelogDiff}. */
export interface DiffOptions {
  /** Current file content (empty string for new file). */
  currentContent: string;
  /** Proposed new file content. */
  newContent: string;
  /** Max preview lines (default 100). */
  maxLines?: number;
  /** Version being added. */
  version: string;
  /** Path to the changelog file. */
  changelogPath: string;
}

/** A bounded, human-readable diff preview for the changelog. */
export interface ChangelogDiff {
  /** Short summary line. */
  summary: string;
  /** Preview lines (bounded). */
  lines: string[];
  /** Total number of lines in the current file. */
  currentLines: number;
  /** Total number of lines in the new file. */
  newLines: number;
  /** True when the preview was truncated. */
  truncated: boolean;
}

/**
 * Build a human-readable diff preview for a changelog update.
 *
 * The preview shows added/changed lines around the version insert point.
 * It is NOT a unified diff — it is a structured human-readable report
 * suitable for `--dry-run` output.
 */
export function buildChangelogDiff(options: DiffOptions): ChangelogDiff {
  const maxLines = options.maxLines ?? 100;
  const currentLines = options.currentContent ? options.currentContent.split("\n").length : 0;
  const newLinesCount = options.newContent.split("\n").length;

  const lines: string[] = [];
  const isNew = !options.currentContent || options.currentContent.trim().length === 0;

  if (isNew) {
    lines.push("--- new file ---");
    lines.push(`Path: ${options.changelogPath}`);
    lines.push(`Version: ${options.version}`);
    lines.push("");
    lines.push("Content preview:");
    lines.push("");
    const previewLines = options.newContent.split("\n").slice(0, maxLines);
    for (const line of previewLines) {
      lines.push(`  ${line}`);
    }
    if (previewLines.length < newLinesCount) {
      lines.push(`  ... (${newLinesCount - maxLines} more lines)`);
    }
  } else {
    lines.push("--- changelog update preview ---");
    lines.push(`Path: ${options.changelogPath}`);
    lines.push(`Version: ${options.version}`);
    lines.push(`Current: ${currentLines} lines`);
    lines.push(`Updated: ${newLinesCount} lines`);
    lines.push("");

    // Find the diff region: around the insert point.
    const currentContent = options.currentContent;
    const insertIndex = parseChangelogContent(currentContent).insertIndex;

    // Show context around the insert.
    const contextLines = 5;
    const oldLines = currentContent.split("\n");
    const newLinesArr = options.newContent.split("\n");

    // Map insert index from old to new.
    // The new content has the section block inserted at the same position.
    const sectionBlockLines = options.newContent
      .split("\n")
      .slice(insertIndex)
      .filter((l, i) => {
        // Find where the new section block ends: line that matches next old line
        const oldLine = oldLines[insertIndex + i];
        if (oldLine !== undefined && l === oldLine) return false;
        return true;
      });
    const addedLines = sectionBlockLines.length;

    lines.push("Changes:");
    lines.push("");

    // Context before
    const beforeStart = Math.max(0, insertIndex - contextLines);
    for (let i = beforeStart; i < insertIndex; i++) {
      lines.push(`  ${oldLines[i]}`);
    }

    // Added lines
    for (let i = insertIndex; i < insertIndex + addedLines && i < newLinesArr.length; i++) {
      lines.push(`+ ${newLinesArr[i]}`);
    }

    // Context after
    const afterEnd = Math.min(oldLines.length, insertIndex + contextLines);
    for (let i = insertIndex; i < afterEnd; i++) {
      const newIdx = insertIndex + addedLines + (i - insertIndex);
      if (newIdx < newLinesArr.length) {
        lines.push(`  ${newLinesArr[newIdx]}`);
      }
    }
  }

  const truncated = lines.length > maxLines;
  const previewLines = truncated ? lines.slice(0, maxLines) : lines;
  if (truncated) {
    previewLines.push(`[diff preview truncated to ${maxLines} lines]`);
  }

  return {
    summary: isNew
      ? `Create ${options.changelogPath} with version ${options.version}`
      : `Update ${options.changelogPath} with version ${options.version} (${newLinesCount - currentLines} lines added)`,
    lines: previewLines,
    currentLines,
    newLines: newLinesCount,
    truncated,
  };
}

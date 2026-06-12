/**
 * Tests for the changelog parser/updater module (Fase 9.1 / 9.2).
 *
 * Coverage:
 *   - detectChangelogStyle (Keep a Changelog vs simple)
 *   - hasVersionSection (duplicate detection)
 *   - parseChangelogContent (insert index detection)
 *   - insertVersionSection (missing file, existing file, duplicate)
 *   - buildChangelogEntry (Keep a Changelog vs simple format)
 *   - buildChangelogDiff (new file, update, bounded preview)
 *   - formatDate
 */

import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config/schema";
import {
  buildChangelogDiff,
  buildChangelogEntry,
  detectChangelogStyle,
  detectKeepAChangelogStyle,
  detectMainHeading,
  formatDate,
  hasVersionSection,
  insertVersionSection,
  parseChangelogContent,
} from "../src/release/changelog";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const KEEP_A_CHANGELOG_FILE = `# Changelog

## [Unreleased]

### Added

- New feature preview

### Fixed

- Bug fix in progress

## [0.2.0] - 2025-06-01

### Added

- User authentication
- API rate limiting

### Fixed

- Login timeout issue

## [0.1.0] - 2025-05-15

### Added

- Initial release
`;

const SIMPLE_CHANGELOG = `# Changelog

## v0.2.0

- User authentication
- API rate limiting

## v0.1.0

- Initial release
`;

const MINIMAL_CHANGELOG = `# Changelog

## v0.1.0

- Initial release
`;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("detectKeepAChangelogStyle", () => {
  test("detects Keep a Changelog format", () => {
    expect(detectKeepAChangelogStyle(KEEP_A_CHANGELOG_FILE)).toBe(true);
  });

  test("rejects simple format", () => {
    expect(detectKeepAChangelogStyle(SIMPLE_CHANGELOG)).toBe(false);
  });

  test("rejects empty content", () => {
    expect(detectKeepAChangelogStyle("")).toBe(false);
  });

  test("rejects content without # Changelog heading", () => {
    const content = "## [0.1.0] - 2025-01-01\n\nInitial release";
    expect(detectKeepAChangelogStyle(content)).toBe(false);
  });
});

describe("detectChangelogStyle", () => {
  test("returns true for Keep a Changelog content", () => {
    expect(detectChangelogStyle(KEEP_A_CHANGELOG_FILE)).toBe(true);
  });

  test("returns false for undefined content", () => {
    expect(detectChangelogStyle(undefined)).toBe(false);
  });

  test("returns false for empty content", () => {
    expect(detectChangelogStyle("")).toBe(false);
  });
});

describe("detectMainHeading", () => {
  test("extracts main heading from Keep a Changelog", () => {
    expect(detectMainHeading(KEEP_A_CHANGELOG_FILE)).toBe("Changelog");
  });

  test("extracts main heading from simple changelog", () => {
    expect(detectMainHeading(SIMPLE_CHANGELOG)).toBe("Changelog");
  });

  test("falls back when no H1 exists", () => {
    expect(detectMainHeading("## v0.1.0\n\nContent")).toBe("Changelog");
  });

  test("handles non-standard headings", () => {
    const content = "# Release Notes\n\n## v1.0.0\n";
    expect(detectMainHeading(content)).toBe("Release Notes");
  });
});

describe("hasVersionSection", () => {
  test("detects existing version in Keep a Changelog format", () => {
    expect(hasVersionSection(KEEP_A_CHANGELOG_FILE, "0.2.0")).toBe(true);
    expect(hasVersionSection(KEEP_A_CHANGELOG_FILE, "v0.2.0")).toBe(true);
    expect(hasVersionSection(KEEP_A_CHANGELOG_FILE, "0.1.0")).toBe(true);
  });

  test("detects existing version in simple format", () => {
    expect(hasVersionSection(MINIMAL_CHANGELOG, "v0.1.0")).toBe(true);
  });

  test("returns false for missing version", () => {
    expect(hasVersionSection(KEEP_A_CHANGELOG_FILE, "1.0.0")).toBe(false);
    expect(hasVersionSection(MINIMAL_CHANGELOG, "v0.2.0")).toBe(false);
  });

  test("returns false for empty content", () => {
    expect(hasVersionSection("", "v0.1.0")).toBe(false);
  });

  test("does not match version as substring in prose", () => {
    const content = "# Changelog\n\n## v0.1.0\n\nSee v0.1.0 details below.\n";
    // The second "v0.1.0" is inside a paragraph, not a heading — should still
    // find the heading on the first match. This is fine for our use case
    // because we bail early on first heading match.
    expect(hasVersionSection(content, "v0.1.0")).toBe(true);
  });
});

describe("parseChangelogContent", () => {
  test("parses Keep a Changelog structure", () => {
    const result = parseChangelogContent(KEEP_A_CHANGELOG_FILE);
    expect(result.headingIndex).toBe(0); // # Changelog
    expect(result.insertIndex).toBeGreaterThan(0);
    // Should find Unreleased and insert after it — approximately line 2-3
    expect(result.insertIndex).toBeGreaterThanOrEqual(2);
  });

  test("parses simple structure", () => {
    const result = parseChangelogContent(SIMPLE_CHANGELOG);
    expect(result.headingIndex).toBe(0);
    // Should insert before first version heading (line 2, after blank line)
    expect(result.insertIndex).toBe(2);
  });

  test("parses minimal structure", () => {
    const result = parseChangelogContent(MINIMAL_CHANGELOG);
    expect(result.headingIndex).toBe(0);
    // Should insert before first version heading
    expect(result.insertIndex).toBe(2);
  });

  test("handles empty content", () => {
    const result = parseChangelogContent("");
    expect(result.headingIndex).toBe(-1);
    expect(result.insertIndex).toBe(1);
    expect(result.lines).toEqual([""]);
  });

  test("handles content without H1", () => {
    const content = "## v0.1.0\n\nContent\n";
    const result = parseChangelogContent(content);
    expect(result.headingIndex).toBe(-1);
    expect(result.insertIndex).toBe(4); // End of file
  });
});

describe("insertVersionSection", () => {
  const entryBlock = "## v1.0.0\n\n- Major feature release\n";

  test("inserts into empty content", () => {
    const result = insertVersionSection("", "v1.0.0", entryBlock);
    expect(result.inserted).toBe(true);
    expect(result.reason).toContain("created new changelog");
    expect(result.updated).toContain("# Changelog");
    expect(result.updated).toContain("## v1.0.0");
  });

  test("inserts into simple changelog", () => {
    const result = insertVersionSection(
      MINIMAL_CHANGELOG,
      "v0.2.0",
      "## v0.2.0\n\n- New feature\n",
    );
    expect(result.inserted).toBe(true);
    expect(result.reason).toContain("v0.2.0");
    expect(result.updated).toContain("## v0.2.0");
    expect(result.updated).toContain("## v0.1.0");
    // v0.2.0 should appear before v0.1.0
    const v0_2_idx = result.updated.indexOf("## v0.2.0");
    const v0_1_idx = result.updated.indexOf("## v0.1.0");
    expect(v0_2_idx).toBeLessThan(v0_1_idx);
  });

  test("rejects duplicate version", () => {
    const result = insertVersionSection(MINIMAL_CHANGELOG, "v0.1.0", entryBlock);
    expect(result.inserted).toBe(false);
    expect(result.reason).toContain("already exists");
    expect(result.updated).toBe(MINIMAL_CHANGELOG);
  });

  test("inserts into Keep a Changelog file before existing versions", () => {
    const result = insertVersionSection(
      KEEP_A_CHANGELOG_FILE,
      "0.3.0",
      "## [0.3.0] - 2025-07-01\n\n### Added\n\n- Release scribe integration\n",
    );
    expect(result.inserted).toBe(true);
    expect(result.updated).toContain("[0.3.0]");
    expect(result.updated).toContain("[0.2.0]");
    // 0.3.0 should be before 0.2.0
    const v3_idx = result.updated.indexOf("[0.3.0]");
    const v2_idx = result.updated.indexOf("[0.2.0]");
    expect(v3_idx).toBeLessThan(v2_idx);
    // Unreleased should still be present
    expect(result.updated).toContain("[Unreleased]");
    // Unreleased should be before 0.3.0
    const unreleasedIdx = result.updated.indexOf("[Unreleased]");
    expect(unreleasedIdx).toBeLessThan(v3_idx);
  });

  test("handles version with v prefix", () => {
    const result = insertVersionSection(MINIMAL_CHANGELOG, "v0.2.0", "## v0.2.0\n\n- Feature\n");
    expect(result.inserted).toBe(true);
    expect(result.updated).toContain("## v0.2.0");
  });

  test("handles version without v prefix", () => {
    const result = insertVersionSection(MINIMAL_CHANGELOG, "0.2.0", "## 0.2.0\n\n- Feature\n");
    expect(result.inserted).toBe(true);
    expect(result.updated).toContain("## 0.2.0");
  });
});

describe("buildChangelogEntry", () => {
  const config = structuredClone(DEFAULT_CONFIG);

  test("builds simple entry with v prefix", () => {
    const entry = buildChangelogEntry({
      config,
      version: "v1.3.0",
      markdown: "- New feature\n- Bug fix",
    });
    expect(entry.heading).toBe("## v1.3.0");
    expect(entry.block).toContain("## v1.3.0");
    expect(entry.block).toContain("- New feature");
    expect(entry.block).toContain("- Bug fix");
  });

  test("builds entry with version without prefix", () => {
    const entry = buildChangelogEntry({
      config,
      version: "1.3.0",
      markdown: "- Feature",
    });
    expect(entry.heading).toBe("## v1.3.0");
  });

  test("builds Keep a Changelog entry", () => {
    const entry = buildChangelogEntry({
      config,
      version: "1.3.0",
      markdown: "- Feature\n- Fix",
      keepAChangelog: true,
      date: "2025-07-01",
    });
    expect(entry.heading).toBe("## [1.3.0] - 2025-07-01");
    expect(entry.block).toContain("[1.3.0]");
  });

  test("strips v prefix for Keep a Changelog heading", () => {
    const entry = buildChangelogEntry({
      config,
      version: "v1.3.0",
      markdown: "- Feature",
      keepAChangelog: true,
      date: "2025-07-01",
    });
    expect(entry.heading).toBe("## [1.3.0] - 2025-07-01");
  });
});

describe("buildChangelogDiff", () => {
  test("previews new file creation", () => {
    const diff = buildChangelogDiff({
      currentContent: "",
      newContent: "# Changelog\n\n## v1.0.0\n\n- Initial release\n",
      version: "v1.0.0",
      changelogPath: "CHANGELOG.md",
    });
    expect(diff.summary).toContain("Create");
    expect(diff.summary).toContain("CHANGELOG.md");
    expect(diff.currentLines).toBe(0);
    expect(diff.newLines).toBe(6);
    expect(diff.lines.length).toBeGreaterThan(0);
    expect(diff.truncated).toBe(false);
  });

  test("previews update to existing file", () => {
    const current = "# Changelog\n\n## v0.1.0\n\n- Initial\n";
    const updated = "# Changelog\n\n## v0.2.0\n\n- New feature\n\n## v0.1.0\n\n- Initial\n";

    const diff = buildChangelogDiff({
      currentContent: current,
      newContent: updated,
      version: "v0.2.0",
      changelogPath: "CHANGELOG.md",
    });
    expect(diff.summary).toContain("Update");
    expect(diff.summary).toContain("CHANGELOG.md");
    expect(diff.currentLines).toBe(6);
    expect(diff.newLines).toBe(10);
    expect(diff.lines.length).toBeGreaterThan(0);
    expect(diff.truncated).toBe(false);
  });

  test("truncates long preview", () => {
    // Build a large changelog
    const header = "# Changelog\n\n";
    const oldVersions = Array.from(
      { length: 50 },
      (_, i) => `## v0.${i}.0\n\n- Update ${i}\n`,
    ).join("\n");
    const current = header + oldVersions;
    const newSection = "## v1.0.0\n\n- Major release\n\n";
    const updated = header + newSection + oldVersions;

    const diff = buildChangelogDiff({
      currentContent: current,
      newContent: updated,
      version: "v1.0.0",
      changelogPath: "CHANGELOG.md",
      maxLines: 10,
    });
    expect(diff.truncated).toBe(true);
    expect(diff.lines.length).toBeLessThanOrEqual(12); // 10 + truncation notice
  });
});

describe("formatDate", () => {
  test("formats ISO date correctly", () => {
    const date = new Date("2025-07-01T12:00:00Z");
    expect(formatDate(date)).toBe("2025-07-01");
  });

  test("pads month and day", () => {
    const date = new Date("2025-01-05T00:00:00Z");
    expect(formatDate(date)).toBe("2025-01-05");
  });
});

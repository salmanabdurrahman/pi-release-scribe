/**
 * Tests for the assistant prompt contract.
 *
 * Fase 6.4 verifies that:
 *   - The prompt has a stable, snapshot-able structure across runs
 *   - The no-invention and markdown-first rules are present
 *   - The exact JSON marker block is included and round-trips through
 *     the shared marker parser
 *   - Audience-specific rules are injected for each audience
 *   - Format-specific rules are injected for each format
 *   - The structured context is embedded in a JSON code block
 */

import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config/schema";
import { buildReleaseContext } from "../src/release/context";
import { buildDraftPrompt } from "../src/release/prompt";
import { DEFAULT_CLOSE_MARKER, DEFAULT_OPEN_MARKER, extractMarkerJson } from "../src/util/json";

function makeContext(overrides: Partial<Parameters<typeof buildReleaseContext>[0]> = {}) {
  return buildReleaseContext({
    changes: [],
    version: "v1.3.0",
    previousTag: "v1.2.0",
    targetRef: "HEAD",
    generatedAt: "2026-06-12T00:00:00Z",
    suggestedBump: "minor",
    audience: "developer",
    format: "markdown",
    compareUrl: "https://github.com/acme/widget/compare/v1.2.0...v1.3.0",
    config: DEFAULT_CONFIG,
    ...overrides,
  });
}

describe("buildDraftPrompt — structure", () => {
  test("returns text and marker block", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "developer",
      format: "markdown",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    expect(typeof prompt.text).toBe("string");
    expect(prompt.text.length).toBeGreaterThan(0);
    expect(prompt.markerBlock).toContain(DEFAULT_OPEN_MARKER);
    expect(prompt.markerBlock).toContain(DEFAULT_CLOSE_MARKER);
  });

  test("includes the no-invention rule", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "developer",
      format: "markdown",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    expect(prompt.text).toMatch(/do not invent/iu);
  });

  test("includes the markdown-first rule", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "developer",
      format: "markdown",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    expect(prompt.text).toMatch(/markdown first/iu);
  });

  test("includes the exact JSON markers", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "developer",
      format: "markdown",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    expect(prompt.markerBlock).toContain(DEFAULT_OPEN_MARKER);
    expect(prompt.markerBlock).toContain(DEFAULT_CLOSE_MARKER);
  });

  test("embeds the structured context in a JSON code block", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "developer",
      format: "markdown",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    expect(prompt.text).toContain("```json");
    expect(prompt.text).toContain('"version": "v1.3.0"');
  });
});

describe("buildDraftPrompt — marker block contract", () => {
  test("marker block is parseable as JSON", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "developer",
      format: "markdown",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    const parsed = extractMarkerJson<Record<string, unknown>>(prompt.markerBlock);
    expect(parsed?.value).toBeDefined();
    expect(parsed?.value?.version).toBe("vX.Y.Z");
    expect(parsed?.value?.suggestedBump).toBe("major|minor|patch|none");
    expect(Array.isArray(parsed?.value?.sections)).toBe(true);
    expect(Array.isArray(parsed?.value?.omittedCommits)).toBe(true);
  });
});

describe("buildDraftPrompt — audience rules", () => {
  test("developer audience includes SHA and scope rules", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "developer",
      format: "markdown",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    expect(prompt.text).toContain("Selected audience: `developer`");
    expect(prompt.text).toMatch(/commit short SHA/iu);
  });

  test("client audience forbids jargon and drops chore/test/refactor", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "client",
      format: "markdown",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    expect(prompt.text).toContain("Selected audience: `client`");
    expect(prompt.text).toMatch(/avoid technical jargon/iu);
    expect(prompt.text).toMatch(/chore\/test\/refactor/iu);
  });

  test("executive audience emphasizes outcomes", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "executive",
      format: "markdown",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    expect(prompt.text).toContain("Selected audience: `executive`");
    expect(prompt.text).toMatch(/outcomes only/iu);
  });

  test("internal audience keeps traceability details", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "internal",
      format: "markdown",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    expect(prompt.text).toContain("Selected audience: `internal`");
    expect(prompt.text).toMatch(/PR\/issue references/iu);
  });
});

describe("buildDraftPrompt — format rules", () => {
  test("markdown format uses ATX heading rules", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "developer",
      format: "markdown",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    expect(prompt.text).toContain("Selected format: `markdown`");
    expect(prompt.text).toMatch(/ATX headings/iu);
  });

  test("github format adds compare URL and checklist guidance", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "developer",
      format: "github",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    expect(prompt.text).toContain("Selected format: `github`");
    expect(prompt.text).toMatch(/compare URL/iu);
    expect(prompt.text).toMatch(/checklist/iu);
  });

  test("keep-a-changelog format mentions the section names", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "developer",
      format: "keep-a-changelog",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    expect(prompt.text).toMatch(/Keep a Changelog/iu);
    expect(prompt.text).toMatch(/Added/iu);
  });

  test("slack format emphasizes short scannable bullets", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "developer",
      format: "slack",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    expect(prompt.text).toContain("Selected format: `slack`");
    expect(prompt.text).toMatch(/scannable bullets/iu);
  });

  test("json format asks for marker-block-only output", () => {
    const prompt = buildDraftPrompt({
      context: makeContext(),
      audience: "developer",
      format: "json",
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    });
    expect(prompt.text).toContain("Selected format: `json`");
    expect(prompt.text).toMatch(/JSON marker block only/iu);
  });
});

describe("buildDraftPrompt — determinism", () => {
  test("produces stable output for identical inputs", () => {
    const args = {
      context: makeContext(),
      audience: "developer" as const,
      format: "markdown" as const,
      generatedAt: "2026-06-12T00:00:00Z",
      config: DEFAULT_CONFIG,
    };
    const a = buildDraftPrompt(args);
    const b = buildDraftPrompt(args);
    expect(a.text).toBe(b.text);
    expect(a.markerBlock).toBe(b.markerBlock);
  });
});

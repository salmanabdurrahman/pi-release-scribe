/**
 * Tests for the release notes renderer.
 *
 * Fase 6.2 verifies that:
 *   - Markdown output is valid for the chosen template
 *   - Audience modes produce the right section ordering, headings, and link strategy
 *   - Format modes add their own special sections (compare URL, checklist, emojis)
 *   - Link strategies (full / short / none) render references as expected
 *   - Hidden items are excluded unless `includeHidden` is true
 *   - Maintenance items are dropped in client/executive/slack modes
 *   - Breaking changes are surfaced both in the structured payload and in markdown
 */

import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, type RsConfig } from "../src/config/schema";
import type { ClassifiedChange } from "../src/release/model";
import { renderDraft, renderDraftFor } from "../src/release/renderer";
import { getTemplate } from "../src/release/templates";

function change(overrides: Partial<ClassifiedChange> & { subject: string }): ClassifiedChange {
  return {
    commit: {
      sha: "abcdef1234567890abcdef1234567890abcdef12",
      shortSha: "abcdef1",
      subject: overrides.subject,
      authorName: "Tester",
      date: "2026-06-12T00:00:00Z",
      breaking: false,
      issueRefs: [],
      prRefs: [],
      ...(overrides.commit ?? {}),
    },
    category: overrides.category ?? "features",
    audience: overrides.audience ?? "public",
    confidence: overrides.confidence ?? 1,
    reason: overrides.reason ?? "test",
  };
}

function makeOptions(overrides: Partial<Parameters<typeof renderDraft>[2]> = {}) {
  return {
    version: "v1.3.0",
    previousTag: "v1.2.0",
    targetRef: "HEAD",
    generatedAt: "2026-06-12T00:00:00Z",
    suggestedBump: "minor" as const,
    config: DEFAULT_CONFIG,
    ...overrides,
  };
}

describe("renderDraft — developer/markdown baseline", () => {
  test("renders an empty draft without errors", () => {
    const template = getTemplate("developer", "markdown");
    const draft = renderDraft([], template, makeOptions());
    expect(draft.version).toBe("v1.3.0");
    expect(draft.sections).toEqual([]);
    expect(draft.markdown).toContain("# Release v1.3.0");
    expect(draft.markdown).toContain("No user-facing changes in this release.");
  });

  test("renders a single feature bullet with full commit reference", () => {
    const template = getTemplate("developer", "markdown");
    const draft = renderDraft(
      [change({ subject: "feat(api): add login endpoint" })],
      template,
      makeOptions({ remoteBaseUrl: "https://github.com/acme/widget" }),
    );
    expect(draft.sections).toHaveLength(1);
    expect(draft.sections[0]?.heading).toBe("New Features");
    expect(draft.sections[0]?.items[0]?.commits).toEqual(["abcdef1"]);
    expect(draft.markdown).toContain("## New Features");
    expect(draft.markdown).toContain("[abcdef1](https://github.com/acme/widget/commit/abcdef1)");
  });

  test("renders breaking change with footer in the dedicated section", () => {
    const template = getTemplate("developer", "markdown");
    const draft = renderDraft(
      [
        change({
          subject: "feat!: rework config schema",
          category: "breaking",
          commit: {
            sha: "1111111111111111111111111111111111111111",
            shortSha: "1111111",
            subject: "feat!: rework config schema",
            body: "BREAKING CHANGE: old keys are removed",
            authorName: "Tester",
            date: "2026-06-12T00:00:00Z",
            breaking: true,
            issueRefs: [],
            prRefs: [],
          },
        }),
      ],
      template,
      makeOptions(),
    );
    expect(draft.breakingChanges).toHaveLength(1);
    expect(draft.breakingChanges[0]).toContain("old keys are removed");
    expect(draft.markdown).toContain("## Breaking Changes");
  });

  test("renders PR and issue references when full link strategy is on", () => {
    const template = getTemplate("developer", "markdown");
    const draft = renderDraft(
      [
        change({
          subject: "fix: handle null",
          category: "fixes",
          commit: {
            sha: "2222222222222222222222222222222222222222",
            shortSha: "2222222",
            subject: "fix: handle null",
            authorName: "Tester",
            date: "2026-06-12T00:00:00Z",
            breaking: false,
            issueRefs: ["#42"],
            prRefs: ["#100"],
          },
        }),
      ],
      template,
      makeOptions({ remoteBaseUrl: "https://github.com/acme/widget" }),
    );
    expect(draft.markdown).toContain("[#100](https://github.com/acme/widget/pull/100)");
    expect(draft.markdown).toContain("[#42](https://github.com/acme/widget/issues/42)");
  });

  test("short link strategy keeps SHA but skips markdown link", () => {
    const template = getTemplate("internal", "markdown");
    const draft = renderDraft(
      [change({ subject: "feat: ship widget" })],
      template,
      makeOptions({ remoteBaseUrl: "https://github.com/acme/widget" }),
    );
    expect(draft.markdown).toMatch(/\(abcdef1\)/u);
    expect(draft.markdown).not.toContain("[abcdef1]");
  });
});

describe("renderDraft — audience modes", () => {
  test("client mode strips conventional prefix and hides references", () => {
    const template = getTemplate("client", "markdown");
    const draft = renderDraft(
      [change({ subject: "feat(api): add login" })],
      template,
      makeOptions({ remoteBaseUrl: "https://github.com/acme/widget" }),
    );
    expect(draft.markdown).toContain("- add login");
    expect(draft.markdown).not.toContain("feat(api)");
    expect(draft.markdown).not.toContain("abcdef1");
  });

  test("executive mode drops maintenance and contributors", () => {
    const template = getTemplate("executive", "markdown");
    const draft = renderDraft(
      [
        change({ subject: "feat: ship", category: "features" }),
        change({ subject: "chore: tidy", category: "maintenance" }),
        change({
          subject: "test: cover",
          category: "tests",
          audience: "hidden",
        }),
      ],
      template,
      makeOptions(),
    );
    expect(draft.markdown).toContain("## At a glance");
    expect(draft.markdown).not.toContain("## Maintenance");
    expect(draft.markdown).not.toContain("Contributors");
  });

  test("slack format uses emoji-prefixed headings", () => {
    const template = getTemplate("developer", "slack");
    const draft = renderDraft([change({ subject: "feat: add thing" })], template, makeOptions());
    expect(draft.markdown).toContain(":rocket: Highlights");
    expect(draft.markdown).toContain(":sparkles:");
  });

  test("internal mode keeps test/refactor sections", () => {
    const template = getTemplate("internal", "markdown");
    const draft = renderDraft(
      [
        change({ subject: "test: add spec", category: "tests" }),
        change({ subject: "refactor: extract helper", category: "refactors" }),
      ],
      template,
      makeOptions(),
    );
    expect(draft.markdown).toContain("## Tests");
    expect(draft.markdown).toContain("## Refactors");
  });
});

describe("renderDraft — format modes", () => {
  test("github format adds compare URL and release checklist", () => {
    const template = getTemplate("developer", "github");
    const draft = renderDraft(
      [change({ subject: "feat: ship" })],
      template,
      makeOptions({
        compareUrl: "https://github.com/acme/widget/compare/v1.2.0...v1.3.0",
      }),
    );
    expect(draft.markdown).toContain(
      "Compare: https://github.com/acme/widget/compare/v1.2.0...v1.3.0",
    );
    expect(draft.markdown).toContain("## Release checklist");
    expect(draft.markdown).toContain("- [ ] Review notes");
  });

  test("keep-a-changelog uses Added/Changed/Fixed headings", () => {
    const template = getTemplate("developer", "keep-a-changelog");
    const draft = renderDraft(
      [
        change({ subject: "feat: add thing", category: "features" }),
        change({ subject: "fix: bug", category: "fixes" }),
        change({ subject: "chore: tidy", category: "maintenance" }),
      ],
      template,
      makeOptions(),
    );
    expect(draft.markdown).toContain("## Added");
    expect(draft.markdown).toContain("## Fixed");
    // maintenance is grouped under Changed in Keep a Changelog
    expect(draft.markdown).toContain("## Changed");
  });

  test("json format emits no markdown body", () => {
    const template = getTemplate("developer", "json");
    const draft = renderDraft([change({ subject: "feat: ship" })], template, makeOptions());
    expect(draft.markdown).toBe("");
    expect(draft.sections).toEqual([]);
  });
});

describe("renderDraft — safety & visibility", () => {
  test("excludes hidden changes by default", () => {
    const template = getTemplate("developer", "markdown");
    const draft = renderDraft(
      [
        change({ subject: "feat: ship", category: "features" }),
        change({
          subject: "test: cover",
          category: "tests",
          audience: "hidden",
        }),
      ],
      template,
      makeOptions(),
    );
    expect(draft.markdown).not.toContain("## Tests");
    expect(draft.sections).toHaveLength(1);
  });

  test("includes hidden changes when includeHidden=true", () => {
    const template = getTemplate("developer", "markdown");
    const draft = renderDraft(
      [
        change({
          subject: "test: cover",
          category: "tests",
          audience: "hidden",
        }),
      ],
      template,
      makeOptions({ includeHidden: true }),
    );
    expect(draft.markdown).toContain("## Tests");
  });

  test("drops low-impact maintenance in client mode", () => {
    const template = getTemplate("client", "markdown");
    const draft = renderDraft(
      [
        change({ subject: "feat: ship", category: "features" }),
        change({ subject: "chore: format imports", category: "maintenance" }),
      ],
      template,
      makeOptions(),
    );
    expect(draft.markdown).not.toContain("## Maintenance");
  });
});

describe("renderDraft — contributors and migration notes", () => {
  test("collects unique contributors sorted alphabetically", () => {
    const template = getTemplate("developer", "markdown");
    const draft = renderDraft(
      [
        change({
          subject: "feat: a",
          commit: {
            sha: "1".repeat(40),
            shortSha: "1".repeat(7),
            subject: "feat: a",
            authorName: "Charlie",
            date: "2026-06-12T00:00:00Z",
            breaking: false,
            issueRefs: [],
            prRefs: [],
          },
        }),
        change({
          subject: "fix: b",
          commit: {
            sha: "2".repeat(40),
            shortSha: "2".repeat(7),
            subject: "fix: b",
            authorName: "alice",
            date: "2026-06-12T00:00:00Z",
            breaking: false,
            issueRefs: [],
            prRefs: [],
          },
        }),
        change({
          subject: "feat: c",
          commit: {
            sha: "3".repeat(40),
            shortSha: "3".repeat(7),
            subject: "feat: c",
            authorName: "Bob",
            date: "2026-06-12T00:00:00Z",
            breaking: false,
            issueRefs: [],
            prRefs: [],
          },
        }),
      ],
      template,
      makeOptions(),
    );
    // case-insensitive unique sort: alice, Bob, Charlie
    expect(draft.contributors).toEqual(["alice", "Bob", "Charlie"]);
    expect(draft.markdown).toContain("## Contributors");
  });

  test("renders migration notes and known issues", () => {
    const template = getTemplate("developer", "markdown");
    const draft = renderDraft(
      [],
      template,
      makeOptions({
        migrationNotes: ["Run `bunx migrate config`"],
        knownIssues: ["Flaky test on Windows"],
      }),
    );
    expect(draft.markdown).toContain("## Migration Notes");
    expect(draft.markdown).toContain("Run `bunx migrate config`");
    expect(draft.markdown).toContain("## Known Issues");
    expect(draft.markdown).toContain("Flaky test on Windows");
  });
});

describe("renderDraft — link strategy", () => {
  test("none strategy omits commit refs entirely", () => {
    const template = getTemplate("client", "markdown");
    const draft = renderDraft(
      [change({ subject: "feat: ship" })],
      template,
      makeOptions({ remoteBaseUrl: "https://github.com/acme/widget" }),
    );
    expect(draft.markdown).not.toMatch(/abcdef1/u);
    expect(draft.markdown).not.toContain("github.com");
  });

  test("linkCommits=false disables commit link even with full strategy", () => {
    const config: RsConfig = {
      ...DEFAULT_CONFIG,
      linkCommits: false,
      linkPullRequests: false,
    };
    const template = getTemplate("developer", "markdown");
    const draft = renderDraft(
      [
        change({
          subject: "fix: a",
          category: "fixes",
          commit: {
            sha: "5".repeat(40),
            shortSha: "5".repeat(7),
            subject: "fix: a",
            authorName: "Tester",
            date: "2026-06-12T00:00:00Z",
            breaking: false,
            issueRefs: ["#7"],
            prRefs: ["#8"],
          },
        }),
      ],
      template,
      makeOptions({ remoteBaseUrl: "https://github.com/acme/widget", config }),
    );
    expect(draft.markdown).not.toContain("[5");
    expect(draft.markdown).toContain("#7");
    expect(draft.markdown).not.toContain("github.com");
  });
});

describe("renderDraft — combineSmallItems", () => {
  test("collapses multiple small bullets into a single combined bullet", () => {
    const template = getTemplate("client", "markdown");
    const draft = renderDraft(
      [
        change({ subject: "fix: a", category: "fixes" }),
        change({ subject: "fix: b", category: "fixes" }),
        change({ subject: "fix: c", category: "fixes" }),
      ],
      template,
      makeOptions(),
    );
    // The Fixes section heading is "What's fixed" for client audience.
    // Count bullets only inside the Fixes section so the Highlights
    // summary bullet does not skew the assertion. Use a line-based
    // split so the `# Title` and `## Highlights` blocks are excluded.
    const sections = draft.markdown.split(/\n## /u);
    const fixesSection = sections.find((part) => part.startsWith("What's fixed\n"));
    expect(fixesSection).toBeDefined();
    const fixedBullets = (fixesSection ?? "").split("\n").filter((line) => line.startsWith("- "));
    expect(fixedBullets).toHaveLength(1);
    expect(fixedBullets[0]).toMatch(/a; b; c\./u);
  });

  test("keeps separate bullets when items are long enough to look noisy combined", () => {
    const template = getTemplate("developer", "markdown");
    // developer has combineSmallItems=false so every item stays separate
    const draft = renderDraft(
      [
        change({ subject: "fix: a", category: "fixes" }),
        change({ subject: "fix: b", category: "fixes" }),
      ],
      template,
      makeOptions(),
    );
    const sections = draft.markdown.split(/\n## /u);
    const fixesSection = sections.find((part) => part.startsWith("Fixes\n"));
    const fixedBullets = (fixesSection ?? "").split("\n").filter((line) => line.startsWith("- "));
    expect(fixedBullets).toHaveLength(2);
  });
});

describe("renderDraftFor", () => {
  test("uses getTemplate under the hood", () => {
    const draft = renderDraftFor(
      [change({ subject: "feat: ship" })],
      "developer",
      "markdown",
      makeOptions(),
    );
    expect(draft.sections).toHaveLength(1);
    expect(draft.sections[0]?.heading).toBe("New Features");
  });
});

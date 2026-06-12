/**
 * Tests for the release context builder.
 *
 * Fase 6.3 verifies that:
 *   - The structured payload matches the PRD §13 shape and carries
 *     version, audience, format, and compare URL
 *   - Hidden items are excluded from `payload.changes` and counted in
 *     `hiddenCount`
 *   - The serialized text is bounded by `maxContextChars`
 *   - Truncation produces a `truncated: true` flag and a warning
 *   - Large commit lists (e.g. 500 items) still produce a stable payload
 */

import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config/schema";
import { buildReleaseContext } from "../src/release/context";
import type { ClassifiedChange } from "../src/release/model";

function change(
  overrides: Partial<ClassifiedChange> & {
    subject: string;
    category: ClassifiedChange["category"];
  },
): ClassifiedChange {
  return {
    commit: {
      sha: overrides.subject.padEnd(40, "0").slice(0, 40),
      shortSha: overrides.subject.slice(0, 7).padEnd(7, "0"),
      subject: overrides.subject,
      authorName: "Tester",
      date: "2026-06-12T00:00:00Z",
      breaking: overrides.category === "breaking",
      issueRefs: [],
      prRefs: [],
      ...(overrides.commit ?? {}),
    },
    category: overrides.category,
    audience: overrides.audience ?? "public",
    confidence: overrides.confidence ?? 1,
    reason: overrides.reason ?? "test",
  };
}

function makeInput(overrides: Partial<Parameters<typeof buildReleaseContext>[0]> = {}) {
  return {
    changes: [],
    version: "v1.3.0",
    previousTag: "v1.2.0",
    targetRef: "HEAD",
    generatedAt: "2026-06-12T00:00:00Z",
    suggestedBump: "minor" as const,
    audience: "developer" as const,
    format: "markdown" as const,
    compareUrl: "https://github.com/acme/widget/compare/v1.2.0...v1.3.0",
    config: DEFAULT_CONFIG,
    ...overrides,
  };
}

describe("buildReleaseContext — basic shape", () => {
  test("emits version, audience, format, and compare URL in meta", () => {
    const ctx = buildReleaseContext(makeInput());
    expect(ctx.payload.meta.version).toBe("v1.3.0");
    expect(ctx.payload.meta.audience).toBe("developer");
    expect(ctx.payload.meta.format).toBe("markdown");
    expect(ctx.payload.meta.compareUrl).toBe(
      "https://github.com/acme/widget/compare/v1.2.0...v1.3.0",
    );
  });

  test("groups changes by category", () => {
    const ctx = buildReleaseContext(
      makeInput({
        changes: [
          change({ subject: "feat: a", category: "features" }),
          change({ subject: "fix: b", category: "fixes" }),
          change({ subject: "feat: c", category: "features" }),
        ],
      }),
    );
    expect(ctx.payload.changes.features).toHaveLength(2);
    expect(ctx.payload.changes.fixes).toHaveLength(1);
    expect(ctx.payload.changes.performance).toBeUndefined();
  });

  test("includes a one-line summary derived from counts", () => {
    const ctx = buildReleaseContext(
      makeInput({
        changes: [
          change({ subject: "feat: a", category: "features" }),
          change({ subject: "fix: b", category: "fixes" }),
        ],
      }),
    );
    expect(ctx.payload.summary).toMatch(/Includes/iu);
    expect(ctx.payload.summary).toMatch(/features/iu);
  });

  test("serialized text is valid JSON for the structured payload", () => {
    const ctx = buildReleaseContext(
      makeInput({
        changes: [change({ subject: "feat: a", category: "features" })],
      }),
    );
    const parsed = JSON.parse(ctx.text);
    expect(parsed.meta.version).toBe("v1.3.0");
    expect(parsed.changes.features).toHaveLength(1);
  });
});

describe("buildReleaseContext — hidden items", () => {
  test("excludes hidden changes by default and counts them", () => {
    const ctx = buildReleaseContext(
      makeInput({
        changes: [
          change({ subject: "feat: a", category: "features" }),
          change({
            subject: "test: cover",
            category: "tests",
            audience: "hidden",
          }),
        ],
      }),
    );
    expect(ctx.payload.changes.tests).toBeUndefined();
    expect(ctx.hiddenCount).toBe(1);
    expect(ctx.payload.hiddenCount).toBe(1);
    expect(ctx.warnings.some((w) => /hidden/i.test(w))).toBe(true);
  });

  test("includes hidden changes when includeHidden=true", () => {
    const ctx = buildReleaseContext(
      makeInput({
        changes: [
          change({
            subject: "test: cover",
            category: "tests",
            audience: "hidden",
          }),
        ],
        includeHidden: true,
      }),
    );
    expect(ctx.payload.changes.tests).toHaveLength(1);
    expect(ctx.hiddenCount).toBe(0);
  });
});

describe("buildReleaseContext — truncation", () => {
  test("does not truncate small payloads", () => {
    const ctx = buildReleaseContext(
      makeInput({
        changes: [change({ subject: "feat: a", category: "features" })],
      }),
    );
    expect(ctx.truncated).toBe(false);
    expect(ctx.payload.truncated).toBe(false);
    expect(ctx.warnings).toEqual([]);
  });

  test("truncates large payloads and surfaces a warning", () => {
    const changes: ClassifiedChange[] = [];
    for (let i = 0; i < 200; i += 1) {
      changes.push(
        change({
          subject: `feat: feature number ${i} with a long-ish description to bloat the payload`,
          category: "features",
        }),
      );
    }
    const ctx = buildReleaseContext(makeInput({ changes, maxContextChars: 2_000 }));
    expect(ctx.truncated).toBe(true);
    expect(ctx.payload.truncated).toBe(true);
    expect(ctx.outputBytes).toBeLessThanOrEqual(2_200); // marker overhead
    expect(ctx.warnings.some((w) => /truncated/iu.test(w))).toBe(true);
    expect(ctx.text).toContain("[ ... context truncated to fit maxContextChars ... ]");
  });

  test("handles 500-commit history without crashing", () => {
    const changes: ClassifiedChange[] = [];
    for (let i = 0; i < 500; i += 1) {
      changes.push(
        change({
          subject: `feat: change ${i}`,
          category: i % 2 === 0 ? "features" : "fixes",
        }),
      );
    }
    // Use a generous cap so the test focuses on shape, not truncation.
    const ctx = buildReleaseContext(makeInput({ changes, maxContextChars: 1_000_000 }));
    expect(ctx.payload.changes.features?.length ?? 0).toBe(250);
    expect(ctx.payload.changes.fixes?.length ?? 0).toBe(250);
    expect(ctx.truncated).toBe(false);
  });
});

describe("buildReleaseContext — migration notes and contributors", () => {
  test("passes migration notes and known issues through", () => {
    const ctx = buildReleaseContext(
      makeInput({
        migrationNotes: ["Run `bunx migrate`"],
        knownIssues: ["Flaky test on Windows"],
      }),
    );
    expect(ctx.payload.migrationNotes).toEqual(["Run `bunx migrate`"]);
    expect(ctx.payload.knownIssues).toEqual(["Flaky test on Windows"]);
  });

  test("collects unique contributors sorted alphabetically", () => {
    const ctx = buildReleaseContext(
      makeInput({
        changes: [
          change({
            subject: "feat: a",
            category: "features",
            commit: {
              sha: "a".repeat(40),
              shortSha: "a".repeat(7),
              subject: "feat: a",
              authorName: "Charlie",
              date: "2026-06-12T00:00:00Z",
              breaking: false,
              issueRefs: [],
              prRefs: [],
            },
          }),
          change({
            subject: "feat: b",
            category: "features",
            commit: {
              sha: "b".repeat(40),
              shortSha: "b".repeat(7),
              subject: "feat: b",
              authorName: "alice",
              date: "2026-06-12T00:00:00Z",
              breaking: false,
              issueRefs: [],
              prRefs: [],
            },
          }),
        ],
      }),
    );
    expect(ctx.payload.contributors).toEqual(["alice", "Charlie"]);
  });
});

describe("buildReleaseContext — body preview", () => {
  test("truncates long commit bodies to maxBodyChars", () => {
    const ctx = buildReleaseContext(
      makeInput({
        changes: [
          change({
            subject: "feat: a",
            category: "features",
            commit: {
              sha: "c".repeat(40),
              shortSha: "c".repeat(7),
              subject: "feat: a",
              authorName: "Tester",
              date: "2026-06-12T00:00:00Z",
              breaking: false,
              issueRefs: [],
              prRefs: [],
              body: "x".repeat(5000),
            },
          }),
        ],
        maxBodyChars: 100,
      }),
    );
    const features = ctx.payload.changes.features ?? [];
    expect(features[0]?.bodyPreview?.length).toBeLessThanOrEqual(100);
    expect(features[0]?.bodyPreview).toMatch(/…$/u);
  });
});

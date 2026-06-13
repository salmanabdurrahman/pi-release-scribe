import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planReleaseAssetUploads } from "../src/github/assets";
import { firstPullRequestNumber } from "../src/github/enrichment";
import {
  extractTemplateVariables,
  loadLocalTemplate,
  renderLocalTemplate,
} from "../src/release/localTemplates";
import type { ClassifiedChange, ReleaseDraft } from "../src/release/model";
import { detectReleaseProvider, RELEASE_PROVIDERS } from "../src/release/providers";
import { scoreReleaseQuality } from "../src/release/quality";

function change(overrides: Partial<ClassifiedChange> = {}): ClassifiedChange {
  return {
    commit: {
      sha: "abcdef1234567890abcdef1234567890abcdef12",
      shortSha: "abcdef1",
      subject: "feat!: change api (#123)",
      body: "BREAKING CHANGE: config renamed",
      authorName: "Tester",
      date: "2026-06-13T00:00:00Z",
      breaking: true,
      issueRefs: [],
      prRefs: ["#123"],
      ...(overrides.commit ?? {}),
    },
    category: overrides.category ?? "breaking",
    audience: overrides.audience ?? "public",
    confidence: overrides.confidence ?? 1,
    reason: overrides.reason ?? "test",
  };
}

describe("PR enrichment helpers", () => {
  test("maps squash commits to PR numbers", () => {
    expect(firstPullRequestNumber(change().commit)).toBe(123);
    expect(
      firstPullRequestNumber({
        subject: "feat: squash merge (#456)",
        body: "",
        prRefs: [],
      }),
    ).toBe(456);
  });
});

describe("local templates", () => {
  test("loads named template and validates variables", async () => {
    const repo = await mkdtemp(join(tmpdir(), "release-scribe-template-"));
    mkdirSync(join(repo, ".pi/release-scribe/templates"), { recursive: true });
    writeFileSync(
      join(repo, ".pi/release-scribe/templates/client.md"),
      "# {{title}}\n{{summary}}\n{{contributors}}\n",
    );

    const template = loadLocalTemplate(repo, "client");

    expect(template).toBeDefined();
    if (!template) throw new Error("template missing");
    expect(template.variables).toEqual(["title", "summary", "contributors"]);
    expect(extractTemplateVariables("{{version}} {{markdown}}")).toEqual(["version", "markdown"]);
    expect(
      renderLocalTemplate(template, {
        version: "v1.0.0",
        title: "Release v1.0.0",
        summary: "Useful release",
        contributors: ["A", "B"],
        generatedAt: "2026-06-13T00:00:00Z",
        suggestedBump: "minor",
        targetRef: "HEAD",
        sections: [],
        breakingChanges: [],
        migrationNotes: [],
        knownIssues: [],
        markdown: "body",
      } satisfies ReleaseDraft),
    ).toContain("A, B");
  });
});

describe("asset upload planning", () => {
  test("requires explicit asset allowlist", async () => {
    const repo = await mkdtemp(join(tmpdir(), "release-scribe-assets-"));
    const tarball = join(repo, "pkg.tgz");
    const notes = join(repo, "notes.txt");
    writeFileSync(tarball, "tgz");
    writeFileSync(notes, "notes");

    const plan = planReleaseAssetUploads([tarball, notes], ["*.tgz"]);

    expect(plan.map((item) => item.allowed)).toEqual([true, false]);
    expect(plan[1]?.reason).toBe("not in asset allowlist");
  });
});

describe("release provider abstraction", () => {
  test("detects GitHub and documents additional providers", () => {
    expect(detectReleaseProvider("git@github.com:acme/app.git")?.name).toBe("github");
    expect(RELEASE_PROVIDERS.map((provider) => provider.name)).toEqual([
      "github",
      "gitlab",
      "gitea",
      "forgejo",
    ]);
  });
});

describe("release quality score", () => {
  test("warns on missing migration notes, dirty tree, shallow clone, and low confidence", () => {
    const quality = scoreReleaseQuality({
      changes: [
        change({ confidence: 0.2 }),
        change({
          category: "other",
          confidence: 0.9,
          commit: { ...change().commit, breaking: false },
        }),
      ],
      dirty: true,
      shallow: true,
    });

    expect(quality.score).toBeLessThan(100);
    expect(quality.counts.breakingWithoutMigration).toBe(1);
    expect(quality.warnings.join("\n")).toContain(
      "Breaking changes found without migration notes.",
    );
  });
});

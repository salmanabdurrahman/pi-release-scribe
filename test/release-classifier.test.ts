/**
 * Tests for the fallback commit classifier.
 *
 * Fase 5.3 verifies that:
 *   - Conventional Commits map to the PRD §14 categories
 *   - breaking changes always surface as category "breaking"
 *   - hideCategories overrides audience to "hidden"
 *   - Keyword fallback produces sensible categories with lower confidence
 *   - Unmatched commits fall through to "other" with audience "internal"
 */

import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, type RsConfig } from "../src/config/schema";
import type { GitCommit } from "../src/git/commits";
import {
  baseSemverEffectForCategory,
  classifyCommit,
  classifyCommits,
} from "../src/release/classifier";
import type { ReleaseCategory } from "../src/release/types";

function git(overrides: Partial<GitCommit> = {}): GitCommit {
  return {
    sha: "abcdef1234567890abcdef1234567890abcdef12",
    shortSha: "abcdef1",
    subject: "feat: placeholder",
    authorName: "Tester",
    date: "2026-06-12T00:00:00Z",
    issueRefs: [],
    prRefs: [],
    isMergeCommit: false,
    isSquashCommit: false,
    ...overrides,
  };
}

describe("classifyCommit — conventional types", () => {
  // Use a config with empty hideCategories so the test focuses on the
  // conventional-type → category mapping without the audience layer
  // (covered separately below).
  const publicConfig: RsConfig = { ...DEFAULT_CONFIG, hideCategories: [] };
  const cases: Array<[string, ReleaseCategory]> = [
    ["feat: add login", "features"],
    ["fix: handle null", "fixes"],
    ["perf: speed up query", "performance"],
    ["security: validate token", "security"],
    ["docs: update README", "docs"],
    ["refactor: extract helper", "refactors"],
    ["test: add coverage for parser", "tests"],
    ["chore: tidy imports", "maintenance"],
    ["ci: bump actions", "maintenance"],
    ["build: switch to esbuild", "maintenance"],
    ["deps: bump lodash", "dependencies"],
  ];

  for (const [subject, expected] of cases) {
    test(`maps '${subject}' → ${expected}`, () => {
      const classified = classifyCommit(git({ subject }), { config: publicConfig });
      expect(classified.category).toBe(expected);
      expect(classified.audience).toBe("public");
      expect(classified.confidence).toBe(1);
      expect(classified.reason).toContain("conventional type");
    });
  }

  test("honors scoped conventional types", () => {
    const classified = classifyCommit(git({ subject: "feat(api): add login" }), {
      config: DEFAULT_CONFIG,
    });
    expect(classified.category).toBe("features");
    expect(classified.commit.scope).toBe("api");
  });

  test("propagates type onto enriched commit", () => {
    const classified = classifyCommit(git({ subject: "fix(api): handle null" }), {
      config: DEFAULT_CONFIG,
    });
    expect(classified.commit.type).toBe("fix");
    expect(classified.commit.scope).toBe("api");
  });
});

describe("classifyCommit — breaking changes", () => {
  test("breaking footer wins over conventional category", () => {
    const classified = classifyCommit(
      git({
        subject: "feat: add thing",
        body: "BREAKING CHANGE: removes the old endpoint",
      }),
      { config: DEFAULT_CONFIG },
    );
    expect(classified.category).toBe("breaking");
    expect(classified.audience).toBe("public");
    expect(classified.confidence).toBe(1);
    expect(classified.reason).toMatch(/BREAKING CHANGE/iu);
  });

  test("bang marker on chore surfaces as breaking", () => {
    const classified = classifyCommit(git({ subject: "chore!: reformat config schema" }), {
      config: DEFAULT_CONFIG,
    });
    expect(classified.category).toBe("breaking");
    expect(classified.reason).toMatch(/bang marker/iu);
  });

  test("breaking on non-conventional commit still surfaces", () => {
    const classified = classifyCommit(
      git({
        subject: "Reworked the login API",
        body: "BREAKING CHANGE: tokens now require audience",
      }),
      { config: DEFAULT_CONFIG },
    );
    expect(classified.category).toBe("breaking");
    expect(classified.commit.breaking).toBe(true);
  });
});

describe("classifyCommit — hideCategories", () => {
  test("tests default to audience=hidden per DEFAULT_CONFIG", () => {
    const classified = classifyCommit(git({ subject: "test: add spec" }), {
      config: DEFAULT_CONFIG,
    });
    expect(classified.category).toBe("tests");
    expect(classified.audience).toBe("hidden");
  });

  test("custom hideCategories list marks those categories as hidden", () => {
    const config: RsConfig = {
      ...DEFAULT_CONFIG,
      hideCategories: ["maintenance", "docs"],
    };
    const chore = classifyCommit(git({ subject: "chore: bump" }), { config });
    expect(chore.category).toBe("maintenance");
    expect(chore.audience).toBe("hidden");

    const docs = classifyCommit(git({ subject: "docs: fix typo" }), { config });
    expect(docs.category).toBe("docs");
    expect(docs.audience).toBe("hidden");
  });

  test("categories not in hideCategories stay public", () => {
    const config: RsConfig = {
      ...DEFAULT_CONFIG,
      hideCategories: ["tests"],
    };
    const classified = classifyCommit(git({ subject: "feat: add thing" }), { config });
    expect(classified.audience).toBe("public");
  });
});

describe("classifyCommit — keyword fallback", () => {
  test("'add' keyword maps to features with reduced confidence", () => {
    const classified = classifyCommit(git({ subject: "Add new dashboard view" }), {
      config: DEFAULT_CONFIG,
    });
    expect(classified.category).toBe("features");
    expect(classified.audience).toBe("public");
    expect(classified.confidence).toBeLessThan(1);
    expect(classified.reason).toMatch(/keyword/iu);
  });

  test("'security' keyword maps to security", () => {
    const classified = classifyCommit(git({ subject: "Improve auth flow" }), {
      config: DEFAULT_CONFIG,
    });
    expect(classified.category).toBe("security");
    expect(classified.audience).toBe("public");
  });

  test("'upgrade' keyword maps to dependencies", () => {
    const classified = classifyCommit(git({ subject: "Upgrade express to 5.x" }), {
      config: DEFAULT_CONFIG,
    });
    expect(classified.category).toBe("dependencies");
  });

  test("'perf' keyword maps to performance", () => {
    const classified = classifyCommit(git({ subject: "Speed up the parser" }), {
      config: DEFAULT_CONFIG,
    });
    expect(classified.category).toBe("performance");
  });

  test("'readme' keyword maps to docs", () => {
    const classified = classifyCommit(git({ subject: "Update readme with new usage" }), {
      config: DEFAULT_CONFIG,
    });
    expect(classified.category).toBe("docs");
  });
});

describe("classifyCommit — unmatched", () => {
  test("falls through to other/internal with low confidence", () => {
    const classified = classifyCommit(git({ subject: "misc tweaks" }), {
      config: DEFAULT_CONFIG,
    });
    expect(classified.category).toBe("other");
    expect(classified.audience).toBe("internal");
    expect(classified.confidence).toBeLessThan(0.5);
    expect(classified.reason).toMatch(/no conventional type or keyword/iu);
  });

  test("unknown conventional type falls through to keyword matching", () => {
    const classified = classifyCommit(git({ subject: "wip: implement new auth" }), {
      config: DEFAULT_CONFIG,
    });
    // 'implement' is a keyword for features
    expect(classified.category).toBe("features");
  });
});

describe("classifyCommits", () => {
  test("classifies a batch in stable order", () => {
    const commits: GitCommit[] = [
      git({ subject: "feat: a" }),
      git({ subject: "fix: b" }),
      git({ subject: "test: c" }),
    ];
    const changes = classifyCommits(commits, { config: DEFAULT_CONFIG });
    expect(changes).toHaveLength(3);
    expect(changes[0]?.category).toBe("features");
    expect(changes[1]?.category).toBe("fixes");
    expect(changes[2]?.category).toBe("tests");
    expect(changes[2]?.audience).toBe("hidden");
  });
});

describe("baseSemverEffectForCategory", () => {
  test("maps features to minor", () => {
    expect(baseSemverEffectForCategory("features")).toBe("minor");
  });
  test("maps fix/security/perf/deps to patch", () => {
    expect(baseSemverEffectForCategory("fixes")).toBe("patch");
    expect(baseSemverEffectForCategory("security")).toBe("patch");
    expect(baseSemverEffectForCategory("performance")).toBe("patch");
    expect(baseSemverEffectForCategory("dependencies")).toBe("patch");
  });
  test("maps docs/refactors/tests/maintenance/other/breaking to none", () => {
    expect(baseSemverEffectForCategory("docs")).toBe("none");
    expect(baseSemverEffectForCategory("refactors")).toBe("none");
    expect(baseSemverEffectForCategory("tests")).toBe("none");
    expect(baseSemverEffectForCategory("maintenance")).toBe("none");
    expect(baseSemverEffectForCategory("other")).toBe("none");
    expect(baseSemverEffectForCategory("breaking")).toBe("none");
  });
});

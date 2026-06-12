/**
 * Tests for the semver version suggester.
 *
 * Fase 5.4 covers:
 *   - parseSemver with and without prefix, prerelease, and build metadata
 *   - bumpVersion for major/minor/patch/none with prerelease clearing
 *   - suggestBump precedence: breaking > features > patch > none
 *   - allowZeroMajorBreakingAsMinor override
 *   - suggestNextVersion producing both bare and prefixed tag strings
 *   - Initial release mode starting from 0.1.0
 */

import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, type RsConfig } from "../src/config/schema";
import type { ClassifiedChange } from "../src/release/model";
import {
  bumpVersion,
  DEFAULT_INITIAL_VERSION,
  formatSemver,
  isPrerelease,
  parseSemver,
  type SemverVersion,
  suggestBump,
  suggestNextVersion,
} from "../src/release/version";

describe("parseSemver", () => {
  test("parses plain semver", () => {
    expect(parseSemver("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
  });

  test("parses semver with v prefix", () => {
    expect(parseSemver("v1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
  });

  test("parses semver with V prefix", () => {
    expect(parseSemver("V2.0.1")).toEqual({ major: 2, minor: 0, patch: 1 });
  });

  test("parses prerelease and build", () => {
    const parsed = parseSemver("v1.2.3-alpha.1+build.42");
    expect(parsed).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: "alpha.1",
      build: "build.42",
    });
  });

  test("parses prerelease only", () => {
    expect(parseSemver("1.0.0-rc.1")).toEqual({
      major: 1,
      minor: 0,
      patch: 0,
      prerelease: "rc.1",
    });
  });

  test("returns undefined for invalid input", () => {
    expect(parseSemver("")).toBeUndefined();
    expect(parseSemver("not-a-version")).toBeUndefined();
    expect(parseSemver("1.2")).toBeUndefined();
    expect(parseSemver("1.2.3.4")).toBeUndefined();
    expect(parseSemver("01.2.3")).toBeUndefined();
    expect(parseSemver("v")).toBeUndefined();
  });

  test("returns undefined for non-string input", () => {
    expect(parseSemver(undefined as unknown as string)).toBeUndefined();
    expect(parseSemver(123 as unknown as string)).toBeUndefined();
  });

  test("rejects leading zeros", () => {
    expect(parseSemver("01.0.0")).toBeUndefined();
  });
});

describe("formatSemver", () => {
  test("formats core version", () => {
    expect(formatSemver({ major: 1, minor: 2, patch: 3 })).toBe("1.2.3");
  });

  test("formats with prefix", () => {
    expect(formatSemver({ major: 1, minor: 2, patch: 3 }, "v")).toBe("v1.2.3");
  });

  test("formats prerelease and build", () => {
    expect(
      formatSemver({ major: 1, minor: 2, patch: 3, prerelease: "alpha.1", build: "meta" }, "v"),
    ).toBe("v1.2.3-alpha.1+meta");
  });
});

describe("isPrerelease", () => {
  test("returns true when prerelease is set", () => {
    expect(isPrerelease({ major: 1, minor: 0, patch: 0, prerelease: "alpha" })).toBe(true);
  });

  test("returns false when prerelease is missing or empty", () => {
    expect(isPrerelease({ major: 1, minor: 0, patch: 0 })).toBe(false);
    expect(isPrerelease({ major: 1, minor: 0, patch: 0, prerelease: "" })).toBe(false);
  });
});

describe("bumpVersion", () => {
  const base: SemverVersion = { major: 1, minor: 2, patch: 3 };

  test("major resets minor and patch", () => {
    expect(bumpVersion(base, "major")).toEqual({ major: 2, minor: 0, patch: 0 });
  });

  test("minor resets patch", () => {
    expect(bumpVersion(base, "minor")).toEqual({ major: 1, minor: 3, patch: 0 });
  });

  test("patch increments patch", () => {
    expect(bumpVersion(base, "patch")).toEqual({ major: 1, minor: 2, patch: 4 });
  });

  test("none returns a copy without changes", () => {
    const result = bumpVersion(base, "none");
    expect(result).toEqual(base);
    expect(result).not.toBe(base);
  });

  test("clears prerelease by default", () => {
    const prerelease: SemverVersion = { major: 1, minor: 2, patch: 0, prerelease: "alpha.1" };
    expect(bumpVersion(prerelease, "patch")).toEqual({ major: 1, minor: 2, patch: 1 });
  });

  test("preserves prerelease when clearPrerelease=false", () => {
    const prerelease: SemverVersion = { major: 1, minor: 2, patch: 0, prerelease: "alpha.1" };
    expect(bumpVersion(prerelease, "patch", { clearPrerelease: false })).toEqual({
      major: 1,
      minor: 2,
      patch: 1,
      prerelease: "alpha.1",
    });
  });

  test("preserves build metadata on bump", () => {
    const build: SemverVersion = { major: 1, minor: 2, patch: 3, build: "meta" };
    expect(bumpVersion(build, "patch")).toEqual({ major: 1, minor: 2, patch: 4, build: "meta" });
  });
});

describe("suggestBump", () => {
  function makeChange(category: ClassifiedChange["category"]): ClassifiedChange {
    return {
      commit: {
        sha: "a".repeat(40),
        shortSha: "a".repeat(7),
        subject: `(${category})`,
        authorName: "x",
        date: "2026-06-12T00:00:00Z",
        breaking: false,
        issueRefs: [],
        prRefs: [],
      },
      category,
      audience: "public",
      confidence: 1,
      reason: "test",
    };
  }

  test("breaking wins over everything else", () => {
    const changes: ClassifiedChange[] = [
      makeChange("breaking"),
      makeChange("features"),
      makeChange("fixes"),
    ];
    const suggestion = suggestBump(changes, { config: DEFAULT_CONFIG });
    expect(suggestion.bump).toBe("major");
    expect(suggestion.breaking).toBe(true);
    expect(suggestion.counts.major).toBe(1);
  });

  test("features alone yields minor", () => {
    const changes: ClassifiedChange[] = [makeChange("features")];
    expect(suggestBump(changes, { config: DEFAULT_CONFIG }).bump).toBe("minor");
  });

  test("fix/perf/security/deps yield patch", () => {
    for (const category of ["fixes", "performance", "security", "dependencies"] as const) {
      const suggestion = suggestBump([makeChange(category)], { config: DEFAULT_CONFIG });
      expect(suggestion.bump).toBe("patch");
    }
  });

  test("docs/chore/test/refactor/other yield none", () => {
    for (const category of ["docs", "maintenance", "tests", "refactors", "other"] as const) {
      const suggestion = suggestBump([makeChange(category)], { config: DEFAULT_CONFIG });
      expect(suggestion.bump).toBe("none");
    }
  });

  test("mixed feat + fix yields minor (highest non-breaking)", () => {
    const suggestion = suggestBump([makeChange("fixes"), makeChange("features")], {
      config: DEFAULT_CONFIG,
    });
    expect(suggestion.bump).toBe("minor");
    expect(suggestion.counts.minor).toBe(1);
    expect(suggestion.counts.patch).toBe(1);
  });

  test("empty changes yields none", () => {
    const suggestion = suggestBump([], { config: DEFAULT_CONFIG });
    expect(suggestion.bump).toBe("none");
    expect(suggestion.reason).toMatch(/no changes/iu);
  });

  test("allowZeroMajorBreakingAsMinor downgrades breaking to minor at 0.x", () => {
    const config: RsConfig = {
      ...DEFAULT_CONFIG,
      semver: { ...DEFAULT_CONFIG.semver, allowZeroMajorBreakingAsMinor: true },
    };
    const previous: SemverVersion = { major: 0, minor: 5, patch: 0 };
    const suggestion = suggestBump([makeChange("breaking")], { config, previous });
    expect(suggestion.bump).toBe("minor");
    expect(suggestion.breaking).toBe(true);
    expect(suggestion.reason).toMatch(/downgraded/iu);
  });

  test("allowZeroMajorBreakingAsMinor does not affect non-zero major", () => {
    const config: RsConfig = {
      ...DEFAULT_CONFIG,
      semver: { ...DEFAULT_CONFIG.semver, allowZeroMajorBreakingAsMinor: true },
    };
    const previous: SemverVersion = { major: 1, minor: 5, patch: 0 };
    const suggestion = suggestBump([makeChange("breaking")], { config, previous });
    expect(suggestion.bump).toBe("major");
  });

  test("multiple breaking changes still count as one major bump", () => {
    const suggestion = suggestBump(
      [makeChange("breaking"), makeChange("breaking"), makeChange("breaking")],
      { config: DEFAULT_CONFIG },
    );
    expect(suggestion.bump).toBe("major");
    expect(suggestion.counts.major).toBe(3);
  });
});

describe("suggestNextVersion", () => {
  function makeChange(category: ClassifiedChange["category"]): ClassifiedChange {
    return {
      commit: {
        sha: "b".repeat(40),
        shortSha: "b".repeat(7),
        subject: `(${category})`,
        authorName: "x",
        date: "2026-06-12T00:00:00Z",
        breaking: false,
        issueRefs: [],
        prRefs: [],
      },
      category,
      audience: "public",
      confidence: 1,
      reason: "test",
    };
  }

  test("bumps from previous tag (major)", () => {
    const result = suggestNextVersion([makeChange("breaking")], {
      config: DEFAULT_CONFIG,
      previous: { major: 1, minor: 2, patch: 3 },
    });
    expect(result.bump).toBe("major");
    expect(result.version).toBe("2.0.0");
    expect(result.tag).toBe("v2.0.0");
    expect(result.initialRelease).toBe(false);
  });

  test("bumps from previous tag (minor)", () => {
    const result = suggestNextVersion([makeChange("features")], {
      config: DEFAULT_CONFIG,
      previous: { major: 1, minor: 2, patch: 3 },
    });
    expect(result.version).toBe("1.3.0");
    expect(result.tag).toBe("v1.3.0");
  });

  test("bumps from previous tag (patch)", () => {
    const result = suggestNextVersion([makeChange("fixes")], {
      config: DEFAULT_CONFIG,
      previous: { major: 1, minor: 2, patch: 3 },
    });
    expect(result.version).toBe("1.2.4");
  });

  test("uses initial version when no previous tag and no changes", () => {
    const result = suggestNextVersion([], {
      config: DEFAULT_CONFIG,
    });
    expect(result.version).toBe("0.1.0");
    expect(result.tag).toBe("v0.1.0");
    expect(result.initialRelease).toBe(true);
  });

  test("initial version with breaking respects allowZeroMajorBreakingAsMinor at 0.x", () => {
    const config: RsConfig = {
      ...DEFAULT_CONFIG,
      semver: { ...DEFAULT_CONFIG.semver, allowZeroMajorBreakingAsMinor: true },
    };
    const result = suggestNextVersion([makeChange("breaking")], {
      config,
      previous: { major: 0, minor: 1, patch: 0 },
    });
    expect(result.bump).toBe("minor");
    // 0.1.0 + minor → 0.2.0
    expect(result.version).toBe("0.2.0");
  });

  test("no-op when no classified changes", () => {
    const result = suggestNextVersion([], {
      config: DEFAULT_CONFIG,
      previous: { major: 1, minor: 2, patch: 3 },
    });
    expect(result.bump).toBe("none");
    expect(result.version).toBe("1.2.3");
  });

  test("honors custom versionPrefix", () => {
    const config: RsConfig = {
      ...DEFAULT_CONFIG,
      versionPrefix: "release/",
    };
    const result = suggestNextVersion([makeChange("features")], {
      config,
      previous: { major: 1, minor: 2, patch: 3 },
    });
    expect(result.tag).toBe("release/1.3.0");
  });

  test("uses custom initialVersion override", () => {
    const result = suggestNextVersion([], {
      config: DEFAULT_CONFIG,
      initialVersion: { major: 2, minor: 0, patch: 0 },
    });
    expect(result.version).toBe("2.0.0");
    expect(result.initialRelease).toBe(true);
  });

  test("clears prerelease by default", () => {
    const result = suggestNextVersion([makeChange("features")], {
      config: DEFAULT_CONFIG,
      previous: { major: 1, minor: 0, patch: 0, prerelease: "alpha.1" },
    });
    expect(result.version).toBe("1.1.0");
    expect(result.version).not.toMatch(/-/u);
  });

  test("preserves prerelease when clearPrereleaseOnBump=false", () => {
    const result = suggestNextVersion([makeChange("fixes")], {
      config: DEFAULT_CONFIG,
      previous: { major: 1, minor: 0, patch: 0, prerelease: "rc.1" },
      clearPrereleaseOnBump: false,
    });
    expect(result.version).toBe("1.0.1-rc.1");
  });

  test("default initial version matches DEFAULT_INITIAL_VERSION", () => {
    expect(DEFAULT_INITIAL_VERSION).toEqual({ major: 0, minor: 1, patch: 0 });
  });
});

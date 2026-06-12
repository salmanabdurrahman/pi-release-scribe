/** Schema tests verify default merge behavior and validation errors. */

import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, validateAndMergeConfig } from "../src/config/schema";

describe("validateAndMergeConfig - defaults", () => {
  test("returns full defaults for empty object", () => {
    expect(validateAndMergeConfig({}, "test")).toEqual(DEFAULT_CONFIG);
  });

  test("returns full defaults for undefined-valued keys", () => {
    const merged = validateAndMergeConfig(
      {
        enabled: undefined,
        tagPattern: undefined,
        semver: undefined,
        output: undefined,
      },
      "test",
    );
    expect(merged).toEqual(DEFAULT_CONFIG);
  });
});

describe("validateAndMergeConfig - user overrides", () => {
  test("preserves top-level overrides", () => {
    const merged = validateAndMergeConfig(
      {
        enabled: false,
        tagPattern: "release-*",
        versionPrefix: "rel-",
        defaultAudience: "client",
        defaultFormat: "slack",
        changelogPath: "docs/CHANGELOG.md",
        includeScopes: ["api", "cli"],
        excludeScopes: ["internal"],
        hideCategories: ["maintenance"],
        collapseMaintenance: false,
        linkCommits: false,
        linkPullRequests: false,
      },
      "test",
    );
    expect(merged.enabled).toBe(false);
    expect(merged.tagPattern).toBe("release-*");
    expect(merged.versionPrefix).toBe("rel-");
    expect(merged.defaultAudience).toBe("client");
    expect(merged.defaultFormat).toBe("slack");
    expect(merged.changelogPath).toBe("docs/CHANGELOG.md");
    expect(merged.includeScopes).toEqual(["api", "cli"]);
    expect(merged.excludeScopes).toEqual(["internal"]);
    expect(merged.hideCategories).toEqual(["maintenance"]);
    expect(merged.collapseMaintenance).toBe(false);
    expect(merged.linkCommits).toBe(false);
    expect(merged.linkPullRequests).toBe(false);
  });

  test("merges nested groups with defaults", () => {
    const merged = validateAndMergeConfig({ output: { maxCommits: 10 } }, "test");
    expect(merged.output.maxCommits).toBe(10);
    expect(merged.output.maxCommitBodyChars).toBe(DEFAULT_CONFIG.output.maxCommitBodyChars);
    expect(merged.output.maxContextChars).toBe(DEFAULT_CONFIG.output.maxContextChars);
  });

  test("merges semver group overrides", () => {
    const merged = validateAndMergeConfig(
      {
        semver: {
          allowZeroMajorBreakingAsMinor: true,
          depsAsPatch: false,
          securityAsPatch: false,
        },
      },
      "test",
    );
    expect(merged.semver.allowZeroMajorBreakingAsMinor).toBe(true);
    expect(merged.semver.depsAsPatch).toBe(false);
    expect(merged.semver.securityAsPatch).toBe(false);
  });
});

describe("validateAndMergeConfig - rejections", () => {
  test("rejects non-object input", () => {
    expect(() => validateAndMergeConfig("nope", "x")).toThrow("expected object");
    expect(() => validateAndMergeConfig(null, "x")).toThrow("expected object");
    expect(() => validateAndMergeConfig([], "x")).toThrow("expected object");
  });

  test("rejects missing nested object", () => {
    expect(() => validateAndMergeConfig({ semver: null }, "x")).toThrow("expected object");
    expect(() => validateAndMergeConfig({ output: "big" }, "x")).toThrow("expected object");
  });

  test("rejects non-boolean flag", () => {
    expect(() => validateAndMergeConfig({ enabled: "yes" }, "x")).toThrow("expected boolean");
    expect(() => validateAndMergeConfig({ safety: { requireConfirmBeforeTag: 1 } }, "x")).toThrow(
      "expected boolean",
    );
  });

  test("rejects empty string", () => {
    expect(() => validateAndMergeConfig({ tagPattern: "" }, "x")).toThrow("non-empty string");
    expect(() => validateAndMergeConfig({ versionPrefix: "" }, "x")).toThrow("non-empty string");
  });

  test("rejects unknown audience or format", () => {
    expect(() => validateAndMergeConfig({ defaultAudience: "marketing" }, "x")).toThrow(
      "expected one of",
    );
    expect(() => validateAndMergeConfig({ defaultFormat: "html" }, "x")).toThrow("expected one of");
  });

  test("rejects non-positive integers", () => {
    expect(() => validateAndMergeConfig({ output: { maxCommits: 0 } }, "x")).toThrow(
      "expected positive integer",
    );
    expect(() => validateAndMergeConfig({ output: { maxCommits: -3 } }, "x")).toThrow(
      "expected positive integer",
    );
    expect(() => validateAndMergeConfig({ output: { maxCommits: 1.5 } }, "x")).toThrow(
      "expected positive integer",
    );
  });

  test("rejects array with empty string or non-string entries", () => {
    expect(() => validateAndMergeConfig({ includeScopes: ["", "a"] }, "x")).toThrow(
      "non-empty string array",
    );
    expect(() => validateAndMergeConfig({ includeScopes: [1, "a"] }, "x")).toThrow(
      "non-empty string array",
    );
  });
});

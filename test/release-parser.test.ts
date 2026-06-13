/**
 * Tests for the Conventional Commit parser.
 *
 * Covers the deterministic header parser, the BREAKING CHANGE
 * footer detector, and the known-types helper. The parser is the
 * single source of truth for "is this commit conventional?" so the
 * classifier and the renderer never have to re-parse the subject.
 */

import { describe, expect, test } from "bun:test";
import {
  hasBreakingFooter,
  isKnownConventionalType,
  KNOWN_CONVENTIONAL_TYPES,
  parseConventionalCommit,
} from "../src/release/parser";

describe("parseConventionalCommit", () => {
  test("parses standard `feat: subject`", () => {
    const parsed = parseConventionalCommit({ subject: "feat: add login endpoint" });
    expect(parsed.conventional).toBe(true);
    expect(parsed.type).toBe("feat");
    expect(parsed.scope).toBeUndefined();
    expect(parsed.subject).toBe("add login endpoint");
    expect(parsed.breaking).toBe(false);
    expect(parsed.raw).toBe("feat: add login endpoint");
  });

  test("parses scoped `feat(api): subject`", () => {
    const parsed = parseConventionalCommit({ subject: "feat(api): add login endpoint" });
    expect(parsed.conventional).toBe(true);
    expect(parsed.type).toBe("feat");
    expect(parsed.scope).toBe("api");
    expect(parsed.subject).toBe("add login endpoint");
  });

  test("parses breaking `feat!:`", () => {
    const parsed = parseConventionalCommit({ subject: "feat!: change auth flow" });
    expect(parsed.conventional).toBe(true);
    expect(parsed.type).toBe("feat");
    expect(parsed.breaking).toBe(true);
    expect(parsed.subject).toBe("change auth flow");
  });

  test("parses breaking `fix(api)!:`", () => {
    const parsed = parseConventionalCommit({ subject: "fix(api)!: remove legacy endpoint" });
    expect(parsed.type).toBe("fix");
    expect(parsed.scope).toBe("api");
    expect(parsed.breaking).toBe(true);
    expect(parsed.subject).toBe("remove legacy endpoint");
  });

  test("detects BREAKING CHANGE footer", () => {
    const parsed = parseConventionalCommit({
      subject: "feat: refactor auth",
      body: "Some context.\n\nBREAKING CHANGE: tokens now expire after 1h.",
    });
    expect(parsed.type).toBe("feat");
    expect(parsed.breaking).toBe(true);
  });

  test("detects BREAKING-CHANGE footer (hyphen variant)", () => {
    const parsed = parseConventionalCommit({
      subject: "fix: bump minimum version",
      body: "BREAKING-CHANGE: requires Node 20+",
    });
    expect(parsed.breaking).toBe(true);
  });

  test("does not flag unrelated footer text", () => {
    const parsed = parseConventionalCommit({
      subject: "feat: thing",
      body: "BREAKINGly: this is not a footer",
    });
    expect(parsed.breaking).toBe(false);
  });

  test("returns breaking=true when both bang and footer are present", () => {
    const parsed = parseConventionalCommit({
      subject: "feat!: refactor",
      body: "BREAKING CHANGE: stuff",
    });
    expect(parsed.breaking).toBe(true);
  });

  test("returns conventional=false for free-text commits", () => {
    const parsed = parseConventionalCommit({ subject: "Updated the readme" });
    expect(parsed.conventional).toBe(false);
    expect(parsed.type).toBeUndefined();
    expect(parsed.scope).toBeUndefined();
    expect(parsed.subject).toBe("Updated the readme");
    expect(parsed.breaking).toBe(false);
  });

  test("returns conventional=false for unknown type without colon", () => {
    const parsed = parseConventionalCommit({ subject: "wip add login" });
    expect(parsed.conventional).toBe(false);
    expect(parsed.subject).toBe("wip add login");
  });

  test("extracts scope containing slashes and dashes", () => {
    const parsed = parseConventionalCommit({ subject: "feat(api/v2-auth): add rate limit" });
    expect(parsed.type).toBe("feat");
    expect(parsed.scope).toBe("api/v2-auth");
    expect(parsed.subject).toBe("add rate limit");
  });

  test("handles empty subject after colon", () => {
    const parsed = parseConventionalCommit({ subject: "chore:" });
    expect(parsed.conventional).toBe(true);
    expect(parsed.type).toBe("chore");
    expect(parsed.subject).toBe("");
  });

  test("preserves case in raw, lower-cases type", () => {
    const parsed = parseConventionalCommit({ subject: "FEAT: thing" });
    expect(parsed.conventional).toBe(true);
    expect(parsed.type).toBe("feat");
  });

  test("handles empty body without throwing", () => {
    const parsed = parseConventionalCommit({ subject: "feat: thing", body: "" });
    expect(parsed.breaking).toBe(false);
  });

  test("handles undefined body", () => {
    const parsed = parseConventionalCommit({ subject: "feat: thing" });
    expect(parsed.breaking).toBe(false);
  });

  test("treats empty scope as no scope", () => {
    const parsed = parseConventionalCommit({ subject: "feat(): thing" });
    // `()` has zero chars inside the parens, so the scope regex doesn't match.
    // The full header still does not match because the optional `()` is greedy.
    expect(parsed.scope).toBeUndefined();
  });
});

describe("hasBreakingFooter", () => {
  test("returns true for BREAKING CHANGE: footer", () => {
    expect(hasBreakingFooter("BREAKING CHANGE: tokens expire")).toBe(true);
  });

  test("returns true for BREAKING-CHANGE: footer", () => {
    expect(hasBreakingFooter("BREAKING-CHANGE: tokens expire")).toBe(true);
  });

  test("returns true on multi-line body", () => {
    expect(hasBreakingFooter("Some context.\n\nBREAKING CHANGE: new error format")).toBe(true);
  });

  test("returns false for empty body", () => {
    expect(hasBreakingFooter("")).toBe(false);
  });

  test("returns false for similar but not matching text", () => {
    expect(hasBreakingFooter("This is a breakingly important fix")).toBe(false);
  });

  test("handles CRLF line endings", () => {
    expect(hasBreakingFooter("line1\r\nBREAKING CHANGE: x\r\n")).toBe(true);
  });
});

describe("isKnownConventionalType", () => {
  test("accepts the canonical Conventional Commit types", () => {
    for (const type of [
      "feat",
      "fix",
      "perf",
      "security",
      "docs",
      "refactor",
      "test",
      "chore",
      "ci",
      "build",
      "deps",
    ]) {
      expect(isKnownConventionalType(type)).toBe(true);
    }
  });

  test("is case-insensitive", () => {
    expect(isKnownConventionalType("FEAT")).toBe(true);
    expect(isKnownConventionalType("Chore")).toBe(true);
  });

  test("rejects unknown types", () => {
    expect(isKnownConventionalType("wip")).toBe(false);
    expect(isKnownConventionalType("typo")).toBe(false);
  });

  test("rejects undefined", () => {
    expect(isKnownConventionalType(undefined)).toBe(false);
  });
});

describe("KNOWN_CONVENTIONAL_TYPES", () => {
  test("matches the conventional-commits mapping table", () => {
    const expected = new Set([
      "feat",
      "fix",
      "perf",
      "security",
      "docs",
      "refactor",
      "test",
      "chore",
      "ci",
      "build",
      "deps",
    ]);
    for (const type of expected) {
      expect(KNOWN_CONVENTIONAL_TYPES.has(type)).toBe(true);
    }
    expect(KNOWN_CONVENTIONAL_TYPES.size).toBe(expected.size);
  });
});

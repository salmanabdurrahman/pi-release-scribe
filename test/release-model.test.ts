/**
 * Tests for the release model types and conversion helpers.
 *
 * Defines the canonical data model and the `toReleaseCommit` helper
 * that lifts a raw `GitCommit` into the enriched shape. These tests
 * pin the contract so downstream modules (classifier, renderer, tools)
 * can rely on the fields and the conversion semantics.
 */

import { describe, expect, test } from "bun:test";
import type { GitCommit } from "../src/git/commits";
import {
  type ClassifiedChange,
  emptyReleaseDraft,
  type PublishResult,
  type ReleaseDraft,
  type ReleaseDraftItem,
  type ReleaseDraftSection,
  toReleaseCommit,
} from "../src/release/model";

function sampleGitCommit(overrides: Partial<GitCommit> = {}): GitCommit {
  return {
    sha: "1234567890abcdef1234567890abcdef12345678",
    shortSha: "1234567",
    subject: "feat(api): add login",
    body: "Implements the login endpoint.",
    authorName: "Scribe Tester",
    authorEmail: "tester@example.com",
    date: "2026-06-12T00:00:00Z",
    issueRefs: ["#1"],
    prRefs: ["#42"],
    isMergeCommit: false,
    isSquashCommit: false,
    ...overrides,
  };
}

describe("toReleaseCommit", () => {
  test("lifts all git fields and applies enrichment", () => {
    const release = toReleaseCommit(sampleGitCommit(), {
      type: "feat",
      scope: "api",
      breaking: false,
    });
    expect(release.sha).toBe("1234567890abcdef1234567890abcdef12345678");
    expect(release.shortSha).toBe("1234567");
    expect(release.subject).toBe("feat(api): add login");
    expect(release.body).toBe("Implements the login endpoint.");
    expect(release.authorName).toBe("Scribe Tester");
    expect(release.authorEmail).toBe("tester@example.com");
    expect(release.date).toBe("2026-06-12T00:00:00Z");
    expect(release.issueRefs).toEqual(["#1"]);
    expect(release.prRefs).toEqual(["#42"]);
    expect(release.type).toBe("feat");
    expect(release.scope).toBe("api");
    expect(release.breaking).toBe(false);
  });

  test("merges prRefs + issueRefs into refs when not overridden", () => {
    const release = toReleaseCommit(sampleGitCommit(), {
      type: "feat",
      breaking: false,
    });
    expect(release.refs).toEqual(["#42", "#1"]);
  });

  test("uses explicit refs when provided", () => {
    const release = toReleaseCommit(sampleGitCommit(), {
      type: "feat",
      breaking: false,
      refs: ["#99"],
    });
    expect(release.refs).toEqual(["#99"]);
  });

  test("omits refs entirely when neither override nor git refs exist", () => {
    const release = toReleaseCommit(sampleGitCommit({ issueRefs: [], prRefs: [] }), {
      breaking: false,
    });
    expect(release.refs).toBeUndefined();
  });

  test("propagates breaking flag from enrichment", () => {
    const release = toReleaseCommit(sampleGitCommit(), {
      type: "fix",
      breaking: true,
    });
    expect(release.breaking).toBe(true);
  });

  test("drops the body field when the git commit has none", () => {
    const release = toReleaseCommit(sampleGitCommit({ body: undefined }), {
      breaking: false,
    });
    expect(release.body).toBeUndefined();
  });
});

describe("emptyReleaseDraft", () => {
  test("returns a fully populated draft with empty collections", () => {
    const draft: ReleaseDraft = emptyReleaseDraft({
      version: "v0.1.0",
      targetRef: "HEAD",
      generatedAt: "2026-06-12T00:00:00Z",
      suggestedBump: "minor",
    });
    expect(draft.version).toBe("v0.1.0");
    expect(draft.previousTag).toBeUndefined();
    expect(draft.targetRef).toBe("HEAD");
    expect(draft.generatedAt).toBe("2026-06-12T00:00:00Z");
    expect(draft.suggestedBump).toBe("minor");
    expect(draft.title).toBe("");
    expect(draft.summary).toBe("");
    expect(draft.sections).toEqual([]);
    expect(draft.breakingChanges).toEqual([]);
    expect(draft.migrationNotes).toEqual([]);
    expect(draft.knownIssues).toEqual([]);
    expect(draft.contributors).toEqual([]);
    expect(draft.markdown).toBe("");
  });

  test("preserves optional previousTag when provided", () => {
    const draft = emptyReleaseDraft({
      version: "v1.0.0",
      previousTag: "v0.9.0",
      targetRef: "HEAD",
      generatedAt: "2026-06-12T00:00:00Z",
      suggestedBump: "minor",
    });
    expect(draft.previousTag).toBe("v0.9.0");
  });
});

describe("model type contracts", () => {
  test("ClassifiedChange shape matches the release data model", () => {
    const change: ClassifiedChange = {
      commit: toReleaseCommit(sampleGitCommit(), { breaking: false }),
      category: "features",
      audience: "public",
      confidence: 1,
      reason: "conventional type 'feat'",
    };
    expect(change.category).toBe("features");
    expect(change.audience).toBe("public");
    expect(change.confidence).toBe(1);
  });

  test("ReleaseDraftSection items carry text, commits, refs", () => {
    const item: ReleaseDraftItem = {
      text: "Added login endpoint",
      commits: ["1234567"],
      prRefs: ["#42"],
      issueRefs: ["#1"],
    };
    const section: ReleaseDraftSection = { heading: "New Features", items: [item] };
    expect(section.items[0]?.text).toBe("Added login endpoint");
    expect(section.items[0]?.commits).toEqual(["1234567"]);
  });

  test("PublishResult shape matches the release data model", () => {
    const result: PublishResult = {
      provider: "github",
      owner: "octocat",
      repo: "hello",
      tag: "v1.0.0",
      draft: true,
      prerelease: false,
      created: true,
      updated: false,
    };
    expect(result.provider).toBe("github");
    expect(result.draft).toBe(true);
  });
});

/**
 * Release model types for release-scribe.
 *
 * Fase 5.1 establishes the canonical data model that downstream modules
 * (classifier, renderer, tools, LLM prompt builder) share. The shapes here
 * match the PRD §13 "Data model release" definitions, with a small
 * extension: a {@link ReleaseDraftItem} helper is split out so the
 * renderer can build items without re-declaring the field set.
 *
 * The git-level commit shape (`GitCommit` in `src/git/commits.ts`) stays
 * separate on purpose: it is the raw `git log` output, while the types
 * declared here are the enriched, classification-ready shapes that flow
 * from the classifier into the renderer. The {@link toReleaseCommit}
 * helper performs the conversion in one place so the two surfaces never
 * drift silently.
 *
 * PRD §13 types defined in this module:
 *   - {@link ReleaseCommit}
 *   - {@link ClassifiedChange}
 *   - {@link ReleaseDraft} (and {@link ReleaseDraftSection}, {@link ReleaseDraftItem})
 *   - {@link PublishResult}
 *
 * Helper types:
 *   - {@link ReleaseCategory}
 *   - {@link ChangeAudience}
 *   - {@link SemverBump}
 *   - `ParsedConventionalCommit` (defined in `./parser.ts`, re-exported
 *     by `./types.ts` for ergonomic single-import use).
 */

import type { GitCommit } from "../git/commits.ts";
import type { ChangeAudience, ReleaseCategory, SemverBump } from "./types.ts";

export type { ChangeAudience, ReleaseCategory, SemverBump } from "./types.ts";

/** Full release commit (PRD §13) with classifier metadata. */
export interface ReleaseCommit {
  sha: string;
  shortSha: string;
  subject: string;
  body?: string;
  authorName: string;
  authorEmail?: string;
  date: string;
  /** Combined PR + issue refs for renderer convenience. */
  refs?: string[];
  /** Conventional commit type, when the parser could extract it. */
  type?: string;
  /** Conventional commit scope, when present. */
  scope?: string;
  /** True when the commit declares a breaking change (`!` or footer). */
  breaking: boolean;
  issueRefs: string[];
  prRefs: string[];
}

/** A release commit paired with classification metadata (PRD §13). */
export interface ClassifiedChange {
  commit: ReleaseCommit;
  category: ReleaseCategory;
  audience: ChangeAudience;
  /** Confidence score in `[0, 1]`. */
  confidence: number;
  /** Short human-readable reason explaining the classification. */
  reason: string;
}

/** A single item rendered under a release-notes section (PRD §13). */
export interface ReleaseDraftItem {
  text: string;
  commits: string[];
  prRefs?: string[];
  issueRefs?: string[];
}

/** A section in the release notes (PRD §13). */
export interface ReleaseDraftSection {
  heading: string;
  items: ReleaseDraftItem[];
}

/** Full structured release draft (PRD §13). */
export interface ReleaseDraft {
  version: string;
  previousTag?: string;
  targetRef: string;
  generatedAt: string;
  suggestedBump: SemverBump;
  title: string;
  summary: string;
  sections: ReleaseDraftSection[];
  breakingChanges: string[];
  migrationNotes: string[];
  knownIssues: string[];
  contributors: string[];
  compareUrl?: string;
  markdown: string;
}

/** Result of attempting to publish a GitHub Release (PRD §13). */
export interface PublishResult {
  provider: "github";
  owner: string;
  repo: string;
  tag: string;
  draft: boolean;
  prerelease: boolean;
  releaseUrl?: string;
  created: boolean;
  updated: boolean;
}

/** Extra fields attached to a `GitCommit` to produce a `ReleaseCommit`. */
export interface CommitEnrichment {
  /** Conventional commit type extracted by the parser, when present. */
  type?: string;
  /** Conventional commit scope extracted by the parser, when present. */
  scope?: string;
  /** True when the commit declares a breaking change. */
  breaking: boolean;
  /** Override refs; defaults to `prRefs + issueRefs`. */
  refs?: string[];
}

/**
 * Convert a raw `GitCommit` into the PRD-aligned `ReleaseCommit` shape.
 *
 * The helper is pure and intentionally narrow: it does not classify the
 * commit, only lifts the git fields into the enriched shape. The
 * classifier is responsible for setting `type`, `scope`, and `breaking`
 * based on the parsed Conventional Commit.
 */
export function toReleaseCommit(commit: GitCommit, enrichment: CommitEnrichment): ReleaseCommit {
  const refs = enrichment.refs ?? dedupeRefs([...commit.prRefs, ...commit.issueRefs]);
  return {
    sha: commit.sha,
    shortSha: commit.shortSha,
    subject: commit.subject,
    body: commit.body,
    authorName: commit.authorName,
    authorEmail: commit.authorEmail,
    date: commit.date,
    issueRefs: [...commit.issueRefs],
    prRefs: [...commit.prRefs],
    type: enrichment.type,
    scope: enrichment.scope,
    breaking: enrichment.breaking,
    refs: refs.length > 0 ? refs : undefined,
  };
}

/** Build an empty `ReleaseDraft` with sensible defaults. */
export function emptyReleaseDraft(input: {
  version: string;
  previousTag?: string;
  targetRef: string;
  generatedAt: string;
  suggestedBump: SemverBump;
}): ReleaseDraft {
  return {
    version: input.version,
    previousTag: input.previousTag,
    targetRef: input.targetRef,
    generatedAt: input.generatedAt,
    suggestedBump: input.suggestedBump,
    title: "",
    summary: "",
    sections: [],
    breakingChanges: [],
    migrationNotes: [],
    knownIssues: [],
    contributors: [],
    markdown: "",
  };
}

function dedupeRefs(refs: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ref of refs) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    out.push(ref);
  }
  return out;
}

/**
 * Fallback commit classifier for release-scribe.
 *
 * Fase 5.3 turns a parsed commit (Conventional Commit or free-form text)
 * into a `ClassifiedChange` with a category, audience, confidence, and
 * reason. The classifier combines three signals in priority order:
 *
 *   1. Breaking-change flag → category "breaking" wins over anything else.
 *   2. Conventional Commit type (when the parser recognized the header).
 *   3. Keyword fallback heuristic (PRD §14 "Fallback heuristic" list).
 *
 * Audience assignment follows the project's safety stance: changes
 * whose category is in `hideCategories` (e.g. `tests` by default) get
 * `audience: "hidden"` so the renderer can drop them from public
 * release notes. Conventional commits with a known type default to
 * `public`; keyword matches default to `public`; everything else is
 * `internal` to make the unknown commit visible only in detailed views.
 *
 * The classifier is pure and side-effect free. Callers feed it a parsed
 * Conventional Commit and a `GitCommit`, and it returns a
 * `ClassifiedChange` that downstream modules (renderer, prompt builder)
 * can consume directly.
 */

import type { RsConfig } from "../config/schema.ts";
import type { GitCommit } from "../git/commits.ts";
import { type ClassifiedChange, type ReleaseCommit, toReleaseCommit } from "./model.ts";
import { hasBreakingFooter, isKnownConventionalType, parseConventionalCommit } from "./parser.ts";
import type { ChangeAudience, ReleaseCategory } from "./types.ts";

/** Result of the classifier entry point. */
export interface ClassifyOptions {
  /** Project config (audience rules, hidden categories, semver prefs). */
  config: RsConfig;
  /** Optional pre-parsed Conventional Commit. Skips the parser call. */
  parsed?: ReturnType<typeof parseConventionalCommit>;
}

/**
 * Classify a single `GitCommit` into a `ClassifiedChange`.
 *
 * The function is the canonical entry point used by tools, commands, and
 * the prompt builder. It always returns a `ClassifiedChange` — the caller
 * never has to special-case "could not classify" because the default
 * category is `"other"` with `audience: "internal"`.
 */
export function classifyCommit(commit: GitCommit, options: ClassifyOptions): ClassifiedChange {
  const parsed = options.parsed ?? parseConventionalCommit(commit);
  const enriched: ReleaseCommit = toReleaseCommit(commit, {
    type: parsed.type,
    scope: parsed.scope,
    breaking: parsed.breaking,
  });

  const decision = decideCategoryAndAudience(parsed, commit, options.config);
  return {
    commit: enriched,
    category: decision.category,
    audience: decision.audience,
    confidence: decision.confidence,
    reason: decision.reason,
  };
}

/** Classify a batch of commits in stable order. */
export function classifyCommits(
  commits: GitCommit[],
  options: ClassifyOptions,
): ClassifiedChange[] {
  return commits.map((commit) => classifyCommit(commit, options));
}

/** Internal decision shape used by {@link decideCategoryAndAudience}. */
interface ClassificationDecision {
  category: ReleaseCategory;
  audience: ChangeAudience;
  confidence: number;
  reason: string;
}

const CONVENTIONAL_TYPE_TO_CATEGORY: Record<string, ReleaseCategory> = {
  feat: "features",
  fix: "fixes",
  perf: "performance",
  security: "security",
  docs: "docs",
  refactor: "refactors",
  test: "tests",
  chore: "maintenance",
  ci: "maintenance",
  build: "maintenance",
  deps: "dependencies",
};

/**
 * Per-category keyword lists for the fallback heuristic. Each entry
 * maps to the category it should trigger. The lists intentionally
 * overlap with the Conventional Commit types so the fallback produces
 * the same category for common English commit subjects.
 */
const KEYWORD_RULES: ReadonlyArray<{ category: ReleaseCategory; keywords: readonly string[] }> = [
  {
    category: "features",
    keywords: [
      "add ",
      "added ",
      "adding ",
      "adds ",
      "implement",
      "introduce",
      "introduced",
      "support for",
    ],
  },
  {
    category: "fixes",
    keywords: [
      "fix",
      "fixed ",
      "fixes ",
      "fixing ",
      "bug",
      "resolve",
      "resolved ",
      "patched ",
      "patch ",
    ],
  },
  {
    category: "security",
    keywords: ["security", "auth", "token", "xss", "csrf", "secret", "secrets", "vulnerab", "cve-"],
  },
  {
    category: "performance",
    keywords: ["speed", "perf", "optimi", "fast", "faster", "latency", "throughput", "cache"],
  },
  {
    category: "docs",
    keywords: ["readme", "doc", "docs", "documentation", "comment", "comments", "jsdoc"],
  },
  {
    category: "tests",
    keywords: ["test", "tests ", "spec", "coverage", "snapshot"],
  },
  {
    category: "dependencies",
    keywords: ["deps", "dependency", "dependencies", "upgrade", "upgraded ", "bump", "bumped "],
  },
  {
    category: "maintenance",
    keywords: ["chore", "tidy", "cleanup", "housekeep", "format", "lint"],
  },
  {
    category: "refactors",
    keywords: [
      "refactor",
      "restructure",
      "rewrite",
      "reorganize",
      "split",
      "merge module",
      "extract",
    ],
  },
];

/** Subject used for keyword matching (subject + first body line). */
function buildSearchText(parsed: ReturnType<typeof parseConventionalCommit>): string {
  const lines = [parsed.raw, parsed.subject].filter((line) => line.length > 0);
  return lines.join("\n").toLowerCase();
}

function decideCategoryAndAudience(
  parsed: ReturnType<typeof parseConventionalCommit>,
  commit: GitCommit,
  config: RsConfig,
): ClassificationDecision {
  // 1. Breaking changes always win. Even a `chore:` commit with a
  //    BREAKING CHANGE: footer should surface under "breaking" so the
  //    semver suggester and the renderer pick it up.
  if (parsed.breaking) {
    return {
      category: "breaking",
      audience: "public",
      confidence: 1,
      reason: hasBreakingFooter(commit.body ?? "")
        ? "BREAKING CHANGE footer detected"
        : "bang marker (!) detected after conventional type",
    };
  }

  // 2. Conventional Commit with a known type maps to a category.
  if (parsed.conventional && isKnownConventionalType(parsed.type)) {
    const category = CONVENTIONAL_TYPE_TO_CATEGORY[parsed.type as string];
    if (category) {
      return {
        category,
        audience: audienceForCategory(category, config),
        confidence: 1,
        reason: `conventional type '${parsed.type}'`,
      };
    }
  }

  // 3. Conventional Commit with an unknown type → fall through to
  //    keyword matching so `wip: add login` still gets a sensible label.
  const search = buildSearchText(parsed);
  for (const rule of KEYWORD_RULES) {
    for (const keyword of rule.keywords) {
      if (search.includes(keyword)) {
        return {
          category: rule.category,
          audience: audienceForCategory(rule.category, config),
          confidence: 0.7,
          reason: `keyword '${keyword.trim()}' matched`,
        };
      }
    }
  }

  // 4. No match → category "other", audience "internal" so the change is
  //    visible in detailed views but does not pollute the public notes.
  return {
    category: "other",
    audience: "internal",
    confidence: 0.4,
    reason: "no conventional type or keyword match",
  };
}

/** Map a category to the configured audience (hidden when in `hideCategories`). */
function audienceForCategory(category: ReleaseCategory, config: RsConfig): ChangeAudience {
  if (config.hideCategories.includes(category)) return "hidden";
  return "public";
}

/**
 * Convenience helper used by the semver suggester and tests to map a
 * category to its base semver effect, ignoring breaking-change escalation.
 */
export function baseSemverEffectForCategory(category: ReleaseCategory): "minor" | "patch" | "none" {
  switch (category) {
    case "features":
      return "minor";
    case "fixes":
    case "performance":
    case "security":
    case "dependencies":
      return "patch";
    case "docs":
    case "refactors":
    case "tests":
    case "maintenance":
    case "other":
    case "breaking":
      return "none";
    default:
      return "none";
  }
}

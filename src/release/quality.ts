import type { ClassifiedChange } from "./model.ts";

export interface ReleaseQualityScore {
  score: number;
  warnings: string[];
  counts: {
    total: number;
    breaking: number;
    breakingWithoutMigration: number;
    lowConfidence: number;
    unclassified: number;
  };
}

export function scoreReleaseQuality(input: {
  changes: readonly ClassifiedChange[];
  migrationNotes?: readonly string[];
  latestTag?: string;
  dirty?: boolean;
  shallow?: boolean;
}): ReleaseQualityScore {
  const warnings: string[] = [];
  let score = 100;
  const breaking = input.changes.filter(
    (change) => change.commit.breaking || change.category === "breaking",
  );
  const lowConfidence = input.changes.filter((change) => change.confidence < 0.5);
  const unclassified = input.changes.filter((change) => change.category === "other");
  const hasMigration = (input.migrationNotes?.length ?? 0) > 0;
  const breakingWithoutMigration = hasMigration ? 0 : breaking.length;

  if (!input.latestTag) {
    warnings.push("No previous release tag detected; verify initial-release range manually.");
    score -= 10;
  }
  if (input.dirty) {
    warnings.push("Working tree is dirty; release output may include uncommitted changes.");
    score -= 15;
  }
  if (input.shallow) {
    warnings.push("Repository appears shallow; fetch tags/history with fetch-depth: 0.");
    score -= 20;
  }
  if (breakingWithoutMigration > 0) {
    warnings.push("Breaking changes found without migration notes.");
    score -= Math.min(30, breakingWithoutMigration * 10);
  }
  if (lowConfidence.length > 0) {
    warnings.push("Some commits have low classification confidence; review categories manually.");
    score -= Math.min(20, lowConfidence.length * 5);
  }
  if (unclassified.length > 3) {
    warnings.push("Many commits are unclassified; consider conventional commit subjects.");
    score -= Math.min(20, unclassified.length * 3);
  }

  return {
    score: Math.max(0, Math.min(100, score)),
    warnings,
    counts: {
      total: input.changes.length,
      breaking: breaking.length,
      breakingWithoutMigration,
      lowConfidence: lowConfidence.length,
      unclassified: unclassified.length,
    },
  };
}

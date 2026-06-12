/**
 * Release notes template system for release-scribe.
 *
 * Fase 6.1 introduces the audience/format template registry. A
 * `Template` is the only object the renderer (fase 6.2), the context
 * builder (fase 6.3), and the prompt builder (fase 6.4) need to
 * understand. Switching audience or format never requires touching the
 * git or classification layers — they consume the same
 * `ClassifiedChange[]` and produce different output shapes.
 *
 * The registry is composed in two steps so each audience and format can
 * be described once and combined at lookup time:
 *
 *   1. Start from a {@link BASE_TEMPLATE} that holds the safe defaults
 *      (developer/markdown style).
 *   2. Apply an audience override (developer/client/internal/executive).
 *   3. Apply a format override (markdown/github/keep-a-changelog/slack/json).
 *
 * The composition order matters: format-level overrides win over
 * audience-level ones, and any field an override does not specify is
 * inherited from the previous layer. This keeps the override tables
 * small and focused on the differences rather than the full template.
 *
 * The `Template` shape intentionally encodes audience/format-specific
 * decisions in plain boolean/string fields rather than executable
 * callbacks. Callers (renderer, prompt) read the fields to decide what
 * to render. This keeps the template module dependency-free and easy to
 * snapshot-test.
 */

import type { Audience, OutputFormat } from "../config/schema.ts";

/** Sections that can appear in a release-notes document. */
export type TemplateSection =
  | "highlights"
  | "breaking"
  | "features"
  | "fixes"
  | "performance"
  | "security"
  | "refactors"
  | "docs"
  | "tests"
  | "maintenance"
  | "dependencies"
  | "migration"
  | "contributors"
  | "knownIssues"
  | "checklist";

/** How commit, PR, and issue references should be rendered. */
export type LinkStrategy = "full" | "short" | "none";

/** Markdown heading style. */
export type HeadingStyle = "atx" | "setext";

/** A resolved release-notes template. */
export interface Template {
  audience: Audience;
  format: OutputFormat;
  /** Ordered list of sections to render. */
  sectionOrder: TemplateSection[];
  /** Heading text used per section (defaults to a sensible title-case). */
  headings: Partial<Record<TemplateSection, string>>;
  /** Combine multiple small items into a single bullet (client-friendly). */
  combineSmallItems: boolean;
  /** Drop low-impact maintenance bullets (chore/ci) when true. */
  dropLowImpactMaintenance: boolean;
  /** Render the Highlights block (one-line summary) before the sections. */
  renderHighlights: boolean;
  /** Render a Migration Notes block. */
  renderMigration: boolean;
  /** Render a Contributors list. */
  renderContributors: boolean;
  /** Render a Known Issues block. */
  renderKnownIssues: boolean;
  /** Render a release checklist (typical for GitHub Release drafts). */
  renderChecklist: boolean;
  /** Render the compare URL at the top. */
  renderCompareUrl: boolean;
  /** Render a dedicated Breaking Changes block. */
  renderBreaking: boolean;
  /** Render a leading `# vX.Y.Z` title block. */
  renderTitleBlock: boolean;
  /** How commit, PR, and issue references should be rendered. */
  linkStrategy: LinkStrategy;
  /** Markdown heading style. */
  headingStyle: HeadingStyle;
  /** Maximum bullet text length; longer bullets are trimmed with an ellipsis. */
  maxBulletLength: number;
  /** When true, the renderer should emit pure JSON, not markdown. */
  jsonOnly: boolean;
}

/**
 * Default headings used when an audience/format override does not
 * override the heading for a section. The renderer falls back to a
 * derived title-case heading when even this lookup misses.
 */
const DEFAULT_HEADINGS: Record<TemplateSection, string> = {
  highlights: "Highlights",
  breaking: "Breaking Changes",
  features: "New Features",
  fixes: "Fixes",
  performance: "Performance",
  security: "Security",
  refactors: "Refactors",
  docs: "Documentation",
  tests: "Tests",
  maintenance: "Maintenance",
  dependencies: "Dependencies",
  migration: "Migration Notes",
  contributors: "Contributors",
  knownIssues: "Known Issues",
  checklist: "Release Checklist",
};

/** Base template — the safe default for `developer` + `markdown`. */
export const BASE_TEMPLATE: Template = {
  audience: "developer",
  format: "markdown",
  sectionOrder: [
    "highlights",
    "breaking",
    "features",
    "fixes",
    "performance",
    "security",
    "refactors",
    "docs",
    "tests",
    "maintenance",
    "dependencies",
    "migration",
    "contributors",
    "knownIssues",
    "checklist",
  ],
  headings: { ...DEFAULT_HEADINGS },
  combineSmallItems: false,
  dropLowImpactMaintenance: false,
  renderHighlights: true,
  renderMigration: true,
  renderContributors: true,
  renderKnownIssues: true,
  renderChecklist: false,
  renderCompareUrl: false,
  renderBreaking: true,
  renderTitleBlock: true,
  linkStrategy: "full",
  headingStyle: "atx",
  maxBulletLength: 200,
  jsonOnly: false,
};

/**
 * Per-audience overrides. Each entry only specifies the fields it wants
 * to change from the base template.
 */
const AUDIENCE_OVERRIDES: Record<Audience, Partial<Template>> = {
  developer: {
    // Same as base — explicit entry for documentation.
  },
  client: {
    sectionOrder: [
      "highlights",
      "features",
      "fixes",
      "security",
      "performance",
      "migration",
      "contributors",
    ],
    headings: {
      highlights: "What changed for you",
      features: "What's new",
      fixes: "What's fixed",
      security: "Security & trust",
      performance: "Faster / smoother",
      migration: "What to do",
      contributors: "Thanks",
    },
    combineSmallItems: true,
    dropLowImpactMaintenance: true,
    renderMigration: true,
    renderContributors: true,
    renderKnownIssues: false,
    renderBreaking: true,
    renderTitleBlock: false,
    linkStrategy: "none",
    maxBulletLength: 160,
  },
  internal: {
    sectionOrder: [
      "highlights",
      "breaking",
      "features",
      "fixes",
      "performance",
      "security",
      "refactors",
      "docs",
      "tests",
      "maintenance",
      "dependencies",
      "migration",
      "contributors",
      "knownIssues",
    ],
    headings: { ...DEFAULT_HEADINGS },
    renderHighlights: true,
    renderMigration: true,
    renderContributors: true,
    renderKnownIssues: true,
    renderChecklist: false,
    renderBreaking: true,
    renderTitleBlock: true,
    linkStrategy: "short",
    maxBulletLength: 240,
  },
  executive: {
    sectionOrder: ["highlights", "breaking", "features", "fixes", "security", "migration"],
    headings: {
      highlights: "At a glance",
      breaking: "What changed for the business",
      features: "New capabilities",
      fixes: "Resolved issues",
      security: "Trust posture",
      migration: "Action required",
    },
    combineSmallItems: true,
    dropLowImpactMaintenance: true,
    renderMigration: true,
    renderContributors: false,
    renderKnownIssues: false,
    renderBreaking: true,
    renderTitleBlock: false,
    linkStrategy: "none",
    maxBulletLength: 120,
  },
};

/** Per-format overrides. Applied after the audience override. */
const FORMAT_OVERRIDES: Record<OutputFormat, Partial<Template>> = {
  markdown: {
    // Base is already markdown-friendly.
  },
  github: {
    renderChecklist: true,
    renderCompareUrl: true,
    renderTitleBlock: true,
    headings: {
      ...DEFAULT_HEADINGS,
      checklist: "Release checklist",
    },
  },
  "keep-a-changelog": {
    sectionOrder: [
      "breaking",
      "features",
      "fixes",
      "performance",
      "security",
      "refactors",
      "maintenance",
      "dependencies",
      "migration",
      "contributors",
      "knownIssues",
    ],
    headings: {
      ...DEFAULT_HEADINGS,
      breaking: "Changed",
      features: "Added",
      fixes: "Fixed",
      performance: "Performance",
      security: "Security",
      refactors: "Changed",
      maintenance: "Changed",
      dependencies: "Dependencies",
      migration: "Migration Notes",
      contributors: "Contributors",
      knownIssues: "Known Issues",
    },
    renderChecklist: false,
    renderTitleBlock: false,
    linkStrategy: "full",
  },
  slack: {
    sectionOrder: ["highlights", "breaking", "features", "fixes", "security", "migration"],
    headings: {
      highlights: ":rocket: Highlights",
      breaking: ":warning: Breaking changes",
      features: ":sparkles: New features",
      fixes: ":bug: Fixes",
      security: ":lock: Security",
      migration: ":memo: Migration",
    },
    combineSmallItems: true,
    dropLowImpactMaintenance: true,
    renderHighlights: true,
    renderMigration: true,
    renderContributors: false,
    renderKnownIssues: false,
    renderChecklist: false,
    renderCompareUrl: false,
    renderBreaking: true,
    renderTitleBlock: false,
    linkStrategy: "none",
    headingStyle: "atx",
    maxBulletLength: 160,
  },
  json: {
    sectionOrder: [],
    headings: {},
    combineSmallItems: false,
    dropLowImpactMaintenance: false,
    renderHighlights: false,
    renderMigration: false,
    renderContributors: false,
    renderKnownIssues: false,
    renderChecklist: false,
    renderCompareUrl: false,
    renderBreaking: false,
    renderTitleBlock: false,
    linkStrategy: "none",
    headingStyle: "atx",
    maxBulletLength: 240,
    jsonOnly: true,
  },
};

/**
 * Resolve the template for the given audience/format combination.
 *
 * Composition order: BASE → audience → format. Format overrides win so
 * a `slack` template can override the `client` audience's
 * `renderContributors` preference. The returned object is fresh — callers
 * may mutate it without affecting future lookups.
 */
export function getTemplate(audience: Audience, format: OutputFormat): Template {
  const merged: Template = {
    ...BASE_TEMPLATE,
    sectionOrder: [...BASE_TEMPLATE.sectionOrder],
    headings: { ...BASE_TEMPLATE.headings },
    audience,
    format,
  };
  const audienceOverride = AUDIENCE_OVERRIDES[audience];
  applyOverride(merged, audienceOverride);
  const formatOverride = FORMAT_OVERRIDES[format];
  applyOverride(merged, formatOverride);
  // Re-apply the audience/format on top of any override that cleared them.
  merged.audience = audience;
  merged.format = format;
  return merged;
}

/** Apply a partial override on top of a base template, in place. */
function applyOverride(target: Template, override: Partial<Template> | undefined): void {
  if (!override) return;
  for (const key of Object.keys(override) as Array<keyof Template>) {
    const value = override[key];
    if (value === undefined) continue;
    if (key === "headings" && value) {
      target.headings = {
        ...target.headings,
        ...(value as Partial<Record<TemplateSection, string>>),
      };
      continue;
    }
    // Cast through `unknown` is safe: keys are constrained by the Template type.
    (target as unknown as Record<keyof Template, unknown>)[key] = value;
  }
}

/**
 * Return the resolved heading text for a section. Falls back to the
 * shared default heading table when the template does not override it.
 */
export function resolveHeading(template: Template, section: TemplateSection): string {
  return template.headings[section] ?? DEFAULT_HEADINGS[section];
}

/** List every audience supported by the template system. */
export function listAudiences(): Audience[] {
  return ["developer", "client", "internal", "executive"];
}

/** List every output format supported by the template system. */
export function listFormats(): OutputFormat[] {
  return ["markdown", "github", "keep-a-changelog", "slack", "json"];
}

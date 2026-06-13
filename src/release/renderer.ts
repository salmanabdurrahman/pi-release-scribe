/**
 * Release notes renderer for release-scribe.
 *
 * Fase 6.2 turns a list of `ClassifiedChange` plus a {@link Template} into
 * the PRD §13 `ReleaseDraft` shape: a structured payload (sections,
 * breaking changes, migration notes, contributors, markdown) that the
 * draft command (fase 7.1) and the assistant panel (fase 7.3) can show
 * without re-running git.
 *
 * The renderer is pure and side-effect free. It does not read config
 * directly — the caller passes the relevant `RsConfig` fields through
 * {@link RenderOptions}. This keeps the renderer trivial to test and
 * usable from CI scripts that may not have a config file on disk.
 *
 * Behaviour per template field
 * ----------------------------
 * - `sectionOrder` controls the order in which sections appear in the
 *   markdown output. The renderer only emits sections that have at
 *   least one item to show, so empty sections never clutter the output.
 * - `combineSmallItems` collapses items in a section into a single
 *   bullet when the section has more than one item and every item is
 *   shorter than `maxBulletLength`. This is the client-friendly mode.
 * - `dropLowImpactMaintenance` removes chore/ci items from maintenance
 *   sections when the category itself is in `hideCategories` or the
 *   commit is purely an internal cleanup.
 * - `linkStrategy` decides how commit / PR / issue references are
 *   rendered. `full` uses markdown links, `short` shows the short SHA
 *   or PR number inline, `none` omits references entirely.
 * - `renderChecklist` adds a "Release checklist" section used by GitHub
 *   Release drafts.
 *
 * The renderer never throws. Invalid input (e.g. unknown section in
 * `sectionOrder`) is ignored so callers can experiment with new section
 * names without breaking the output.
 */

import type { RsConfig } from "../config/schema.ts";
import type {
  ClassifiedChange,
  ReleaseDraft,
  ReleaseDraftItem,
  ReleaseDraftSection,
} from "./model.ts";
import { buildPackageChangelogSections, type PackageReleaseGroup } from "./monorepo.ts";
import {
  getTemplate,
  type LinkStrategy,
  resolveHeading,
  type Template,
  type TemplateSection,
} from "./templates.ts";
import type { SemverBump } from "./types.ts";

/** Options accepted by {@link renderDraft}. */
export interface RenderOptions {
  /** Target version (with the configured prefix already applied). */
  version: string;
  /** Previous tag, when the release is not the initial one. */
  previousTag?: string;
  /** Target ref (branch, tag, or commit) for the draft. */
  targetRef: string;
  /** ISO timestamp at which the draft was generated. */
  generatedAt: string;
  /** Suggested semver bump (drives UI hints, not section rendering). */
  suggestedBump: SemverBump;
  /** Compare URL for the release (GitHub compare link). */
  compareUrl?: string;
  /** Optional migration notes the caller wants to surface. */
  migrationNotes?: string[];
  /** Optional known issues the caller wants to surface. */
  knownIssues?: string[];
  /** When true, `audience: "hidden"` items are rendered into the draft. */
  includeHidden?: boolean;
  /** Project config — used for the `linkCommits` / `linkPullRequests` switches. */
  config: RsConfig;
  /** Base remote URL for link generation (e.g. `https://github.com/owner/repo`). */
  remoteBaseUrl?: string;
  /** Optional monorepo package groups appended as package-scoped changelog sections. */
  packageGroups?: readonly PackageReleaseGroup[];
}

/**
 * Map a section back to a category bucket for grouping.
 */
function sectionToCategoryBuckets(section: TemplateSection): ClassifiedChange["category"][] {
  switch (section) {
    case "breaking":
      return ["breaking"];
    case "features":
      return ["features"];
    case "fixes":
      return ["fixes"];
    case "performance":
      return ["performance"];
    case "security":
      return ["security"];
    case "refactors":
      return ["refactors"];
    case "docs":
      return ["docs"];
    case "tests":
      return ["tests"];
    case "maintenance":
      return ["maintenance", "other"];
    case "dependencies":
      return ["dependencies"];
    default:
      return [];
  }
}

/** Filter changes that should appear in the draft. */
function filterChanges(
  changes: readonly ClassifiedChange[],
  template: Template,
  includeHidden: boolean,
): ClassifiedChange[] {
  const filtered: ClassifiedChange[] = [];
  for (const change of changes) {
    if (!includeHidden && change.audience === "hidden") continue;
    if (template.dropLowImpactMaintenance && isLowImpactMaintenance(change)) continue;
    filtered.push(change);
  }
  return filtered;
}

/** Return true when the change is a low-impact maintenance commit. */
function isLowImpactMaintenance(change: ClassifiedChange): boolean {
  if (change.category !== "maintenance") return false;
  const subject = change.commit.subject.toLowerCase();
  if (subject.startsWith("chore") || subject.startsWith("ci:")) return true;
  if (subject.includes("tidy") || subject.includes("formatting")) return true;
  return false;
}

/**
 * Render a structured `ReleaseDraft` from classified changes.
 *
 * The function never mutates the input. It returns a fully populated
 * `ReleaseDraft` whose `markdown` field is suitable for direct display
 * in the release panel and whose `sections` field is the canonical
 * structured payload for the assistant response.
 */
export function renderDraft(
  changes: readonly ClassifiedChange[],
  template: Template,
  options: RenderOptions,
): ReleaseDraft {
  const visible = filterChanges(changes, template, options.includeHidden === true);
  const grouped = groupChanges(visible, template);

  // Build structured sections in template order. We keep the structured
  // shape (`ReleaseDraftSection[]`) authoritative; markdown is derived
  // from it so the two surfaces can never drift.
  const sections = appendPackageSections(
    buildStructuredSections(grouped, template),
    options.packageGroups,
  );

  const draft: ReleaseDraft = {
    version: options.version,
    previousTag: options.previousTag,
    targetRef: options.targetRef,
    generatedAt: options.generatedAt,
    suggestedBump: options.suggestedBump,
    title: buildTitle(options.version, template),
    summary: buildSummary(grouped, template),
    sections,
    breakingChanges: extractBreakingChanges(grouped),
    migrationNotes: options.migrationNotes ?? [],
    knownIssues: options.knownIssues ?? [],
    contributors: collectContributors(visible),
    compareUrl: template.renderCompareUrl ? options.compareUrl : undefined,
    markdown: "",
  };

  draft.markdown = template.jsonOnly ? "" : renderMarkdown(draft, template, options);

  return draft;
}

/** Group filtered changes by template section, preserving section order. */
function groupChanges(
  changes: readonly ClassifiedChange[],
  template: Template,
): Map<TemplateSection, ClassifiedChange[]> {
  const grouped = new Map<TemplateSection, ClassifiedChange[]>();
  for (const section of template.sectionOrder) {
    const buckets = sectionToCategoryBuckets(section);
    if (buckets.length === 0) continue;
    const items = changes.filter((change) => buckets.includes(change.category));
    if (items.length > 0) {
      grouped.set(section, sortChanges(items));
    }
  }
  return grouped;
}

/** Sort changes by date desc, with breaking changes pinned to the top. */
function sortChanges(changes: ClassifiedChange[]): ClassifiedChange[] {
  return [...changes].sort((a, b) => {
    if (a.category === "breaking" && b.category !== "breaking") return -1;
    if (b.category === "breaking" && a.category !== "breaking") return 1;
    return b.commit.date.localeCompare(a.commit.date);
  });
}

/** Build the structured `ReleaseDraftSection[]` payload. */
function buildStructuredSections(
  grouped: Map<TemplateSection, ClassifiedChange[]>,
  template: Template,
): ReleaseDraft["sections"] {
  const sections: ReleaseDraft["sections"] = [];
  for (const section of template.sectionOrder) {
    const items = grouped.get(section);
    if (!items || items.length === 0) continue;
    sections.push({
      heading: resolveHeading(template, section),
      items: items.map((change) => toDraftItem(change, template)),
    });
  }
  return sections;
}

function appendPackageSections(
  sections: ReleaseDraftSection[],
  packageGroups: readonly PackageReleaseGroup[] | undefined,
): ReleaseDraftSection[] {
  if (!packageGroups || packageGroups.length === 0) return sections;
  return [...sections, ...buildPackageChangelogSections(packageGroups)];
}

/** Convert a single change into a `ReleaseDraftItem`. */
function toDraftItem(change: ClassifiedChange, template: Template): ReleaseDraftItem {
  const text = buildBulletText(change, template);
  const item: ReleaseDraftItem = {
    text,
    commits: [change.commit.shortSha],
  };
  const prs = collectPrRefs(change);
  if (prs.length > 0) item.prRefs = prs;
  const issues = collectIssueRefs(change);
  if (issues.length > 0) item.issueRefs = issues;
  return item;
}

/** Build the human-readable bullet text for a change. */
function buildBulletText(change: ClassifiedChange, template: Template): string {
  // Strip conventional prefix when audience is client/executive/slack.
  const stripPrefix = template.combineSmallItems;
  const subject = stripPrefix
    ? stripConventionalPrefix(change.commit.subject)
    : change.commit.subject;
  return trimBullet(subject, template.maxBulletLength);
}

/** Strip a conventional commit prefix (e.g. `feat(api): add login` → `add login`). */
function stripConventionalPrefix(subject: string): string {
  const match = /^[A-Za-z]+(?:\([^)]+\))?!?:\s*/u.exec(subject);
  if (!match) return subject;
  return subject.slice(match[0].length).trim();
}

/** Trim a bullet to `maxLength` characters, appending an ellipsis when needed. */
function trimBullet(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function collectPrRefs(change: ClassifiedChange): string[] {
  return change.commit.prRefs.map((ref) => ref.replace(/^#/, ""));
}

function collectIssueRefs(change: ClassifiedChange): string[] {
  return change.commit.issueRefs.map((ref) => ref.replace(/^#/, ""));
}

/** Collect unique contributor names from the visible changes. */
function collectContributors(changes: readonly ClassifiedChange[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const change of changes) {
    const name = change.commit.authorName.trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

/** Build a one-line title block. */
function buildTitle(version: string, template: Template): string {
  if (!template.renderTitleBlock) return version;
  return `Release ${version}`;
}

/** Build a short summary line for the Highlights block. */
function buildSummary(
  grouped: Map<TemplateSection, ClassifiedChange[]>,
  template: Template,
): string {
  if (!template.renderHighlights) return "";
  const counts: string[] = [];
  for (const section of template.sectionOrder) {
    const items = grouped.get(section);
    if (!items || items.length === 0) continue;
    counts.push(`${items.length} ${resolveHeading(template, section).toLowerCase()}`);
    if (counts.length >= 3) break;
  }
  if (counts.length === 0) return "No user-facing changes in this release.";
  return `Includes ${counts.join(", ")}.`;
}

/** Extract breaking-change summaries into the dedicated array. */
function extractBreakingChanges(grouped: Map<TemplateSection, ClassifiedChange[]>): string[] {
  const breaking = grouped.get("breaking") ?? [];
  return breaking.map((change) => formatBreakingLine(change));
}

/** Format a single breaking-change line. */
function formatBreakingLine(change: ClassifiedChange): string {
  const subject = stripConventionalPrefix(change.commit.subject);
  const suffix = change.commit.body ? extractBreakingFooter(change.commit.body) : "";
  return suffix ? `${subject} — ${suffix}` : subject;
}

/**
 * Extract the text following the `BREAKING CHANGE:` footer.
 * Returns the first non-empty footer or an empty string.
 */
function extractBreakingFooter(body: string): string {
  const lines = body.split(/\r?\n/u);
  for (const line of lines) {
    const match = /^BREAKING[ -]CHANGE:\s*(.+)$/u.exec(line.trim());
    if (match?.[1]) return match[1].trim();
  }
  return "";
}

/** Render the markdown body from the structured draft. */
function renderMarkdown(draft: ReleaseDraft, template: Template, options: RenderOptions): string {
  const parts: string[] = [];

  if (template.renderTitleBlock) {
    parts.push(`# ${draft.title}`);
    parts.push("");
  }

  if (template.renderCompareUrl && options.compareUrl) {
    parts.push(`Compare: ${options.compareUrl}`);
    parts.push("");
  }

  if (template.renderHighlights && draft.summary) {
    parts.push(`## ${resolveHeading(template, "highlights")}`);
    parts.push("");
    parts.push(`- ${draft.summary}`);
    parts.push("");
  }

  for (const section of draft.sections) {
    if (section.heading === resolveHeading(template, "highlights")) continue;
    parts.push(...renderSection(section, template, options));
  }

  if (template.renderMigration && draft.migrationNotes.length > 0) {
    parts.push(`## ${resolveHeading(template, "migration")}`);
    parts.push("");
    for (const note of draft.migrationNotes) {
      parts.push(`- ${note}`);
    }
    parts.push("");
  }

  if (template.renderContributors && draft.contributors.length > 0) {
    parts.push(`## ${resolveHeading(template, "contributors")}`);
    parts.push("");
    for (const name of draft.contributors) {
      parts.push(`- ${name}`);
    }
    parts.push("");
  }

  if (template.renderKnownIssues && draft.knownIssues.length > 0) {
    parts.push(`## ${resolveHeading(template, "knownIssues")}`);
    parts.push("");
    for (const issue of draft.knownIssues) {
      parts.push(`- ${issue}`);
    }
    parts.push("");
  }

  if (template.renderChecklist) {
    parts.push(`## ${resolveHeading(template, "checklist")}`);
    parts.push("");
    parts.push("- [ ] Review notes");
    parts.push("- [ ] Verify version/tag");
    parts.push("- [ ] Verify changelog");
    parts.push("- [ ] Publish release");
    parts.push("");
  }

  // Trim trailing blank lines so downstream tools do not flag a single
  // trailing newline as meaningful content.
  while (parts.length > 0 && parts[parts.length - 1] === "") {
    parts.pop();
  }
  return parts.join("\n");
}

/** Render one section's markdown block. */
function renderSection(
  section: ReleaseDraft["sections"][number],
  template: Template,
  options: RenderOptions,
): string[] {
  const out: string[] = [];
  out.push(`## ${section.heading}`);
  out.push("");
  if (template.combineSmallItems && section.items.length > 1) {
    const combined = section.items.map((item) => item.text.replace(/[.;]?$/u, "")).join("; ");
    out.push(`- ${combined}.`);
  } else {
    for (const item of section.items) {
      out.push(`- ${formatItemBullet(item, template, options)}`);
    }
  }
  out.push("");
  return out;
}

/** Format the trailing reference suffix for a single bullet. */
function formatItemBullet(
  item: ReleaseDraftItem,
  template: Template,
  options: RenderOptions,
): string {
  const refs = renderItemRefs(item, template, options);
  if (refs.length === 0) return item.text;
  return `${item.text} (${refs.join(", ")})`;
}

/** Build the trailing reference list for one item. */
function renderItemRefs(
  item: ReleaseDraftItem,
  template: Template,
  options: RenderOptions,
): string[] {
  if (template.linkStrategy === "none") return [];
  const refs: string[] = [];
  const base = options.remoteBaseUrl;
  for (const sha of item.commits) {
    refs.push(formatCommitRef(sha, template.linkStrategy, base, options.config.linkCommits));
  }
  if (template.linkStrategy === "full" && options.config.linkPullRequests) {
    for (const pr of item.prRefs ?? []) {
      refs.push(formatExternalRef("pull", pr, base));
    }
  }
  for (const issue of item.issueRefs ?? []) {
    if (template.linkStrategy === "full" && options.config.linkPullRequests) {
      refs.push(formatExternalRef("issues", issue, base));
    } else {
      refs.push(`#${issue}`);
    }
  }
  return refs.filter((ref) => ref.length > 0);
}

/** Format a single commit reference. */
function formatCommitRef(
  shortSha: string,
  strategy: LinkStrategy,
  base: string | undefined,
  linkCommits: boolean,
): string {
  if (strategy === "short") return shortSha;
  if (strategy === "full" && linkCommits && base) {
    return `[${shortSha}](${base}/commit/${shortSha})`;
  }
  return shortSha;
}

/** Format an external reference (PR or issue). */
function formatExternalRef(kind: "pull" | "issues", ref: string, base: string | undefined): string {
  if (!base) return `#${ref}`;
  return `[#${ref}](${base}/${kind}/${ref})`;
}

// ---------------------------------------------------------------------------
// Re-export selector helper for callers that do not want to import templates.
// ---------------------------------------------------------------------------

/** Render a draft with the default template for the audience/format pair. */
export function renderDraftFor(
  changes: readonly ClassifiedChange[],
  audience: RenderOptions["config"]["defaultAudience"],
  format: RenderOptions["config"]["defaultFormat"],
  options: RenderOptions,
): ReleaseDraft {
  const template = getTemplate(audience, format);
  return renderDraft(changes, template, options);
}

// Re-export the type so callers have a single import.
export type { LinkStrategy, Template } from "./templates.ts";

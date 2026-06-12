/**
 * Assistant prompt contract for release-scribe.
 *
 * Fase 6.4 produces the prompt text that the draft command (fase 7.1)
 * sends to the assistant via `sendUserMessage`. The prompt is the only
 * thing the assistant sees besides its own system prompt, so the
 * structure must be stable enough to snapshot-test and to evolve
 * without breaking the JSON marker contract.
 *
 * The PRD §22 prompt example is intentionally short. The real prompt
 * has more structure so the assistant can:
 *
 *   1. Understand the task and the safety rules (no-invention,
 *      hidden/internal handling, markdown-first, exact JSON markers).
 *   2. Apply the per-audience style rules from PRD §15.
 *   3. Apply the per-format rules (GitHub Release, Keep a Changelog,
 *      Slack, JSON).
 *   4. Consume the structured context emitted by
 *      {@link buildReleaseContext}.
 *   5. Return markdown followed by a JSON marker block matching the
 *      schema in PRD §22.
 *
 * The prompt is deterministic given the same inputs. Two runs of the
 * same release produce the same prompt text, which is the property the
 * snapshot tests assert.
 *
 * The prompt module does not import from `templates.ts` directly; the
 * audience/format style rules are inlined so a change in the template
 * registry cannot silently rewrite the prompt contract.
 */

import type { Audience, OutputFormat, RsConfig } from "../config/schema.ts";
import { DEFAULT_CLOSE_MARKER, DEFAULT_OPEN_MARKER } from "../util/json.ts";
import type { ReleaseContext } from "./context.ts";

/** Input for {@link buildDraftPrompt}. */
export interface BuildPromptInput {
  context: ReleaseContext;
  audience: Audience;
  format: OutputFormat;
  generatedAt: string;
  config: RsConfig;
}

/** Output of {@link buildDraftPrompt}. */
export interface DraftPrompt {
  text: string;
  /** Marker block that should appear at the end of the assistant response. */
  markerBlock: string;
}

/**
 * Build the deterministic draft prompt.
 *
 * The returned `text` is what `sendUserMessage` should forward to the
 * assistant. The `markerBlock` is duplicated separately so callers can
 * include it in tests, UI previews, or assistant-output validators
 * without re-deriving the markers.
 */
export function buildDraftPrompt(input: BuildPromptInput): DraftPrompt {
  const markerBlock = buildMarkerBlock();
  const text = [
    HEADER,
    "",
    SECTION_TASK,
    "",
    SECTION_RULES,
    "",
    SECTION_AUDIENCE(input.audience),
    "",
    SECTION_FORMAT(input.format),
    "",
    SECTION_OUTPUT(markerBlock),
    "",
    SECTION_CONTEXT(input.context),
    "",
  ].join("\n");
  return { text, markerBlock };
}

/** First line — role anchor. */
const HEADER = "# /release-scribe-draft";

const SECTION_TASK = [
  "## Task",
  "",
  "Write clear, human-readable release notes from the structured Git context below.",
  "Treat the context as the only source of truth for what changed.",
].join("\n");

const SECTION_RULES = [
  "## Rules",
  "",
  "- Do not invent features, fixes, or commits. If a piece of information is not in the context, omit it.",
  "- Do not include hidden or internal commits in the public release notes.",
  "- Output markdown first, then a single JSON marker block at the end. Nothing should follow the closing marker.",
  "- Use the audience and format style rules below; do not mix them.",
  "- The JSON in the marker block must be valid `JSON.parse`-able text.",
  "- Preserve the `version` and `suggestedBump` values from the context.",
].join("\n");

/** Build the per-audience style section from the PRD §15 rules. */
function SECTION_AUDIENCE(audience: Audience): string {
  const rules = AUDIENCE_RULES[audience];
  return [
    "## Audience",
    "",
    `Selected audience: \`${audience}\``,
    "",
    ...rules.map((rule) => `- ${rule}`),
  ].join("\n");
}

/** Build the per-format style section. */
function SECTION_FORMAT(format: OutputFormat): string {
  const rules = FORMAT_RULES[format];
  return [
    "## Format",
    "",
    `Selected format: \`${format}\``,
    "",
    ...rules.map((rule) => `- ${rule}`),
  ].join("\n");
}

/** Build the output section, including the marker block and the example schema. */
function SECTION_OUTPUT(markerBlock: string): string {
  return [
    "## Output",
    "",
    "1. Start with a markdown title (e.g. `# v1.3.0`).",
    "2. Render the release notes per the audience and format rules above.",
    "3. End the response with the exact JSON marker block shown below.",
    "4. Do not add any text after the closing marker.",
    "",
    "```text",
    markerBlock,
    "```",
  ].join("\n");
}

/** Build the context section embedding the structured payload. */
function SECTION_CONTEXT(context: ReleaseContext): string {
  const header = [
    "## Context",
    "",
    "The structured release context is below. The `meta.audience` and",
    "`meta.format` fields mirror the prompt inputs and should not be",
    "changed in the response.",
  ].join("\n");
  return `${header}\n\n\`\`\`json\n${context.text}\n\`\`\``;
}

/** Build the marker block. The opening/closing markers are stable across runs. */
function buildMarkerBlock(): string {
  const example: Record<string, unknown> = {
    version: "vX.Y.Z",
    suggestedBump: "major|minor|patch|none",
    title: "Release vX.Y.Z",
    summary: "One-line summary.",
    sections: [{ heading: "Highlights", items: ["First highlight", "Second highlight"] }],
    breakingChanges: [],
    migrationNotes: [],
    knownIssues: [],
    omittedCommits: [{ sha: "abc1234", reason: "internal only" }],
    confidence: 0.9,
  };
  return `${DEFAULT_OPEN_MARKER}\n${JSON.stringify(example, null, 2)}\n${DEFAULT_CLOSE_MARKER}`;
}

/** Per-audience style rules. Sourced from PRD §15. */
const AUDIENCE_RULES: Record<Audience, readonly string[]> = {
  developer: [
    "Include scope/module names when present (e.g. `feat(api): add login`).",
    "Reference commit short SHAs and PR/issue numbers when they appear in the context.",
    "Surface breaking changes and migration notes prominently.",
    "List known issues when the context provides any.",
  ],
  client: [
    "Avoid technical jargon (no commit hashes, scopes, or framework names).",
    "Group related small commits into outcome-oriented bullets.",
    "Drop chore/test/refactor commits unless they impact the user.",
    "Emphasize user-visible benefits (speed, stability, UX, security).",
  ],
  internal: [
    "May mention refactors, chores, and dependency bumps when relevant.",
    "Keep PR/issue references and commit short SHAs for traceability.",
    "Surface breaking changes and migration notes in their own sections.",
    "Prefer concrete details over generalities.",
  ],
  executive: [
    "Keep it short — outcomes only, no implementation details.",
    "Lead with a one-sentence summary of why the release matters.",
    "Use plain language; no commit hashes, scopes, or framework names.",
    "Only mention breaking changes if they require user/business action.",
  ],
};

/** Per-format style rules. Sourced from PRD §15/§22. */
const FORMAT_RULES: Record<OutputFormat, readonly string[]> = {
  markdown: [
    "Use ATX headings (`#`, `##`). One `#` for the version title, `##` for sections.",
    "Use `-` for unordered list bullets.",
    "Keep the document under a single H1 followed by H2 sections.",
  ],
  github: [
    "Markdown must render correctly on GitHub Releases (GitHub Flavored Markdown).",
    "Include a compare URL at the top when `meta.compareUrl` is present.",
    "Add a Release Checklist section with checkboxes for human review.",
    "Use `- [ ]` checkboxes for the checklist items.",
  ],
  "keep-a-changelog": [
    "Follow Keep a Changelog 1.1.0 conventions: `### Added`, `### Changed`, `### Fixed`, `### Removed`.",
    "Do not invent dates; the release date is provided by the publishing workflow.",
    "Reference the same version (`version` field) in the H3 heading.",
  ],
  slack: [
    "Use short, scannable bullets — Slack does not render multi-level headings.",
    "Prefix key bullets with `:emoji:` markers for visual scanning.",
    "Keep the whole response under 1500 characters when possible.",
  ],
  json: [
    "The response body should be the JSON marker block only — no prose.",
    "Keep the same field set as the markdown examples, with `sections[].items` strings.",
    "The `markdown` field of the JSON should hold the full release notes text.",
  ],
};

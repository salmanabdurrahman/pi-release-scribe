/**
 * `/release-scribe-panel` command and UI helpers for release-scribe.
 *
 * Provides the panel command that inspects the latest draft captured
 * by the `message_end` hook and displays it through the host UI's
 * `editor` hook when available, or as plain text when the host has no
 * UI.
 *
 * Behaviour:
 * - When a latest draft exists (from the in-memory store or local files),
 *   the panel shows the markdown text and the structured JSON summary.
 * - When the editor hook is available and `hasUI` is true, the panel
 *   opens the draft in the TUI editor.
 * - When only a queued request exists (assistant hasn't responded yet),
 *   the panel reports "Draft queued — waiting for assistant response."
 * - When no draft exists, the panel reports the absence and suggests
 *   running `/release-scribe-draft` first.
 *
 * The panel never modifies the store or writes files. It is a pure
 * read-only inspection command.
 */

import type { RsCommandContext } from "../commands/context.ts";
import {
  getLatestDraft,
  getLatestQueuedRequest,
  readLocalDraftJson,
  readLocalDraftMarkdown,
} from "../store/draftStore.ts";
import { extractMarkerJson } from "../util/json.ts";
import { setReleaseScribeStatus } from "./statusWidget.ts";

/** Minimal Pi host interface required by the panel command registrar. */
interface PanelCommandHost {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: RsCommandContext): Promise<void>;
    },
  ): void;
}

/** Register the release-scribe-panel command. */
export function registerPanelCommand(pi: PanelCommandHost): void {
  pi.registerCommand("release-scribe-panel", {
    description:
      "Show the latest release notes draft in the editor or as text. " +
      "Run `/release-scribe-draft` first to generate a draft.",
    handler: async (_args, ctx) => {
      // 1. Try in-memory store first (fastest path).
      let draft = getLatestDraft();

      // 2. Fall back to reading local files if in-memory is empty.
      if (!draft) {
        const identity = await tryGetRepoRoot(ctx.cwd);
        if (identity) {
          const markdown = await readLocalDraftMarkdown(identity);
          if (markdown) {
            const structuredFromFile = await readLocalDraftJson(identity);
            // Backward compat: older files may still contain marker JSON in markdown.
            const markerResult = structuredFromFile ? undefined : extractMarkerJson(markdown);
            const structured =
              structuredFromFile ?? (markerResult?.value as Record<string, unknown> | undefined);
            draft = {
              version: typeof structured?.version === "string" ? structured.version : "",
              targetRef: "",
              markdown,
              storedAt: new Date().toISOString(),
              audience: typeof structured?.audience === "string" ? structured.audience : "",
              format: typeof structured?.format === "string" ? structured.format : "",
              structured,
              parseWarning: markerResult !== undefined && markerResult.value === undefined,
            };
          }
        }
      }

      // 3. No draft at all — report absence.
      if (!draft) {
        const queued = getLatestQueuedRequest();
        if (queued) {
          setReleaseScribeStatus(ctx.ui, "drafting");
          ctx.ui.notify(
            [
              "release-scribe: draft queued",
              "",
              `version: ${queued.version}`,
              `range: ${queued.previousTag ?? "(initial)"}..${queued.targetRef}`,
              `audience: ${queued.audience}`,
              `format: ${queued.format}`,
              `queued at: ${queued.queuedAt}`,
              `delivered: ${queued.delivered ? "yes" : "pending"}`,
              "",
              "The assistant has not yet responded with release notes.",
              "Wait for the response, then run `/release-scribe-panel` again.",
            ].join("\n"),
            "info",
          );
        } else {
          setReleaseScribeStatus(ctx.ui, "ready");
          ctx.ui.notify(
            [
              "release-scribe: no draft available",
              "",
              "No draft exists yet. Run `/release-scribe-draft` to generate one,",
              "then wait for the assistant response and run this command again.",
            ].join("\n"),
            "info",
          );
        }
        return;
      }

      // 4. Draft exists — display it.
      setReleaseScribeStatus(ctx.ui, "ready");

      // Try the editor hook when UI is available.
      if (ctx.hasUI && typeof ctx.ui.editor === "function") {
        const editorContent = buildEditorContent(draft);
        await ctx.ui.editor("Release Notes Draft", editorContent);
        return;
      }

      // Fallback: print to notify.
      const lines = buildTextOutput(draft);
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}

/** Try to resolve the repo root from cwd. Best-effort, no throw. */
async function tryGetRepoRoot(cwd: string): Promise<string | undefined> {
  try {
    const { getRepoIdentity } = await import("../git/repo.ts");
    const identity = getRepoIdentity(cwd);
    return identity.isGitRepo ? identity.repoRoot : undefined;
  } catch {
    return undefined;
  }
}

/** Build editor content from the stored draft. */
function buildEditorContent(draft: NonNullable<ReturnType<typeof getLatestDraft>>): string {
  const parts: string[] = [];

  // Metadata header
  parts.push("<!-- release-scribe-panel");
  if (draft.version) parts.push(`  version: ${draft.version}`);
  if (draft.previousTag) parts.push(`  previous: ${draft.previousTag}`);
  parts.push(`  target: ${draft.targetRef}`);
  parts.push(`  audience: ${draft.audience}`);
  parts.push(`  format: ${draft.format}`);
  parts.push(`  stored at: ${draft.storedAt}`);
  if (draft.parseWarning) parts.push("  (structured JSON could not be parsed)");
  parts.push("-->");
  parts.push("");

  // Structured summary when available.
  if (draft.structured) {
    parts.push("## Structured Summary");
    parts.push("");
    const s = draft.structured;
    if (s.version) parts.push(`- Version: ${s.version}`);
    if (s.suggestedBump) parts.push(`- Bump: ${s.suggestedBump}`);
    if (s.title) parts.push(`- Title: ${s.title}`);
    if (s.summary) parts.push(`- Summary: ${s.summary}`);
    if (Array.isArray(s.breakingChanges) && s.breakingChanges.length > 0) {
      parts.push("- Breaking Changes:");
      for (const bc of s.breakingChanges) {
        parts.push(`  - ${String(bc)}`);
      }
    }
    if (Array.isArray(s.sections) && s.sections.length > 0) {
      parts.push(`- Sections: ${s.sections.length}`);
    }
    if (Array.isArray(s.contributors) && s.contributors.length > 0) {
      parts.push(`- Contributors: ${s.contributors.join(", ")}`);
    }
    if (typeof s.confidence === "number") {
      parts.push(`- Confidence: ${s.confidence}`);
    }
    parts.push("");
  }

  // Full markdown body.
  parts.push("## Release Notes");
  parts.push("");
  parts.push(draft.markdown);

  return parts.join("\n");
}

/** Build text output lines for non-UI mode. */
function buildTextOutput(draft: NonNullable<ReturnType<typeof getLatestDraft>>): string[] {
  const lines: string[] = ["release-scribe: draft panel", ""];

  if (draft.version) lines.push(`version: ${draft.version}`);
  if (draft.previousTag) lines.push(`previous: ${draft.previousTag}`);
  lines.push(`target: ${draft.targetRef}`);
  lines.push(`audience: ${draft.audience}`);
  lines.push(`format: ${draft.format}`);
  lines.push(`stored at: ${draft.storedAt}`);
  if (draft.parseWarning) {
    lines.push("(structured JSON could not be parsed)");
  }
  lines.push("");

  // Structured summary.
  if (draft.structured) {
    const s = draft.structured;
    if (s.version) lines.push(`version: ${s.version}`);
    if (s.suggestedBump) lines.push(`bump: ${s.suggestedBump}`);
    if (s.summary) lines.push(`summary: ${s.summary}`);
    if (Array.isArray(s.contributors) && s.contributors.length > 0) {
      lines.push(`contributors: ${(s.contributors as string[]).join(", ")}`);
    }
    lines.push("");
  }

  // Markdown body preview (bounded).
  lines.push("--- markdown ---");
  lines.push("");
  lines.push(
    draft.markdown.length > 10_000 ? `${draft.markdown.slice(0, 10_000)}...` : draft.markdown,
  );

  return lines;
}

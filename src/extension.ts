/**
 * Pi extension bootstrap for release-scribe.
 *
 * Registers the status command, the config command, the draft command,
 * the changelog command, the tag command, the publish command, the
 * panel command, the ci-help command, the message_end hook for
 * assistant response capture, and the LLM tool set. Additional
 * commands and lifecycle hooks can be added by future extensions of
 * this module.
 */

import { registerChangelogCommand } from "./commands/changelog.ts";
import { registerCiHelpCommand } from "./commands/ciHelp.ts";
import { registerConfigCommand } from "./commands/config.ts";
import type { RsCommandContext } from "./commands/context.ts";
import { registerDraftCommand } from "./commands/draft.ts";
import { registerPublishCommand } from "./commands/publish.ts";
import { registerStatusCommand } from "./commands/status.ts";
import { registerTagCommand } from "./commands/tag.ts";
import {
  getLatestQueuedRequest,
  markQueuedRequestDelivered,
  setLatestDraft,
  writeLocalDraftFiles,
} from "./store/draftStore.ts";
import { registerReleaseScribeTools } from "./tools/register.ts";
import { registerPanelCommand } from "./ui/releasePanel.ts";
import { extractMarkerJson } from "./util/json.ts";

/** Minimal Pi extension contract used by current implementation. */
interface ExtensionAPI {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: RsCommandContext): Promise<void>;
    },
  ): void;
  registerTool?(tool: unknown): void;
  sendUserMessage?(
    message: string,
    options?: { deliverAs?: "steer" | "followUp" },
  ): void | Promise<void>;
  /**
   * Register a lifecycle event hook. The only event consumed here is
   * `message_end`, which fires whenever the assistant produces a
   * complete response. We inspect the response for release-scribe JSON
   * markers and store the structured result so the release panel can
   * show it without re-queuing the prompt.
   */
  on?(event: string, handler: (payload: unknown) => void | Promise<void>): void;
}

/** Register Pi extension commands, tools, and lifecycle hooks. */
export default async function releaseScribeExtension(pi: ExtensionAPI): Promise<void> {
  // Status command
  registerStatusCommand(pi);

  // Config command
  registerConfigCommand(pi);

  // Draft command
  registerDraftCommand(pi);

  // Changelog command
  registerChangelogCommand(pi);

  // Tag command
  registerTagCommand(pi);

  // Publish command
  registerPublishCommand(pi);

  // CI help command
  registerCiHelpCommand(pi);

  // Panel command
  registerPanelCommand(pi);

  // LLM tools
  registerReleaseScribeTools(pi);

  // message_end hook for assistant response capture
  if (typeof pi.on === "function") {
    pi.on("message_end", async (payload: unknown) => {
      const response = payload as Record<string, unknown> | undefined;
      if (!response) return;

      // Extract the assistant's response text from the event payload.
      // The exact shape depends on the Pi host; we try several common
      // paths to stay compatible.
      const text = extractResponseText(response);
      if (!text || text.length === 0) return;

      // Only process responses that contain the release-scribe marker.
      if (!text.includes("<!-- pi-release-scribe-json -->")) return;

      // Parse the JSON marker block.
      const markerResult = extractMarkerJson<Record<string, unknown>>(text);
      const structured = markerResult?.value;
      const parseWarning = markerResult !== undefined && markerResult.value === undefined;

      const queued = getLatestQueuedRequest();
      const markdown = stripMarkerBlock(text);

      // Build a StoredDraft from the response.
      const stored = {
        version:
          typeof structured?.version === "string" ? structured.version : (queued?.version ?? ""),
        previousTag: queued?.previousTag,
        targetRef: queued?.targetRef ?? "HEAD",
        markdown,
        storedAt: new Date().toISOString(),
        generatedAt:
          typeof structured?.generatedAt === "string" ? structured.generatedAt : undefined,
        audience:
          typeof structured?.audience === "string" ? structured.audience : (queued?.audience ?? ""),
        format: typeof structured?.format === "string" ? structured.format : (queued?.format ?? ""),
        structured: structured ?? undefined,
        parseWarning,
      };

      setLatestDraft(stored);
      if (queued?.repoRoot) {
        await writeLocalDraftFiles({
          repoRoot: queued.repoRoot,
          markdown,
          structured: structured ?? undefined,
        });
      }
      markQueuedRequestDelivered();
    });
  }
}

/** Try to extract the assistant's text response from the event payload. */
function extractResponseText(payload: Record<string, unknown>): string | undefined {
  // Common shapes across Pi host versions:
  //   { text: "..." }
  //   { message: { content: "..." } }
  //   { content: "..." }
  //   { response: "..." }
  if (typeof payload.text === "string" && payload.text.length > 0) return payload.text;
  if (typeof payload.content === "string" && payload.content.length > 0) return payload.content;

  const message = payload.message as Record<string, unknown> | undefined;
  if (message && typeof message.content === "string" && message.content.length > 0) {
    return message.content;
  }

  const response = payload.response as Record<string, unknown> | undefined;
  if (response && typeof response.text === "string" && response.text.length > 0) {
    return response.text;
  }

  return undefined;
}

/** Strip the marker block from the markdown for clean display. */
function stripMarkerBlock(text: string): string {
  const openMarker = "<!-- pi-release-scribe-json -->";
  const closeMarker = "<!-- /pi-release-scribe-json -->";

  const openIndex = text.indexOf(openMarker);
  if (openIndex === -1) return text.trim();

  const closeIndex = text.indexOf(closeMarker, openIndex);
  if (closeIndex === -1) {
    // Opening marker without closing — strip from opening to end.
    return text.slice(0, openIndex).trim();
  }

  const before = text.slice(0, openIndex).trimEnd();
  const after = text.slice(closeIndex + closeMarker.length).trimStart();
  return `${before}\n${after}`.trim();
}

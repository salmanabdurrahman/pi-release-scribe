/**
 * Pi extension bootstrap for release-scribe.
 *
 * Fase 1.3 registers the minimal status command.
 * Fase 7.1 adds /release-scribe-draft.
 * Fase 7.2 adds message_end hook for assistant response capture.
 * Fase 7.3 adds /release-scribe-panel.
 * Fase 8 registers LLM tools using TypeBox schemas.
 * Fase 12.2 adds /release-scribe-ci-help command.
 * Lifecycle hooks and additional commands are added in later fases.
 */

import { registerChangelogCommand } from "./commands/changelog.ts";
import { registerCiHelpCommand } from "./commands/ciHelp.ts";
import { registerConfigCommand } from "./commands/config.ts";
import type { RsCommandContext } from "./commands/context.ts";
import { registerDraftCommand } from "./commands/draft.ts";
import { registerPublishCommand } from "./commands/publish.ts";
import { registerStatusCommand } from "./commands/status.ts";
import { registerTagCommand } from "./commands/tag.ts";
import { markQueuedRequestDelivered, setLatestDraft } from "./store/draftStore.ts";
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
   * Register a lifecycle event hook. The only event consumed in fase 7.2
   * is `message_end`, which fires whenever the assistant produces a
   * complete response. We inspect the response for release-scribe JSON
   * markers and store the structured result so the release panel
   * (fase 7.3) can show it without re-queuing the prompt.
   */
  on?(event: string, handler: (payload: unknown) => void | Promise<void>): void;
}

/** Register Pi extension commands, tools, and lifecycle hooks. */
export default async function releaseScribeExtension(pi: ExtensionAPI): Promise<void> {
  // Fase 1.3 / 2.3 — status command
  registerStatusCommand(pi);

  // Fase 2.2 — config command
  registerConfigCommand(pi);

  // Fase 7.1 — draft command
  registerDraftCommand(pi);

  // Fase 9.3 — changelog command
  registerChangelogCommand(pi);

  // Fase 10 — tag command
  registerTagCommand(pi);

  // Fase 11 — publish command
  registerPublishCommand(pi);

  // Fase 12.2 — ci-help command
  registerCiHelpCommand(pi);

  // Fase 7.3 — panel command
  registerPanelCommand(pi);

  // Fase 8 — LLM tools
  registerReleaseScribeTools(pi);

  // Fase 7.2 — message_end hook for assistant response capture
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

      // Build a StoredDraft from the response.
      const stored = {
        version: typeof structured?.version === "string" ? structured.version : "",
        targetRef: "HEAD",
        markdown: stripMarkerBlock(text),
        storedAt: new Date().toISOString(),
        audience: typeof structured?.audience === "string" ? structured.audience : "",
        format: typeof structured?.format === "string" ? structured.format : "",
        structured: structured ?? undefined,
        parseWarning,
      };

      setLatestDraft(stored);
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

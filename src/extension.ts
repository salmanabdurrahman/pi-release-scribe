/**
 * Pi extension bootstrap for release-scribe.
 *
 * Fase 1.3 registers the minimal status command. Lifecycle hooks, tools, and
 * additional commands are added in later fases.
 */

import { registerConfigCommand } from "./commands/config.ts";
import type { RsCommandContext } from "./commands/context.ts";
import { registerStatusCommand } from "./commands/status.ts";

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
  on?(event: string, handler: any): void;
}

/** Register Pi extension commands, tools, and lifecycle hooks. */
export default async function releaseScribeExtension(pi: ExtensionAPI): Promise<void> {
  registerStatusCommand(pi);
  registerConfigCommand(pi);
}

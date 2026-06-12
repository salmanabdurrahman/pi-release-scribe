/** Status command reports minimal release-scribe health for the current cwd. */

import { getGitRoot } from "../git/repo.ts";
import type { RsCommandContext } from "./context.ts";

/** Register the release-scribe-status command. */
export function registerStatusCommand(pi: {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: RsCommandContext): Promise<void>;
    },
  ): void;
}): void {
  pi.registerCommand("release-scribe-status", {
    description: "Show release-scribe status for the current working directory.",
    handler: async (_args, ctx) => {
      const cwd = ctx.cwd;
      const gitRoot = getGitRoot(cwd);
      const lines: string[] = [];
      let state: "ready" | "no-git" = "ready";

      if (!gitRoot) {
        state = "no-git";
        lines.push("release-scribe: no-git");
        lines.push("reason: current directory is not inside a git repository");
        lines.push(`cwd: ${cwd}`);
      } else {
        lines.push("release-scribe: ready");
        lines.push(`gitRoot: ${gitRoot}`);
        lines.push(`hasUI: ${ctx.hasUI === true}`);
      }

      ctx.ui.setStatus?.("release-scribe", `release-scribe: ${state}`);
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}

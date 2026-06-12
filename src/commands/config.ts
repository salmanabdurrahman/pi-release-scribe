/**
 * `/release-scribe-config` command shows the current config and optionally
 * creates the default config file in the repo-local `.pi/release-scribe.json`.
 *
 * Fase 2.2 keeps the command non-mutating by default. The `--create` flag
 * writes the default file only when it does not already exist, so accidental
 * invocation never clobbers a user's handcrafted config.
 */

import { ensureDefaultConfig, getConfigPath, loadConfig } from "../config/load.ts";
import type { RsConfig } from "../config/schema.ts";
import { getRepoIdentity } from "../git/repo.ts";
import { setReleaseScribeStatus } from "../ui/statusWidget.ts";
import type { RsCommandContext } from "./context.ts";

/** Minimal Pi host interface required by the config command registrar. */
interface ConfigCommandHost {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: RsCommandContext): Promise<void>;
    },
  ): void;
}

/** Register the release-scribe-config command. */
export function registerConfigCommand(pi: ConfigCommandHost): void {
  pi.registerCommand("release-scribe-config", {
    description: "Show or create release-scribe config for the current repo.",
    handler: async (args, ctx) => {
      const createRequested = args.includes("--create");
      const identity = getRepoIdentity(ctx.cwd);
      const configPath = getConfigPath(identity.repoRoot);

      if (!identity.isGitRepo) {
        setReleaseScribeStatus(ctx.ui, "no-git");
        ctx.ui.notify(
          [
            "release-scribe: no-git",
            "reason: current directory is not inside a git repository",
            `cwd: ${ctx.cwd}`,
            `configPath: ${configPath}`,
            "Run inside a git repository to manage release-scribe config.",
          ].join("\n"),
          "warning",
        );
        return;
      }

      let loaded: { config: RsConfig; created: boolean };
      try {
        if (createRequested) {
          loaded = await ensureDefaultConfig(identity.repoRoot);
        } else {
          const result = await loadConfig(identity.repoRoot);
          loaded = { config: result.config, created: !result.exists };
        }
      } catch (error) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(
          [
            "release-scribe: error",
            `reason: ${(error as Error).message}`,
            `configPath: ${configPath}`,
          ].join("\n"),
          "error",
        );
        return;
      }

      setReleaseScribeStatus(ctx.ui, loaded.config.enabled ? "ready" : "disabled");

      const config = loaded.config;
      const lines = [
        "release-scribe: config",
        `configPath: ${configPath}`,
        `enabled: ${config.enabled}`,
        `tagPattern: ${config.tagPattern}`,
        `versionPrefix: ${config.versionPrefix}`,
        `defaultAudience: ${config.defaultAudience}`,
        `defaultFormat: ${config.defaultFormat}`,
        `changelogPath: ${config.changelogPath}`,
        `includeScopes: ${formatList(config.includeScopes)}`,
        `excludeScopes: ${formatList(config.excludeScopes)}`,
        `hideCategories: ${formatList(config.hideCategories)}`,
        `collapseMaintenance: ${config.collapseMaintenance}`,
        `linkCommits: ${config.linkCommits}`,
        `linkPullRequests: ${config.linkPullRequests}`,
        `semver.allowZeroMajorBreakingAsMinor: ${config.semver.allowZeroMajorBreakingAsMinor}`,
        `semver.depsAsPatch: ${config.semver.depsAsPatch}`,
        `semver.securityAsPatch: ${config.semver.securityAsPatch}`,
        `git.requireCleanWorkingTreeForTag: ${config.git.requireCleanWorkingTreeForTag}`,
        `git.fetchTagsInCi: ${config.git.fetchTagsInCi}`,
        `git.allowDirtyChangelogOnly: ${config.git.allowDirtyChangelogOnly}`,
        `github.enabled: ${config.github.enabled}`,
        `github.draftByDefault: ${config.github.draftByDefault}`,
        `github.prereleasePatterns: ${formatList(config.github.prereleasePatterns)}`,
        `safety.requireConfirmBeforeFileWrite: ${config.safety.requireConfirmBeforeFileWrite}`,
        `safety.requireConfirmBeforeTag: ${config.safety.requireConfirmBeforeTag}`,
        `safety.requireConfirmBeforePush: ${config.safety.requireConfirmBeforePush}`,
        `safety.requireConfirmBeforePublish: ${config.safety.requireConfirmBeforePublish}`,
        `output.maxCommits: ${config.output.maxCommits}`,
        `output.maxCommitBodyChars: ${config.output.maxCommitBodyChars}`,
        `output.maxContextChars: ${config.output.maxContextChars}`,
      ];
      if (createRequested) {
        lines.push(
          loaded.created
            ? "result: created default config file"
            : "result: config already exists, kept existing",
        );
      } else {
        lines.push(
          loaded.created
            ? "result: config missing, previewing defaults (use --create to write)"
            : "result: loaded existing config",
        );
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}

function formatList(values: string[]): string {
  return values.length === 0 ? "<none>" : values.join(",");
}

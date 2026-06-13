/**
 * `/release-scribe-ci-help` command prints GitHub Actions and CI usage info.
 *
 * Exists so users can quickly see CI configuration examples without
 * opening the docs directory.
 */

import type { RsCommandContext } from "./context.ts";

/** Minimal Pi host interface required by the ci-help command. */
interface CiHelpCommandHost {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: RsCommandContext): Promise<void>;
    },
  ): void;
}

// GitHub Actions expression helper — avoids Biome's noTemplateCurlyInString.
const D = "$";

/** Register the release-scribe-ci-help command. */
export function registerCiHelpCommand(pi: CiHelpCommandHost): void {
  pi.registerCommand("release-scribe-ci-help", {
    description:
      "Print CI/CD usage examples for release-scribe. Shows GitHub Actions " +
      "workflow templates and release-scribe:ci script usage.",
    handler: async (_args, ctx) => {
      const help = [
        "release-scribe: CI/CD usage",
        "",
        "\u2550\u2550\u2550 Bundled CI script (recommended) \u2550\u2550\u2550",
        "",
        "  bun run release-scribe:ci -- --tag v1.3.0 --draft",
        "  bun run release-scribe:ci -- --tag v1.3.0 --draft --yes",
        "  bun run release-scribe:ci -- --tag v2.0.0 --publish --yes",
        "",
        "For full flag reference:",
        "  bun run release-scribe:ci -- --ci-help",
        "",
        "\u2550\u2550\u2550 GitHub Actions workflow \u2550\u2550\u2550",
        "",
        "Create .github/workflows/release-scribe.yml:",
        "",
        "```yaml",
        "name: Release Scribe",
        "",
        "on:",
        "  workflow_dispatch:",
        "    inputs:",
        "      tag:",
        '        description: "Release tag (e.g. v1.3.0)"',
        "        required: true",
        "      publish:",
        '        description: "Publish release"',
        "        required: false",
        '        default: "false"',
        "",
        "permissions:",
        "  contents: write",
        "",
        "jobs:",
        "  release:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "        with:",
        "          fetch-depth: 0",
        "      - uses: oven-sh/setup-bun@v2",
        "      - run: bun install --frozen-lockfile",
        "      - name: Create release draft",
        "        run: |",
        "          bun run release-scribe:ci -- \\",
        `            --tag "${D}{{ inputs.tag }}" \\`,
        "            --draft \\",
        "            --yes",
        "        env:",
        `          GITHUB_TOKEN: ${D}{{ secrets.GITHUB_TOKEN }}`,
        "```",
        "",
        "\u2550\u2550\u2550 Alternative: Pi print mode \u2550\u2550\u2550",
        "",
        '  pi -p "/release-scribe-draft --format github --ci"',
        "",
        "\u2550\u2550\u2550 Docs \u2550\u2550\u2550",
        "",
        "Full documentation:",
        "  docs/CI_GITHUB_ACTIONS.md",
        "  docs/CI_GITHUB_ACTIONS.md#troubleshooting",
      ].join("\n");

      ctx.ui.notify(help, "info");
    },
  });
}

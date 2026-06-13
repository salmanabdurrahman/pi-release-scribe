# Release and publish safety

This package publishes from GitHub Actions with npm trusted publishing/OIDC. Do not create long-lived npm publish tokens for CI.

## Maintainer gates before npm publish

Before creating a release tag, the maintainer must:

1. Verify all MVP acceptance criteria from `TODOS.md` Fase 16 are met.
2. Ensure public docs (`README.md`, `docs/PRIVACY_SECURITY.md`, `docs/CI_GITHUB_ACTIONS.md`) are accurate and reflect current behavior.
3. Confirm command names, flags, and tool names match the implementation.
4. Confirm safety claims match actual default behavior.
5. Run all local quality gates (see checklist below).
6. Verify npm pack dry-run output contains only intended files.

## Release checklist

Run these commands before creating the release tag:

```bash
bun run check
bun run pack:dry-run
bun run prepublish:audit
bun run smoke:release-flow
```

Verify the following manually:

- `npm pack --dry-run --ignore-scripts` output matches expected file whitelist
- No `.pi/`, `node_modules/`, `references/`, `test/`, or `scripts/` leaked into tarball
- `dist/index.ts` exists in the tarball
- `README.md`, `LICENSE`, `package.json`, `docs/PRIVACY_SECURITY.md`, `docs/CI_GITHUB_ACTIONS.md`, `docs/RELEASE.md` are included

Then create and push the release tag:

```bash
git tag v0.1.0
git push origin v0.1.0
```

The tag triggers `.github/workflows/publish.yml`.

## Trusted publisher setup

Configure package settings on npmjs.com:

- Publisher: GitHub Actions
- Repository: `salmanabdurrahman/pi-release-scribe`
- Workflow filename: `publish.yml`
- Allowed action: `npm publish`

This requires npm CLI `>=11.5.1`, Node `>=22.14.0`, and `id-token: write` in the publish workflow. Public packages from public repositories receive provenance automatically.

## Rollback / deprecate path

If a bad package is published, prefer deprecating the version instead of unpublishing once users may have installed it:

```bash
npm deprecate pi-release-scribe@0.1.0 "Deprecated: use newer fixed version"
```

Then publish a patch tag with the fix.

For unrecoverable issues (e.g., leaked secrets in published tarball):

1. Immediately deprecate all affected versions.
2. Contact npm support to unpublish if within the 72-hour window and no downstream dependents.
3. Rotate any exposed tokens or secrets.
4. Fix and publish a new version.

## Versioning

This package follows semver for its own releases:

- **Patch** — Bug fixes, documentation updates, dependency updates, non-breaking internal refactors.
- **Minor** — New features, new commands/tools, config additions that are backward-compatible.
- **Major** — Breaking changes to the extension API, command/tool interface, config schema, or behavior defaults.

## npm package contents

The published package includes:

```text
dist/          — Runtime source (TypeScript, compiled by Pi runtime at load)
README.md      — Public documentation
LICENSE        — MIT license
package.json   — Package manifest with Pi extension metadata
docs/          — Selected public documentation
  PRIVACY_SECURITY.md
  CI_GITHUB_ACTIONS.md
  RELEASE.md
```

Excluded from the package:

- `test/` — Test files and fixtures
- `scripts/` — Dev/build/smoke/ci scripts
- `references/` — Internal alignment references
- `.pi/` — Local runtime data
- `node_modules/` — Dependencies
- `.env*`, `*.pem`, `*.key`, `*.cert` — Secrets
- `bun.lock` — Package manager lockfile
- `tsconfig.json`, `biome.json` — Build/lint configuration

## Sources

- Bun GitHub Actions docs: <https://bun.com/docs/guides/runtime/cicd>
- npm trusted publishing docs: <https://docs.npmjs.com/trusted-publishers/>
- GitHub Actions workflow syntax: <https://docs.github.com/actions/using-workflows/workflow-syntax-for-github-actions>

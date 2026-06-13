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
7. Confirm dependency audit in this document matches current `package.json`.
8. Ensure CI workflow (`ci.yml`) and publish workflow (`publish.yml`) are up to date.

## Release checklist

Run these commands before creating the release tag:

```bash
bun run check
bun run smoke:release-flow
bun run pack:dry-run
bun run prepublish:audit
npm publish --dry-run --ignore-scripts
bun audit
npm view pi-release-scribe version
```

Expected `npm view` result before first publish: `E404 Not Found`.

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

## Dependency audit

Current dependency metadata for `pi-release-scribe@0.1.0`:

| Category     | Packages                                              |
| ------------ | ----------------------------------------------------- |
| Runtime deps | (none — MVP has zero runtime dependencies per PRD §7) |
| Dev deps     | `@biomejs/biome`, `@types/bun`                        |
| Peer deps    | `@earendil-works/pi-coding-agent`, `typebox`          |

### Audit rules

- **Runtime dependencies must be empty for MVP.** No heavy wrappers for Git/GitHub — all subprocess calls use fixed argv arrays through `src/util/exec.ts`.
- **Pi packages must be peer dependencies.** `@earendil-works/pi-coding-agent` and `typebox` are provided by the Pi runtime at load time.
- **Dev-only dependencies must not appear in runtime deps.** `@biomejs/biome` and `@types/bun` are build/lint/test only.
- The `prepublish:audit` script (`scripts/audit-npm-package.ts`) enforces these rules at publish time and fails if any violation is detected.

### Run audit locally

```bash
bun run prepublish:audit
```

### Latest local verification

Recorded during release candidate cleanup:

| Command                                  | Result                                         |
| ---------------------------------------- | ---------------------------------------------- |
| `bun run check`                          | pass                                           |
| `bun run smoke:release-flow`             | pass — 38 checks                               |
| `bun run pack:dry-run`                   | pass — 51 files, no internal artifacts         |
| `bun run prepublish:audit`               | pass — 51 files                                |
| `npm publish --dry-run --ignore-scripts` | pass                                           |
| `bun audit`                              | pass — no vulnerabilities                      |
| `npm view pi-release-scribe version`     | expected `E404 Not Found` before first publish |

The script:

1. Builds `dist/`.
2. Validates dependency metadata (runtime empty, peer deps present, dev deps not in runtime).
3. Runs `npm pack --dry-run --ignore-scripts --json`.
4. Rejects forbidden files (`.pi/`, `references/`, `scripts/`, `test/`, `tasks/`, `node_modules/`, excluded `docs/`, `.env*`, DB files, logs, tarballs).
5. Verifies required files (`dist/index.ts`, `README.md`, `LICENSE`, `package.json`, public docs).
6. Validates `module` and `pi.extensions` fields.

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

## CI workflows

The repository includes two GitHub Actions workflows:

### CI workflow (`.github/workflows/ci.yml`)

Triggers on:

- Pull requests to any branch
- Pushes to `main`

Steps:

1. Checkout with `fetch-depth: 0` (needed for tag detection).
2. Setup Bun.
3. `bun install --frozen-lockfile`.
4. `bun run typecheck`.
5. `bun run lint`.
6. `bun test ./test`.
7. `bun run build`.
8. `bun run smoke:release-flow`.
9. `npm pack --dry-run --ignore-scripts`.
10. Upload dist artifact.

A Node 22 variant also runs to verify Pi runtime compatibility.

### Publish workflow (`.github/workflows/publish.yml`)

Triggers only on:

- Tags matching `v*`

Steps before publish:

1. Checkout with `fetch-depth: 0`.
2. Setup Node 22.14 with npm registry URL (cache disabled for security).
3. Setup Bun.
4. Install latest npm CLI.
5. `bun install --frozen-lockfile`.
6. `bun run check` (typecheck + lint + test).
7. `bun run build`.
8. `bun run smoke:release-flow`.
9. `bun run prepublish:audit`.
10. `npm pack --dry-run --ignore-scripts`.
11. `npm publish --provenance` (npm trusted publishing / OIDC).

The package uses npm trusted publishing (OIDC) with `id-token: write` permission, avoiding long-lived npm tokens.

## Sources

- Bun GitHub Actions docs: <https://bun.com/docs/guides/runtime/cicd>
- npm trusted publishing docs: <https://docs.npmjs.com/trusted-publishers/>
- GitHub Actions workflow syntax: <https://docs.github.com/actions/using-workflows/workflow-syntax-for-github-actions>

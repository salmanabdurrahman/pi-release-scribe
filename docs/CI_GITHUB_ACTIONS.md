# CI/CD with GitHub Actions

`pi-release-scribe` supports headless CI/CD workflows via its bundled script
`release-scribe:ci`. The script requires no interactive input and works in any
Bun or Node environment.

## Quick start

Create `.github/workflows/release-scribe.yml` in your repository:

```yaml
name: Release Scribe

on:
  workflow_dispatch:
    inputs:
      tag:
        description: "Release tag (e.g. v1.3.0)"
        required: true
      publish:
        description: "Publish as final release instead of draft"
        required: false
        default: "false"

permissions:
  contents: write

jobs:
  draft:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
      - name: Create release draft
        run: |
          bun run release-scribe:ci -- \
            --tag "${{ inputs.tag }}" \
            --draft \
            --yes
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

## Input parameters

| Parameter          | Required | Description                                                              |
| ------------------ | -------- | ------------------------------------------------------------------------ |
| `--tag`            | Yes      | Release version tag (e.g. `v1.3.0`, `v2.0.0-rc.1`)                       |
| `--from`           | No       | Previous tag/ref for commit range. Auto-detected from latest tag         |
| `--to`             | No       | Target ref (default: `HEAD`)                                             |
| `--audience`       | No       | Audience mode: `developer`, `client`, `internal`, `executive`            |
| `--format`         | No       | Output format: `github`, `markdown`, `keep-a-changelog`, `slack`, `json` |
| `--draft`          | No       | Request GitHub draft release creation; no network without `--yes`        |
| `--publish`        | No       | Create published GitHub release (requires `--yes`)                       |
| `--yes`            | No       | Skip all confirmations. Required for any release mutation                |
| `--no-draft-files` | No       | Skip writing `.pi/release-scribe/` draft files                           |
| `--no-github`      | No       | Skip GitHub release creation entirely                                    |

## Examples

### Draft-only (recommended)

Creates release notes locally and a GitHub draft release because `--yes` explicitly approves network mutation. Review before publishing:

```yaml
- run: bun run release-scribe:ci -- --tag v1.3.0 --draft --yes
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

### Publish directly

Creates a published (non-draft) GitHub release:

```yaml
- run: bun run release-scribe:ci -- --tag v1.3.0 --publish --yes
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

### Audience and format overrides

```yaml
- run: bun run release-scribe:ci -- --tag v1.3.0 --audience client --format slack --draft --yes
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

### Draft files only, no GitHub release

Useful when you want to inspect the generated notes before creating a release:

```yaml
- run: bun run release-scribe:ci -- --tag v1.3.0 --no-github
```

Passing `--draft` without `--yes` also writes local draft files but skips GitHub network calls.

Output is written to `.pi/release-scribe/latest-draft.md` and
`.pi/release-scribe/latest-draft.json`.

## Outputs

The script writes:

- **`.pi/release-scribe/latest-draft.md`** — Markdown release notes
- **`.pi/release-scribe/latest-draft.json`** — Structured release data
- **`$GITHUB_STEP_SUMMARY`** — GitHub Actions step summary (auto-detected)

## Permissions

For draft creation:

```yaml
permissions:
  contents: write
```

For draft or published release creation, keep `contents: write`. Use `contents: read` only for draft-files-only workflows that pass `--no-github` and do not create or update GitHub Releases:

```yaml
permissions:
  contents: read
```

## Authentication

The script detects available authentication in this order:

1. **GitHub CLI (`gh`)** — Must be authenticated via `gh auth login`. Not
   available by default in GitHub Actions runners.
2. **`GITHUB_TOKEN` or `GH_TOKEN` environment variable** — `GITHUB_TOKEN` is automatically available in
   GitHub Actions. Requires `permissions: contents: write` for release
   mutations.

Do not pass tokens through CLI flags. Use environment variables so secrets do not enter shell history or command logs.

## Troubleshooting

### "No tags found" / "No previous tag found"

The git checkout must include tags. Ensure `fetch-depth: 0` in `actions/checkout`:

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0
```

### "gh: not authenticated"

The `gh` CLI is not automatically authenticated in GitHub Actions. The script
will fall back to `GITHUB_TOKEN` when available. Ensure the token has
`contents: write` scope.

### Tag already exists

The script does not delete existing releases or tags. If a GitHub Release
already exists for the tag, the creation will fail. Use a different tag or
delete the existing release first.

### "GitHub release creation skipped"

The `--yes` flag is required for any GitHub release mutation in CI mode.
Without it, the script writes local draft files but does not call the GitHub
API.

## Alternative: Pi print mode

When Pi is installed in the CI environment, you can also use the Pi command:

```yaml
- run: pi -p "/release-scribe-draft --format github --ci"
```

This approach is less reliable than the bundled script because it depends on
Pi being installed and configured correctly. Use the bundled script
(`release-scribe:ci`) for production CI workflows.

## See also

- `/release-scribe-ci-help` command — Prints the CI script usage
- `PRD.md` section 20 — CI/CD requirements
- `RELEASE.md` — Package release checklist

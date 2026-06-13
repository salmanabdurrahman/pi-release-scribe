# Privacy and security

`pi-release-scribe` is local-first.

## Data stored locally

When enabled, the package creates or reads repo-local files:

```text
.pi/release-scribe.json
.pi/release-scribe/latest-draft.md
.pi/release-scribe/latest-draft.json
```

The config file stores user preferences (tag pattern, audience, format, safety flags). Draft files store the latest generated release notes markdown and structured JSON metadata. No source code, raw diffs, or secrets are stored in these files.

## What Git metadata is read

The package reads the following from the local Git repository:

- Commit SHAs, subjects, bodies (bounded), author names, and commit dates
- Git refs (tags, branches) and remote URLs
- Working tree status (clean/dirty file list)
- Changed file paths (for migration note hints)

It does not read full file contents, staged changes, or unstaged diff hunks by default.

## Network behavior

The package does not make network calls during normal local operations. Network requests are made only when:

- `/release-scribe-publish` or `release_scribe_github_release` creates or updates a GitHub Release after explicit approval — this requires either the `gh` CLI or a `GITHUB_TOKEN`/`GH_TOKEN` environment variable
- Optional GitHub enrichment helpers are called explicitly by the user/tooling

Status, changelog, and tag creation are local. Draft generation reads local Git metadata, then `/release-scribe-draft` queues bounded release context to the model provider configured in Pi. This package itself sends no telemetry, metrics, source code, raw diffs, or secrets.

## Prompt data boundaries

When `/release-scribe-draft` queues a prompt for the assistant, Pi sends that prompt to the model provider selected by the user. The prompt includes:

- Classified commit information (subjects, authors, categories, confidence scores)
- Suggested version bump
- Audience and format preferences
- Compare URL when a GitHub remote is detected

It does not include:

- Raw large diffs or file contents
- Environment variables or secrets
- Git remotes credentials
- Full commit message bodies (bounded to config limit)
- Author email addresses (names only)

## No token storage

GitHub authentication is handled at runtime:

- The `gh` CLI stores its own authentication state — the package does not store or manage GitHub tokens
- When `GITHUB_TOKEN` or `GH_TOKEN` is used, it is read from the environment variable at call time and never persisted to disk by the package
- No tokens are written to config files, draft files, or any other local storage

## Safe default behavior

All mutating operations default to safe paths:

| Operation              | Default behavior                      | Mutating flag required               |
| ---------------------- | ------------------------------------- | ------------------------------------ |
| Changelog update       | Dry-run preview only                  | `--yes` or `apply: true`             |
| Tag creation           | No remote push                        | `--push`                             |
| GitHub Release         | Dry-run/no-network preview            | `--draft --yes` or `--publish --yes` |
| GitHub Release publish | Blocked unless explicit               | `--publish --yes`                    |
| Tag push               | No push                               | `--push` + confirmation              |
| CI mode                | Fails without explicit approval flags | `--yes`                              |

## Directory exclusions

File scanning (used only for migration note hints from changed filenames) excludes common secret and generated directories:

- `.env`, `.env.*`
- `node_modules/`
- `.git/`
- Build output directories

## Build and publish security

- All subprocess commands use fixed argv arrays — no shell interpolation
- Command timeouts prevent runaway subprocesses
- Git refs are validated before use
- The npm publish process uses trusted publishing/OIDC where available, avoiding long-lived publish tokens
- Package contents are audited before publish to exclude internal files, references, tests, and local artifacts

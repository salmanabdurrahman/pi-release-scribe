import type { GitCommit } from "../git/commits.ts";
import type { GitHubApiConfig } from "./api.ts";

export interface PullRequestMetadata {
  number: number;
  title: string;
  body?: string;
  labels: string[];
  author?: string;
  contributors: string[];
}

export interface EnrichedCommit {
  commit: GitCommit;
  pullRequest?: PullRequestMetadata;
  contributorUsernames: string[];
}

export async function fetchPullRequestMetadata(
  config: GitHubApiConfig,
  number: number,
): Promise<PullRequestMetadata | undefined> {
  const baseUrl = config.baseUrl ?? "https://api.github.com";
  const response = await fetch(`${baseUrl}/repos/${config.owner}/${config.repo}/pulls/${number}`, {
    headers: githubHeaders(config.token),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) return undefined;
  const value = (await response.json()) as Record<string, unknown>;
  const labels = Array.isArray(value.labels)
    ? value.labels
        .map((label) =>
          isRecord(label) && typeof label.name === "string" ? label.name : undefined,
        )
        .filter((label): label is string => !!label)
    : [];
  const author =
    isRecord(value.user) && typeof value.user.login === "string" ? value.user.login : undefined;
  return {
    number,
    title: typeof value.title === "string" ? value.title : `PR #${number}`,
    body: typeof value.body === "string" ? value.body : undefined,
    labels,
    author,
    contributors: author ? [author] : [],
  };
}

export async function enrichCommitsWithPullRequests(
  config: GitHubApiConfig,
  commits: readonly GitCommit[],
): Promise<EnrichedCommit[]> {
  const cache = new Map<number, PullRequestMetadata | undefined>();
  const out: EnrichedCommit[] = [];
  for (const commit of commits) {
    const prNumber = firstPullRequestNumber(commit);
    const pullRequest = prNumber ? await cachedPullRequest(config, prNumber, cache) : undefined;
    out.push({
      commit,
      pullRequest,
      contributorUsernames: pullRequest?.contributors ?? [],
    });
  }
  return out;
}

export function firstPullRequestNumber(
  commit: Pick<GitCommit, "subject" | "body" | "prRefs">,
): number | undefined {
  const explicit = commit.prRefs[0]?.replace(/^#/u, "");
  if (explicit && /^\d+$/u.test(explicit)) return Number(explicit);
  const squash = /\(#(\d+)\)/u.exec(`${commit.subject}\n${commit.body ?? ""}`);
  return squash?.[1] ? Number(squash[1]) : undefined;
}

async function cachedPullRequest(
  config: GitHubApiConfig,
  number: number,
  cache: Map<number, PullRequestMetadata | undefined>,
): Promise<PullRequestMetadata | undefined> {
  if (cache.has(number)) return cache.get(number);
  const metadata = await fetchPullRequestMetadata(config, number);
  cache.set(number, metadata);
  return metadata;
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "pi-release-scribe",
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

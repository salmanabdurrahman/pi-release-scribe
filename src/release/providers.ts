export type ReleaseProviderName = "github" | "gitlab" | "gitea" | "forgejo";

export interface ReleaseProviderCapabilities {
  draftRelease: boolean;
  publishedRelease: boolean;
  updateRelease: boolean;
  assetUpload: boolean;
  tokenEnv: string[];
  docsUrl: string;
}

export interface ReleaseProvider {
  name: ReleaseProviderName;
  hostPatterns: string[];
  capabilities: ReleaseProviderCapabilities;
}

export const RELEASE_PROVIDERS: ReleaseProvider[] = [
  {
    name: "github",
    hostPatterns: ["github.com"],
    capabilities: {
      draftRelease: true,
      publishedRelease: true,
      updateRelease: true,
      assetUpload: true,
      tokenEnv: ["GITHUB_TOKEN", "GH_TOKEN"],
      docsUrl: "https://docs.github.com/en/rest/releases/releases",
    },
  },
  {
    name: "gitlab",
    hostPatterns: ["gitlab.com"],
    capabilities: {
      draftRelease: false,
      publishedRelease: true,
      updateRelease: true,
      assetUpload: true,
      tokenEnv: ["GITLAB_TOKEN"],
      docsUrl: "https://docs.gitlab.com/api/releases/",
    },
  },
  {
    name: "gitea",
    hostPatterns: ["gitea"],
    capabilities: {
      draftRelease: true,
      publishedRelease: true,
      updateRelease: true,
      assetUpload: true,
      tokenEnv: ["GITEA_TOKEN"],
      docsUrl: "https://docs.gitea.com/api/1.20/#tag/repository/operation/repoCreateRelease",
    },
  },
  {
    name: "forgejo",
    hostPatterns: ["forgejo"],
    capabilities: {
      draftRelease: true,
      publishedRelease: true,
      updateRelease: true,
      assetUpload: true,
      tokenEnv: ["FORGEJO_TOKEN"],
      docsUrl: "https://forgejo.org/docs/latest/user/api-usage/",
    },
  },
];

export function detectReleaseProvider(remoteUrl: string): ReleaseProvider | undefined {
  const lower = remoteUrl.toLowerCase();
  return RELEASE_PROVIDERS.find((provider) =>
    provider.hostPatterns.some((pattern) => lower.includes(pattern)),
  );
}

export interface GitHubLike {
  getJson<T>(path: string): Promise<T>;
  getText(path: string): Promise<string | null>;
}

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class GitHub implements GitHubLike {
  constructor(
    private readonly token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN,
    private readonly baseUrl = process.env.GITHUB_API_URL ?? "https://api.github.com",
  ) {}

  // Network failures (reset connections, bodies cut off by proxies) are retried; HTTP error statuses are not.
  private async request<T>(path: string, accept: string, read: (res: Response) => Promise<T>): Promise<T> {
    const headers: Record<string, string> = {
      Accept: accept,
      "User-Agent": "pr-radar",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const url = `${this.baseUrl}/${path.replace(/^\//, "")}`;
    for (let attempt = 0; ; attempt++) {
      try {
        return await read(await fetch(url, { headers }));
      } catch (err) {
        if (err instanceof GitHubError || attempt >= 2) throw err;
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
  }

  getJson<T>(path: string): Promise<T> {
    return this.request(path, "application/vnd.github+json", async (res) => {
      if (!res.ok) {
        const remaining = res.headers.get("x-ratelimit-remaining");
        const hint = remaining === "0" ? " (rate limit reached; set GITHUB_TOKEN)" : "";
        throw new GitHubError(`GitHub API ${res.status} for ${path}${hint}`, res.status);
      }
      return (await res.json()) as T;
    });
  }

  getText(path: string): Promise<string | null> {
    return this.request(path, "application/vnd.github.raw+json", async (res) => {
      if (res.status === 404) return null;
      if (!res.ok) throw new GitHubError(`GitHub API ${res.status} for ${path}`, res.status);
      return res.text();
    });
  }
}

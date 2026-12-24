import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { GitHubLike } from "../github.js";
import { createServer } from "../server.js";

class FakeGitHub implements GitHubLike {
  readonly requests: string[] = [];
  constructor(
    private readonly json: Record<string, unknown>,
    private readonly files: Record<string, string>,
  ) {}
  async getJson<T>(path: string): Promise<T> {
    this.requests.push(path);
    const key = Object.keys(this.json).find((k) => path.startsWith(k));
    if (!key) throw new Error(`unexpected request ${path}`);
    return this.json[key] as T;
  }
  async getText(path: string): Promise<string | null> {
    this.requests.push(path);
    return this.files[path] ?? null;
  }
}

async function connect(gh: GitHubLike) {
  const server = createServer(gh);
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const parse = (res: unknown) => JSON.parse((res as { content: { text: string }[] }).content[0].text);

test("the server lists its five read-only tools", async () => {
  const client = await connect(new FakeGitHub({}, {}));
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ["assess_contribution", "check_ai_policy", "check_issue_claims", "find_unclaimed_issues", "outside_pr_merge_rate"],
  );
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));
});

test("assess_contribution says stop when the repo bans AI and the author will fix the issue", async () => {
  const gh = new FakeGitHub(
    {
      "repos/o/r/pulls?state=closed": [
        { number: 10, user: { login: "x" }, author_association: "CONTRIBUTOR", merged_at: "2026-12-01T00:00:00Z" },
      ],
      "repos/o/r/pulls?state=all": [],
      "repos/o/r/issues?state=all": [],
      "repos/o/r/issues/5/comments": [],
      "repos/o/r/issues/5/timeline": [],
      "repos/o/r/issues/5": { number: 5, state: "open", title: "Bug", user: { login: "u" }, body: "I have a fix ready.", assignees: [] },
    },
    { "repos/o/r/contents/CONTRIBUTING.md": "We do not accept AI-generated pull requests." },
  );
  const client = await connect(gh);
  const out = parse(await client.callTool({ name: "assess_contribution", arguments: { repo: "o/r", issue: 5 } }));
  assert.equal(out.verdict.recommendation, "stop");
  assert.equal(out.aiPolicy.stance, "bans-ai");
  assert.equal(out.claims.status, "author-intends-to-fix");
  assert.equal(out.mergeRate.outsideMerged, 1);
});

test("find_unclaimed_issues builds the search query and skips self-claimed issues", async () => {
  const gh = new FakeGitHub(
    {
      "search/issues": {
        items: [
          { number: 1, title: "A", html_url: "u1", created_at: "2026-12-20", comments: 0, body: "Broken.", labels: [{ name: "bug" }] },
          { number: 2, title: "B", html_url: "u2", created_at: "2026-12-19", comments: 0, body: "I'll open a PR for this.", labels: [] },
        ],
      },
    },
    {},
  );
  const client = await connect(gh);
  const out = parse(await client.callTool({ name: "find_unclaimed_issues", arguments: { repo: "o/r", label: "bug", days: 7 } }));
  assert.deepEqual(out.map((i: { number: number }) => i.number), [1]);
  const q = decodeURIComponent(gh.requests[0]);
  assert.match(q, /repo:o\/r is:issue is:open no:assignee -linked:pr created:>=\d{4}-\d{2}-\d{2} label:"bug"/);
});

test("an invalid repository name is rejected before any request", async () => {
  const gh = new FakeGitHub({}, {});
  const client = await connect(gh);
  const res = await client.callTool({ name: "check_ai_policy", arguments: { repo: "not a repo" } });
  assert.equal(res.isError, true);
  assert.deepEqual(gh.requests, []);
});

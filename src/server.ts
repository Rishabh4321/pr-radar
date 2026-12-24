#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { GitHub, type GitHubLike } from "./github.js";
import { assess, checkAiPolicy, checkIssueClaims, checkMergeRate, findUnclaimedIssues } from "./radar.js";

const repo = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).describe('Repository as "owner/name"');
const readOnly = { readOnlyHint: true, openWorldHint: true } as const;

function asText(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

async function run(fn: () => Promise<unknown>) {
  try {
    return asText(await fn());
  } catch (err) {
    return { isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }] };
  }
}

export function createServer(gh: GitHubLike = new GitHub()): McpServer {
  const server = new McpServer({ name: "pr-radar", version: "0.2.0" });

  server.registerTool(
    "assess_contribution",
    {
      title: "Should I open this pull request?",
      description:
        "Combines the AI policy check, the outside-contributor merge rate and (if an issue is given) the claim check into a go / caution / stop recommendation with reasons. Call this before starting work on a repository or issue.",
      inputSchema: { repo, issue: z.number().int().positive().optional().describe("Issue number you plan to fix") },
      annotations: readOnly,
    },
    async ({ repo, issue }) => run(() => assess(gh, repo, issue)),
  );

  server.registerTool(
    "check_ai_policy",
    {
      title: "AI contribution policy",
      description:
        "Reads AI_POLICY.md, AGENTS.md, CLAUDE.md, CONTRIBUTING.md and the PR template, and reports whether the repository bans AI-written contributions, restricts them (disclosure, trailers) or ships guidance for coding agents. Returns the matching lines so you can read them yourself.",
      inputSchema: { repo },
      annotations: readOnly,
    },
    async ({ repo }) => run(() => checkAiPolicy(gh, repo)),
  );

  server.registerTool(
    "outside_pr_merge_rate",
    {
      title: "Outside-contributor merge rate",
      description:
        "Looks at the most recently closed pull requests (bots excluded) and counts how many from people outside the project (not OWNER, MEMBER or COLLABORATOR) were merged. A rate of 0 means outside PRs are closed without merging.",
      inputSchema: { repo, sample: z.number().int().min(1).max(100).optional().describe("How many closed PRs to look at (default 100)") },
      annotations: readOnly,
    },
    async ({ repo, sample }) => run(() => checkMergeRate(gh, repo, sample)),
  );

  server.registerTool(
    "check_issue_claims",
    {
      title: "Is this issue already taken?",
      description:
        "Reports assignees, open and closed pull requests that reference the issue, comments where someone asks to work on it, and whether the issue author says they will fix it themselves.",
      inputSchema: { repo, issue: z.number().int().positive() },
      annotations: readOnly,
    },
    async ({ repo, issue }) => run(() => checkIssueClaims(gh, repo, issue)),
  );

  server.registerTool(
    "find_unclaimed_issues",
    {
      title: "Find unclaimed issues",
      description:
        "Lists recent open issues with no assignee and no linked pull request, skipping issues whose author already says they will fix them. Check each result with check_issue_claims before starting.",
      inputSchema: {
        repo,
        label: z.string().optional().describe('Only issues with this label, e.g. "good first issue"'),
        days: z.number().int().min(1).max(365).optional().describe("Created within this many days (default 30)"),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum results (default 10)"),
      },
      annotations: readOnly,
    },
    async ({ repo, label, days, limit }) => run(() => findUnclaimedIssues(gh, repo, { label, days, limit })),
  );

  return server;
}

async function main() {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}


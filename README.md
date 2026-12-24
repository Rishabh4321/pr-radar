# pr-radar

**An MCP server that tells an AI coding agent whether a repository wants its pull request, before it writes a single line.**

Coding agents are good at fixing bugs and bad at reading the room. They open pull requests on
repositories that ban AI-written code, on issues the reporter already said they would fix, and on
projects that quietly close every outside contribution. Maintainers lose time, and the agent's
work is thrown away.

`pr-radar` gives the agent five read-only tools to check first:

| Tool | What it answers |
|---|---|
| `assess_contribution` | Go, caution or stop, with reasons. Combines the three checks below. |
| `check_ai_policy` | Does `AI_POLICY.md`, `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md` or the PR template ban AI contributions, restrict them (disclosure, no AI co-author trailers) or welcome agents? Returns the matching lines. |
| `outside_pr_merge_rate` | Of the recently closed pull requests from people outside the project, how many were merged? Has pull request creation been limited to collaborators? |
| `check_issue_claims` | Is the issue assigned, does it have an open pull request, did someone ask for it, or did the author say they will fix it? |
| `find_unclaimed_issues` | Recent open issues with no assignee, no linked pull request and no "I'll send a fix" from the author. |

## What it found on real repositories (December 2026)

These are the outputs that shaped the tool:

| Repository | Result | Why |
|---|---|---|
| `OpenAPITools/openapi-generator` | **go** | 51 of the last 52 closed outside PRs were merged. |
| `yaml/go-yaml` | **go** | Ships an `AGENTS.md`; 37 of 55 outside PRs merged. |
| `pypa/pip-audit` | **caution** | Only 3 of the last 55 closed outside PRs were merged. |
| `Kludex/starlette` | **caution** | Has an `AI_POLICY.md`; 7 of 58 outside PRs merged. |
| `google/adk-python` | **caution** | No outside PR is ever "merged" on GitHub, but 11 of 15 checked landed through Copybara commits, so contributions are accepted. Its CONTRIBUTING forbids AI co-author trailers. |
| `google/adk-python` issue 8902 | **stop** | The reporter wrote "I would be happy to submit a focused pull request". |
| `colinhacks/zod` | **stop** | 10 of 20 older outside PRs were merged, but none of the last 100 pull requests comes from an outside contributor: pull request creation is limited to collaborators. |
| `pallets/jinja` | **stop** | Issues keep arriving, but the newest pull request is from September. |
| `microsoft/TypeScript` | **stop** | CONTRIBUTING: "Setting your AI loose to fix arbitrarily-selected issues is not allowed". |

The Copybara case is why `outside_pr_merge_rate` does not stop at the merge button: when almost
no outside pull request is merged, it reads the events of up to 15 of them and counts those that
were closed by a commit or referenced by a bot commit.

The zod case is why it also looks at who *opens* pull requests. GitHub lets maintainers limit
pull request creation to collaborators, and the API does not expose that setting. If issues were
opened in the last 14 days but no outside contributor has opened a pull request in the last 45
days (or none of the last 100 pull requests is from one), the repository is reported as probably
restricted.

A restriction switched on a few days ago does not leave a 45-day gap yet. So pr-radar also compares
the current silence with the recent pace: if the last 8 outside pull requests came in every N days
(median), and none has arrived for more than 4 × N days and at least a week, the verdict becomes
**caution** ("outside PRs stopped recently"). `acacode/swagger-typescript-api` was caught this way: outside
pull requests arrived every day or two until 12 December 2026, and creating one now returns 404.
Holidays can cause the same silence, so this is a warning, not a stop.

## Install

Requires Node.js 20 or later.

```bash
git clone https://github.com/Rishabh4321/pr-radar
cd pr-radar
npm install
npm run build
```

### Claude Desktop, Claude Code, Cursor and other MCP clients

```json
{
  "mcpServers": {
    "pr-radar": {
      "command": "node",
      "args": ["/absolute/path/to/pr-radar/dist/server.js"],
      "env": { "GITHUB_TOKEN": "<a token with public read access>" }
    }
  }
}
```

### VS Code (GitHub Copilot)

```json
{
  "servers": {
    "pr-radar": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/pr-radar/dist/server.js"],
      "env": { "GITHUB_TOKEN": "${input:github_token}" }
    }
  }
}
```

The token is optional, but without one GitHub allows 60 requests an hour, and one
`assess_contribution` call can use about 30. A fine-grained token with no extra permissions
(public repositories only) is enough. `GH_TOKEN` is also read, and `GITHUB_API_URL` points the
server at GitHub Enterprise.

## Example

Ask your agent: *"Before you fix google/adk-python#8902, check whether a PR is welcome."*

```json
{
  "repo": "google/adk-python",
  "issue": 8902,
  "verdict": {
    "recommendation": "stop",
    "reasons": [
      "The repository has AI rules (disclosure, trailers or a dedicated policy); read them before opening a PR.",
      "Outside pull requests are closed rather than merged, but 11 of 15 checked landed through a commit (for example via Copybara), so contributions are accepted.",
      "The issue author says they will fix it."
    ]
  }
}
```

The full response also includes the policy lines it matched, the merge counts and the claim details.

## Command line

`pr-radar-scan` (`node dist/cli.js`) runs the same checks for several repositories and prints a
Markdown table, or JSON with `--json`:

```bash
GITHUB_TOKEN=... node dist/cli.js encode/httpx pallets/jinja colinhacks/zod
```

```
| Repository | Verdict | Outside PRs merged (last closed) | Newest outside PR | PR creation | AI policy |
|---|---|---|---|---|---|
| [encode/httpx](https://github.com/encode/httpx) | ✅ go | 17/76 | 2026-12-24 | open | none found |
| [pallets/jinja](https://github.com/pallets/jinja) | ⛔ stop | 0/100 | 2026-09-17 | 🔒 likely collaborators-only | none found |
| [colinhacks/zod](https://github.com/colinhacks/zod) | ⛔ stop | 10/20 | – | 🔒 likely collaborators-only | agent guidance |
```

The [are-prs-welcome](https://github.com/Rishabh4321/are-prs-welcome) list is refreshed with it.

## How the checks work, and where they can be wrong

- **AI policy** is a line-by-line pattern match, not a language model. It flags lines such as
  "doesn't accept LLM-written code" (ban), "disclose AI assistance" or "no `Co-Authored-By`
  trailer for an AI assistant" (restriction), and "Agent guidance" (welcome). It only reads the
  files listed above, so a policy that lives in a README or on a website is missed. Always read
  the returned lines; the stance is a starting point.
- **Merge rate** uses `author_association`. `OWNER`, `MEMBER` and `COLLABORATOR` are insiders;
  everyone else is outside. Bots are ignored. The sample is the last 100 closed pull requests.
- **Claims** come from assignees, cross-referenced pull requests in the issue timeline, and
  comments matching phrases like "can I take this" or "I have a fix".

## Development

```bash
npm test        # compiles, then runs the unit tests and an in-memory MCP client test
```

The checks in `src/checks.ts` are pure functions over GitHub API data, so they are tested
without network access. `src/server.ts` exports `createServer(github)`, which the tests drive
through the MCP SDK's in-memory transport with a fake GitHub client.

## License

MIT

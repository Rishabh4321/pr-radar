import {
  POLICY_FILES,
  analyzeAiPolicy,
  analyzeClaims,
  inferPrCreation,
  landedByCommit,
  outsideMergeRate,
  verdict,
  type AiPolicyResult,
  type ClaimResult,
  type CommentData,
  type CreatedItem,
  type IssueData,
  type IssueEvent,
  type MergeRateResult,
  type PolicyFile,
  type PullSummary,
  type TimelineEvent,
  type Verdict,
} from "./checks.js";
import type { GitHubLike } from "./github.js";

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function assertRepo(repo: string): string {
  if (!REPO.test(repo)) throw new Error(`Expected "owner/name", got "${repo}"`);
  return repo;
}

export async function checkAiPolicy(gh: GitHubLike, repo: string): Promise<AiPolicyResult> {
  assertRepo(repo);
  const texts = await Promise.all(POLICY_FILES.map((p) => gh.getText(`repos/${repo}/contents/${p}`)));
  const files: PolicyFile[] = [];
  texts.forEach((text, i) => {
    if (text !== null) files.push({ path: POLICY_FILES[i], text });
  });
  return analyzeAiPolicy(files);
}

export async function checkMergeRate(gh: GitHubLike, repo: string, sample = 100, now = new Date()): Promise<MergeRateResult> {
  assertRepo(repo);
  const n = Math.min(Math.max(Math.trunc(sample), 1), 100);
  const [pulls, created, issues] = await Promise.all([
    gh.getJson<PullSummary[]>(`repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${n}`),
    gh.getJson<CreatedItem[]>(`repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=100`),
    gh.getJson<CreatedItem[]>(`repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=30`),
  ]);
  const result = outsideMergeRate(pulls);
  result.prCreation = inferPrCreation(created, issues, now);
  // Repositories that land changes outside the merge button (Copybara, cherry-picks) show 0 merges; look closer.
  if (result.outsideClosed > 0 && result.outsideMergeRate !== null && result.outsideMergeRate < 0.2) {
    const toCheck = result.outsideUnmerged.slice(0, LANDED_SAMPLE);
    const events = await mapLimit(toCheck, 4, (num) => gh.getJson<IssueEvent[]>(`repos/${repo}/issues/${num}/events?per_page=100`));
    result.landedViaCommit = { checked: toCheck.length, landed: toCheck.filter((_, i) => landedByCommit(events[i])) };
  }
  return result;
}

const LANDED_SAMPLE = 15;

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export async function checkIssueClaims(gh: GitHubLike, repo: string, issue: number): Promise<ClaimResult & { title: string }> {
  assertRepo(repo);
  const [data, comments, timeline] = await Promise.all([
    gh.getJson<IssueData & { title: string }>(`repos/${repo}/issues/${issue}`),
    gh.getJson<CommentData[]>(`repos/${repo}/issues/${issue}/comments?per_page=100`),
    gh.getJson<TimelineEvent[]>(`repos/${repo}/issues/${issue}/timeline?per_page=100`),
  ]);
  return { title: data.title, ...analyzeClaims(data, comments, timeline) };
}

export interface UnclaimedIssue {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  comments: number;
  labels: string[];
}

interface SearchItem {
  number: number;
  title: string;
  html_url: string;
  created_at: string;
  comments: number;
  body: string | null;
  labels: { name: string }[];
  pull_request?: unknown;
}

export async function findUnclaimedIssues(
  gh: GitHubLike,
  repo: string,
  opts: { label?: string; days?: number; limit?: number; now?: Date } = {},
): Promise<UnclaimedIssue[]> {
  assertRepo(repo);
  const days = Math.min(Math.max(opts.days ?? 30, 1), 365);
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
  const since = new Date((opts.now ?? new Date()).getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const terms = [`repo:${repo}`, "is:issue", "is:open", "no:assignee", "-linked:pr", `created:>=${since}`];
  if (opts.label) terms.push(`label:"${opts.label.replace(/"/g, "")}"`);
  const q = encodeURIComponent(terms.join(" "));
  const res = await gh.getJson<{ items: SearchItem[] }>(`search/issues?q=${q}&sort=created&order=desc&per_page=50`);
  const out: UnclaimedIssue[] = [];
  for (const item of res.items) {
    if (item.pull_request) continue;
    if (analyzeClaims({ number: item.number, state: "open", user: null, title: item.title, body: item.body }, [], []).authorIntendsToFix) continue;
    out.push({
      number: item.number,
      title: item.title,
      url: item.html_url,
      createdAt: item.created_at,
      comments: item.comments,
      labels: item.labels.map((l) => l.name),
    });
    if (out.length >= limit) break;
  }
  return out;
}

export interface Assessment {
  repo: string;
  issue?: number;
  verdict: Verdict;
  aiPolicy: AiPolicyResult;
  mergeRate: MergeRateResult;
  claims?: ClaimResult & { title: string };
}

export async function assess(gh: GitHubLike, repo: string, issue?: number): Promise<Assessment> {
  const [aiPolicy, mergeRate, claims] = await Promise.all([
    checkAiPolicy(gh, repo),
    checkMergeRate(gh, repo),
    issue === undefined ? Promise.resolve(undefined) : checkIssueClaims(gh, repo, issue),
  ]);
  return { repo, issue, verdict: verdict(aiPolicy, mergeRate, claims), aiPolicy, mergeRate, claims };
}

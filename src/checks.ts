// Pure checks. They take data that was already fetched from GitHub, so they can be tested offline.

export const POLICY_FILES = [
  "AI_POLICY.md",
  "AGENTS.md",
  "CLAUDE.md",
  "CONTRIBUTING.md",
  ".github/CONTRIBUTING.md",
  "docs/CONTRIBUTING.md",
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
];

export interface PolicyFile {
  path: string;
  text: string;
}

export type PolicyKind = "ban" | "restriction" | "guidance";

export interface PolicyHit {
  path: string;
  line: number;
  kind: PolicyKind;
  text: string;
}

export type PolicyStance = "bans-ai" | "restricts-ai" | "welcomes-agents" | "no-policy-found";

export interface AiPolicyResult {
  stance: PolicyStance;
  filesFound: string[];
  hits: PolicyHit[];
}

// "AI" is matched case-sensitively so that words like "said" or "maintain" do not count.
const AI = String.raw`(?:\bAI\b|\bLLMs?\b|[Ll]arge [Ll]anguage [Mm]odels?|[Mm]achine[- ]generated|ChatGPT|Copilot|Claude|Gemini)`;

const BAN_PATTERNS: RegExp[] = [
  new RegExp(String.raw`(?:do(?:es)?n['’]?t|do(?:es)? not|won['’]t|will not|cannot|can['’]t|never)\s+(?:accept|merge|allow|take|review|pay for)[^.\n]{0,80}${AI}`),
  new RegExp(String.raw`${AI}[^.\n]{0,60}\b(?:not (?:be )?(?:accepted|allowed|permitted|welcome)|prohibited|forbidden|banned|rejected|disallowed)`),
  new RegExp(String.raw`\b(?:[Bb]an(?:s|ned)?|[Pp]rohibit(?:s|ed)?|[Ff]orbid(?:s|den)?)\b[^.\n]{0,40}${AI}`),
  new RegExp(String.raw`\b(?:[Nn]o|[Zz]ero)\s+${AI}[- ](?:generated|written|authored|assisted)`),
];

const RESTRICTION_PATTERNS: RegExp[] = [
  new RegExp(String.raw`\b(?:[Dd]isclos(?:e|ure)|[Dd]eclare|[Mm]ust (?:state|mention|note))\b[^.\n]{0,80}${AI}`),
  new RegExp(String.raw`${AI}[^.\n]{0,80}\b(?:must be disclosed|disclose|disclosure)\b`),
  new RegExp(String.raw`Co-[Aa]uthored-[Bb]y[^.\n]{0,80}(?:${AI}|assistant|agent)`),
  new RegExp(String.raw`${AI}[^.\n]{0,20}\b[Pp]olicy\b`),
  new RegExp(String.raw`(?:duplicate|spam|low[- ]effort)[^.\n]{0,60}\b(?:ban|block)`),
];

const GUIDANCE_PATTERNS: RegExp[] = [
  new RegExp(String.raw`\b(?:AI )?[Cc]oding [Aa]gents?\b`),
  new RegExp(String.raw`\b[Aa]gent [Gg]uidance\b`),
  new RegExp(String.raw`${AI}[- ](?:[Aa]ssisted|[Cc]oding) (?:[Dd]evelopment|tools?|agents?)`),
];

function classifyLine(line: string): PolicyKind | null {
  if (BAN_PATTERNS.some((p) => p.test(line))) return "ban";
  if (RESTRICTION_PATTERNS.some((p) => p.test(line))) return "restriction";
  if (GUIDANCE_PATTERNS.some((p) => p.test(line))) return "guidance";
  return null;
}

export function analyzeAiPolicy(files: PolicyFile[]): AiPolicyResult {
  const hits: PolicyHit[] = [];
  for (const file of files) {
    file.text.split(/\r?\n/).forEach((raw, i) => {
      const kind = classifyLine(raw);
      if (kind) hits.push({ path: file.path, line: i + 1, kind, text: raw.trim().slice(0, 300) });
    });
  }
  const filesFound = files.map((f) => f.path);
  let stance: PolicyStance = "no-policy-found";
  if (hits.some((h) => h.kind === "ban")) stance = "bans-ai";
  else if (hits.some((h) => h.kind === "restriction") || filesFound.includes("AI_POLICY.md")) stance = "restricts-ai";
  else if (filesFound.includes("AGENTS.md") || filesFound.includes("CLAUDE.md") || hits.some((h) => h.kind === "guidance"))
    stance = "welcomes-agents";
  return { stance, filesFound, hits };
}

export interface PullSummary {
  number: number;
  user: { login: string; type?: string } | null;
  author_association?: string;
  merged_at: string | null;
  closed_at?: string | null;
}

export interface MergeRateResult {
  sample: number;
  outsideClosed: number;
  outsideMerged: number;
  outsideMergeRate: number | null;
  insideClosed: number;
  insideMerged: number;
  recentOutsideMerges: number[];
  outsideUnmerged: number[];
  /** Outside PRs closed without the merge button whose change still landed through a commit (e.g. Copybara). */
  landedViaCommit?: { checked: number; landed: number[] };
  prCreation?: PrCreationResult;
}

export interface CreatedItem {
  created_at: string;
  user: { login: string; type?: string } | null;
  author_association?: string;
  pull_request?: unknown;
}

export interface PrCreationResult {
  outsideInRecentPulls: number;
  recentPulls: number;
  newestOutsidePullAt: string | null;
  newestIssueAt: string | null;
  likelyRestricted: boolean;
  /** Median number of days between the most recent outside pull requests, when there are enough of them. */
  typicalOutsideGapDays?: number | null;
  /** Outside pull requests used to arrive regularly but stopped recently: the restriction may be new. */
  possiblyRestricted?: boolean;
}

const DAY = 86_400_000;
/** Number of most recent gaps between outside pull requests that define the current pace. */
const RECENT_PACE = 8;

/**
 * GitHub can limit pull request creation to collaborators, and the API does not expose that setting.
 * Infer it: people keep opening issues, but no outside contributor has opened a pull request in a while.
 */
export function inferPrCreation(pullsByCreated: CreatedItem[], issuesByCreated: CreatedItem[], now: Date): PrCreationResult {
  const outside = pullsByCreated.filter((p) => !isBot(p.user) && !INSIDERS.has(p.author_association ?? ""));
  const issues = issuesByCreated.filter((i) => !i.pull_request && !isBot(i.user));
  const newestOutsidePullAt = outside[0]?.created_at ?? null;
  const newestIssueAt = issues[0]?.created_at ?? null;
  const age = (iso: string | null) => (iso ? (now.getTime() - Date.parse(iso)) / DAY : Infinity);
  const issuesActive = age(newestIssueAt) <= 14;
  const likelyRestricted = issuesActive && (outside.length === 0 ? pullsByCreated.length >= 20 : age(newestOutsidePullAt) > 45);
  const typicalOutsideGapDays = medianGapDays(outside.slice(0, RECENT_PACE + 1).map((p) => p.created_at));
  // A restriction switched on recently leaves too short a silence for the 45-day rule; compare with the usual pace instead.
  const silence = age(newestOutsidePullAt);
  const possiblyRestricted =
    !likelyRestricted &&
    issuesActive &&
    outside.length >= 5 &&
    typicalOutsideGapDays !== null &&
    silence >= 7 &&
    silence > 4 * Math.max(typicalOutsideGapDays, 1);
  return {
    outsideInRecentPulls: outside.length,
    recentPulls: pullsByCreated.length,
    newestOutsidePullAt,
    newestIssueAt,
    likelyRestricted,
    typicalOutsideGapDays,
    possiblyRestricted,
  };
}

function medianGapDays(createdDesc: string[]): number | null {
  if (createdDesc.length < 2) return null;
  const gaps: number[] = [];
  for (let i = 1; i < createdDesc.length; i++) gaps.push((Date.parse(createdDesc[i - 1]) - Date.parse(createdDesc[i])) / DAY);
  gaps.sort((a, b) => a - b);
  const mid = Math.floor(gaps.length / 2);
  const median = gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2;
  return Math.round(median * 10) / 10;
}

const INSIDERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export function isBot(user: PullSummary["user"]): boolean {
  if (!user) return true;
  return user.type === "Bot" || /\[bot\]$/.test(user.login);
}

export function outsideMergeRate(pulls: PullSummary[]): MergeRateResult {
  let outsideClosed = 0;
  let outsideMerged = 0;
  let insideClosed = 0;
  let insideMerged = 0;
  const recentOutsideMerges: number[] = [];
  const outsideUnmerged: number[] = [];
  const humans = pulls.filter((p) => !isBot(p.user));
  for (const p of humans) {
    const merged = p.merged_at !== null;
    if (INSIDERS.has(p.author_association ?? "")) {
      insideClosed++;
      if (merged) insideMerged++;
    } else {
      outsideClosed++;
      if (merged) {
        outsideMerged++;
        if (recentOutsideMerges.length < 5) recentOutsideMerges.push(p.number);
      } else {
        outsideUnmerged.push(p.number);
      }
    }
  }
  return {
    sample: humans.length,
    outsideClosed,
    outsideMerged,
    outsideMergeRate: outsideClosed ? Math.round((outsideMerged / outsideClosed) * 100) / 100 : null,
    insideClosed,
    insideMerged,
    recentOutsideMerges,
    outsideUnmerged,
  };
}

export interface IssueEvent {
  event: string;
  commit_id: string | null;
  actor: { login: string; type?: string } | null;
}

/**
 * True when a PR that was closed without the merge button still landed as a commit:
 * either it was closed by a commit, or a bot (such as copybara-service) referenced it from a commit.
 */
export function landedByCommit(events: IssueEvent[]): boolean {
  return events.some(
    (e) =>
      e.commit_id !== null &&
      (e.event === "closed" || (e.event === "referenced" && e.actor !== null && (isBot(e.actor) || /copybara/i.test(e.actor.login)))),
  );
}

export interface IssueData {
  number: number;
  state: string;
  title?: string;
  user: { login: string } | null;
  body: string | null;
  assignees?: { login: string }[];
}

export interface CommentData {
  user: { login: string } | null;
  body: string | null;
  created_at?: string;
}

export interface TimelineEvent {
  event?: string;
  source?: { issue?: { number: number; state: string; user?: { login: string } | null; pull_request?: unknown } };
}

export type ClaimStatus = "claimed" | "author-intends-to-fix" | "contested" | "free";

export interface ClaimResult {
  status: ClaimStatus;
  assignees: string[];
  openLinkedPulls: { number: number; author: string | null }[];
  closedLinkedPulls: number[];
  claimComments: { author: string | null; text: string }[];
  authorIntendsToFix: boolean;
}

const CLAIM =
  /\b(?:I(?:['’]m| am) (?:working on|on) (?:this|it)|I(?:['’]d| would) (?:like|love|be (?:happy|glad)) to (?:work on|take|fix|submit|open|send|tackle)|I (?:also |already )?have (?:a|the) (?:fix|patch|PR|branch)|(?:branch|patch|fix|PR) (?:is )?ready|assign (?:this |it )?to me|can I (?:take|work on|pick)|I can (?:take|pick up|work on|fix) (?:this|it)|let me (?:take|work on|fix)|I(?:['’]ll| will) (?:take|fix|open a PR|submit|send a PR|work on))/i;

export function analyzeClaims(issue: IssueData, comments: CommentData[], timeline: TimelineEvent[]): ClaimResult {
  const assignees = (issue.assignees ?? []).map((a) => a.login);
  const pulls = new Map<number, { number: number; state: string; author: string | null }>();
  for (const ev of timeline) {
    const src = ev.source?.issue;
    if (ev.event === "cross-referenced" && src && src.pull_request) {
      pulls.set(src.number, { number: src.number, state: src.state, author: src.user?.login ?? null });
    }
  }
  const openLinkedPulls = [...pulls.values()].filter((p) => p.state === "open").map(({ number, author }) => ({ number, author }));
  const closedLinkedPulls = [...pulls.values()].filter((p) => p.state !== "open").map((p) => p.number);
  const claimComments = comments
    .filter((c) => c.body && CLAIM.test(c.body))
    .map((c) => ({ author: c.user?.login ?? null, text: (c.body ?? "").replace(/\s+/g, " ").slice(0, 200) }));
  const authorIntendsToFix = CLAIM.test(`${issue.title ?? ""}\n${issue.body ?? ""}`);

  let status: ClaimStatus = "free";
  if (assignees.length || openLinkedPulls.length) status = "claimed";
  else if (authorIntendsToFix) status = "author-intends-to-fix";
  else if (claimComments.length) status = "contested";
  return { status, assignees, openLinkedPulls, closedLinkedPulls, claimComments, authorIntendsToFix };
}

export interface Verdict {
  recommendation: "go" | "caution" | "stop";
  reasons: string[];
}

export function verdict(policy: AiPolicyResult, merge: MergeRateResult, claim?: ClaimResult): Verdict {
  const reasons: string[] = [];
  let level = 0; // 0 go, 1 caution, 2 stop
  const raise = (to: number, why: string) => {
    level = Math.max(level, to);
    reasons.push(why);
  };

  if (policy.stance === "bans-ai") raise(2, "The repository's contribution docs reject AI-written contributions.");
  else if (policy.stance === "restricts-ai") raise(1, "The repository has AI rules (disclosure, trailers or a dedicated policy); read them before opening a PR.");
  else if (policy.stance === "welcomes-agents") reasons.push("The repository ships guidance for coding agents.");

  if (merge.prCreation?.likelyRestricted) {
    const since = merge.prCreation.newestOutsidePullAt
      ? `since ${merge.prCreation.newestOutsidePullAt.slice(0, 10)}`
      : `in the last ${merge.prCreation.recentPulls} pull requests`;
    raise(2, `No outside contributor has opened a pull request ${since} while issues keep arriving; pull request creation is probably limited to collaborators.`);
  } else if (merge.prCreation?.possiblyRestricted && merge.prCreation.newestOutsidePullAt) {
    const { newestOutsidePullAt, typicalOutsideGapDays } = merge.prCreation;
    raise(
      1,
      `Outside contributors usually open a pull request every ${typicalOutsideGapDays} days, but none has since ${newestOutsidePullAt.slice(0, 10)}; pull request creation may have been limited to collaborators recently.`,
    );
  }

  if (merge.outsideMergeRate === null) raise(1, "No closed pull requests from outside contributors in the sample.");
  else if (merge.outsideMerged === 0 && merge.landedViaCommit && merge.landedViaCommit.landed.length > 0) {
    const { checked, landed } = merge.landedViaCommit;
    reasons.push(
      `Outside pull requests are closed rather than merged, but ${landed.length} of ${checked} checked landed through a commit (for example via Copybara), so contributions are accepted.`,
    );
  } else if (merge.outsideMerged === 0) raise(2, `None of the last ${merge.outsideClosed} closed outside pull requests were merged.`);
  else if (merge.outsideMergeRate < 0.2)
    raise(1, `Only ${merge.outsideMerged} of the last ${merge.outsideClosed} closed outside pull requests were merged.`);
  else reasons.push(`${merge.outsideMerged} of the last ${merge.outsideClosed} closed outside pull requests were merged.`);

  if (claim) {
    if (claim.status === "claimed") raise(2, "The issue is assigned or already has an open pull request.");
    else if (claim.status === "author-intends-to-fix") raise(2, "The issue author says they will fix it.");
    else if (claim.status === "contested") raise(1, "Someone asked to work on the issue in the comments.");
  }

  return { recommendation: (["go", "caution", "stop"] as const)[level], reasons };
}

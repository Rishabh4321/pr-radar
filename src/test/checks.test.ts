import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeAiPolicy, analyzeClaims, inferPrCreation, landedByCommit, outsideMergeRate, verdict, type CreatedItem, type PullSummary } from "../checks.js";

test("a line that rejects LLM-written code is a ban", () => {
  const r = analyzeAiPolicy([
    {
      path: "README.md",
      text: "**AI POLICY:** YosysHQ [doesn't accept LLM-written code, comments or commit messages](https://example.com).\nWe won't pay for PRs that break this rule.",
    },
  ]);
  assert.equal(r.stance, "bans-ai");
  assert.equal(r.hits[0].kind, "ban");
  assert.equal(r.hits[0].line, 1);
});

test("a rule about AI co-author trailers is a restriction, not a ban", () => {
  const r = analyzeAiPolicy([
    { path: "CONTRIBUTING.md", text: "1. No commit message includes a `Co-Authored-By:` trailer for an AI assistant." },
  ]);
  assert.equal(r.stance, "restricts-ai");
});

test("an AGENTS.md without rules means the project welcomes agents", () => {
  const r = analyzeAiPolicy([{ path: "AGENTS.md", text: "# Agent guidance\nRun the tests before you open a PR." }]);
  assert.equal(r.stance, "welcomes-agents");
});

test("words that merely contain 'ai' are not matched", () => {
  const r = analyzeAiPolicy([
    { path: "CONTRIBUTING.md", text: "The maintainers said they do not accept pull requests without tests.\nKeep the main branch green." },
  ]);
  assert.equal(r.stance, "no-policy-found");
  assert.deepEqual(r.hits, []);
});

const pull = (number: number, association: string, merged: boolean, login = `user${number}`): PullSummary => ({
  number,
  user: { login, type: "User" },
  author_association: association,
  merged_at: merged ? "2026-12-01T00:00:00Z" : null,
});

test("merge rate counts outside contributors and ignores bots", () => {
  const r = outsideMergeRate([
    pull(1, "CONTRIBUTOR", true),
    pull(2, "FIRST_TIME_CONTRIBUTOR", false),
    pull(3, "NONE", false),
    pull(4, "MEMBER", true),
    { number: 5, user: { login: "dependabot[bot]", type: "Bot" }, author_association: "NONE", merged_at: null },
  ]);
  assert.equal(r.sample, 4);
  assert.equal(r.outsideClosed, 3);
  assert.equal(r.outsideMerged, 1);
  assert.equal(r.outsideMergeRate, 0.33);
  assert.deepEqual(r.recentOutsideMerges, [1]);
  assert.equal(r.insideMerged, 1);
});

test("a repository that closes every outside PR gets a stop", () => {
  const merge = outsideMergeRate(Array.from({ length: 20 }, (_, i) => pull(i + 1, "CONTRIBUTOR", false)));
  const v = verdict(analyzeAiPolicy([]), merge);
  assert.equal(v.recommendation, "stop");
  assert.match(v.reasons.join(" "), /None of the last 20/);
});

test("a PR referenced by a Copybara commit counts as landed", () => {
  assert.equal(
    landedByCommit([
      { event: "referenced", commit_id: "03ea734", actor: { login: "copybara-service[bot]", type: "Bot" } },
      { event: "closed", commit_id: null, actor: { login: "adk-bot", type: "Bot" } },
    ]),
    true,
  );
  assert.equal(landedByCommit([{ event: "closed", commit_id: "abc", actor: { login: "maintainer" } }]), true);
  assert.equal(
    landedByCommit([
      { event: "referenced", commit_id: "def", actor: { login: "someone-else" } },
      { event: "closed", commit_id: null, actor: { login: "maintainer" } },
    ]),
    false,
  );
});

test("outside PRs that land through commits are not a stop", () => {
  const merge = outsideMergeRate(Array.from({ length: 10 }, (_, i) => pull(i + 1, "CONTRIBUTOR", false)));
  assert.deepEqual(merge.outsideUnmerged, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  merge.landedViaCommit = { checked: 10, landed: [1, 2, 3] };
  const v = verdict(analyzeAiPolicy([]), merge);
  assert.equal(v.recommendation, "go");
  assert.match(v.reasons.join(" "), /3 of 10 checked landed through a commit/);
});

const now = new Date("2026-12-24T12:00:00Z");
const item = (created_at: string, association: string, extra: Partial<CreatedItem> = {}): CreatedItem => ({
  created_at,
  user: { login: "someone", type: "User" },
  author_association: association,
  ...extra,
});

test("no outside pull request among recent ones while issues arrive means creation is restricted", () => {
  const pulls = Array.from({ length: 30 }, () => item("2026-12-20T00:00:00Z", "MEMBER"));
  const issues = [item("2026-12-23T00:00:00Z", "NONE")];
  const r = inferPrCreation(pulls, issues, now);
  assert.equal(r.likelyRestricted, true);
  const v = verdict(analyzeAiPolicy([]), { ...outsideMergeRate([pull(1, "CONTRIBUTOR", true)]), prCreation: r });
  assert.equal(v.recommendation, "stop");
  assert.match(v.reasons.join(" "), /probably limited to collaborators/);
});

test("an old newest outside pull request with fresh issues means creation is restricted", () => {
  const r = inferPrCreation([item("2026-09-17T00:00:00Z", "NONE")], [item("2026-12-22T00:00:00Z", "NONE")], now);
  assert.equal(r.likelyRestricted, true);
  assert.equal(r.newestOutsidePullAt, "2026-09-17T00:00:00Z");
});

test("recent outside pull requests or a quiet issue tracker are not flagged", () => {
  assert.equal(inferPrCreation([item("2026-12-24T00:00:00Z", "NONE")], [item("2026-12-24T00:00:00Z", "NONE")], now).likelyRestricted, false);
  assert.equal(inferPrCreation([item("2026-06-01T00:00:00Z", "NONE")], [item("2026-07-01T00:00:00Z", "NONE")], now).likelyRestricted, false);
  // pull requests returned by the issues endpoint are not issues
  assert.equal(
    inferPrCreation([item("2026-06-01T00:00:00Z", "NONE")], [item("2026-12-23T00:00:00Z", "NONE", { pull_request: {} })], now).likelyRestricted,
    false,
  );
});

test("outside pull requests that stop after a steady pace are flagged as a possible new restriction", () => {
  const steady = ["2026-12-12", "2026-12-10", "2026-12-08", "2026-12-06", "2026-12-04", "2026-12-02"].map((d) => item(`${d}T00:00:00Z`, "NONE"));
  const pulls = [item("2026-12-20T00:00:00Z", "COLLABORATOR"), ...steady];
  const r = inferPrCreation(pulls, [item("2026-12-23T00:00:00Z", "NONE")], now);
  assert.equal(r.likelyRestricted, false);
  assert.equal(r.typicalOutsideGapDays, 2);
  assert.equal(r.possiblyRestricted, true);
  const v = verdict(analyzeAiPolicy([]), { ...outsideMergeRate([pull(1, "CONTRIBUTOR", true)]), prCreation: r });
  assert.equal(v.recommendation, "caution");
  assert.match(v.reasons.join(" "), /every 2 days, but none has since 2026-12-12/);
});

test("only the recent pace of outside pull requests counts", () => {
  const recent = ["2026-12-12", "2026-12-11", "2026-12-10", "2026-12-09", "2026-12-08", "2026-12-07", "2026-12-06", "2026-12-05", "2026-12-04"];
  const older = ["2026-10-01", "2026-08-01", "2026-06-01", "2026-04-01"];
  const pulls = [...recent, ...older].map((d) => item(`${d}T00:00:00Z`, "NONE"));
  const r = inferPrCreation(pulls, [item("2026-12-23T00:00:00Z", "NONE")], now);
  assert.equal(r.typicalOutsideGapDays, 1);
  assert.equal(r.possiblyRestricted, true);
});

test("a slow but usual pace of outside pull requests is not flagged", () => {
  const slow = ["2026-12-10", "2026-11-20", "2026-10-30", "2026-10-10", "2026-09-20"].map((d) => item(`${d}T00:00:00Z`, "NONE"));
  assert.equal(inferPrCreation(slow, [item("2026-12-23T00:00:00Z", "NONE")], now).possiblyRestricted, false);
});

test("an issue whose author offers to send the fix is not free", () => {
  const r = analyzeClaims(
    {
      number: 8902,
      state: "open",
      user: { login: "reporter" },
      body: "I would be happy to submit a focused pull request with regression tests if the maintainers agree.",
    },
    [],
    [],
  );
  assert.equal(r.status, "author-intends-to-fix");
});

test("an open cross-referenced PR marks the issue as claimed", () => {
  const r = analyzeClaims(
    { number: 1, state: "open", user: null, body: "Crash on empty input.", assignees: [] },
    [{ user: { login: "someone" }, body: "Can I take this?" }],
    [
      { event: "cross-referenced", source: { issue: { number: 7, state: "open", user: { login: "dev" }, pull_request: {} } } },
      { event: "cross-referenced", source: { issue: { number: 3, state: "closed", pull_request: {} } } },
      { event: "cross-referenced", source: { issue: { number: 9, state: "open" } } },
    ],
  );
  assert.equal(r.status, "claimed");
  assert.deepEqual(r.openLinkedPulls, [{ number: 7, author: "dev" }]);
  assert.deepEqual(r.closedLinkedPulls, [3]);
  assert.equal(r.claimComments.length, 1);
});

test("a comment asking for the issue makes it contested", () => {
  const r = analyzeClaims(
    { number: 2, state: "open", user: null, body: "Typo in docs." },
    [{ user: { login: "a" }, body: "I'd like to work on this, please assign it to me." }],
    [],
  );
  assert.equal(r.status, "contested");
});

test("phrases seen on real issues count as claims", () => {
  const issue = (body: string) => ({ number: 3, state: "open", user: null, body });
  assert.equal(analyzeClaims(issue("I also have a patch for both paths, with regression tests."), [], []).status, "author-intends-to-fix");
  assert.equal(analyzeClaims({ ...issue("Adds the locale."), title: "Add Sinhala (`si`) locale: branch ready" }, [], []).status, "author-intends-to-fix");
  assert.equal(
    analyzeClaims(issue("Bug."), [{ user: { login: "b" }, body: "I can take this too — propagating part regex flags." }], []).status,
    "contested",
  );
  assert.equal(analyzeClaims(issue("The fix is unclear to me."), [], []).status, "free");
});

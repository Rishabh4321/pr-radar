#!/usr/bin/env node
// Usage: pr-radar-scan owner/repo [owner/repo ...] [--json]
// Prints a Markdown table (or JSON) with the pr-radar verdict for each repository.
import { GitHub } from "./github.js";
import { assess, assertRepo, type Assessment } from "./radar.js";
import { toMarkdown, toRow } from "./report.js";

async function main(argv: string[]) {
  const json = argv.includes("--json");
  const repos = argv.filter((a) => !a.startsWith("--"));
  if (repos.length === 0) {
    console.error("usage: pr-radar-scan owner/repo [owner/repo ...] [--json]");
    process.exit(2);
  }
  repos.forEach(assertRepo);
  const gh = new GitHub();
  const results: Assessment[] = [];
  for (const repo of repos) {
    try {
      results.push(await assess(gh, repo));
    } catch (err) {
      console.error(`${repo}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (json) console.log(JSON.stringify(results, null, 2));
  else console.log(toMarkdown(results.map(toRow), new Date().toISOString().slice(0, 10)));
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err);
  process.exit(1);
});

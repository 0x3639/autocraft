// `merge`: the merge queue's report and its dry-run switch, per repo.
import { openDb } from "../db/open.ts";
import { loadRepoScopes } from "../data/control/index.ts";
import { loadMergeReportData } from "../data/merge/index.ts";
import { mergeDryRun, setMergeDryRun } from "./dry-run.ts";
import { MERGE_CHECK_NAME, mergeCheckOn } from "./check.ts";
import { mergeReport, reportText } from "./report.ts";

const USAGE = "usage: merge report --repo R [--days N] [--json] | merge dry-run --repo R [on|off]";
/** How far before the window the report reads approvals, cars and the default branch's heads, for PRs merged early in it. */
const LOOKBACK_DAYS = 7;
const DAY_MS = 24 * 3600_000;

function parse(args: string[]): { sub: string; repo: string; days: number; json: boolean; rest: string[] } {
  const [sub, ...more] = args;
  const out = { sub: sub ?? "", repo: "", days: 14, json: false, rest: [] as string[] };
  for (let i = 0; i < more.length; i++) {
    const a = more[i]!;
    if (a === "--repo") out.repo = more[++i] ?? "";
    else if (a === "--days") out.days = Number(more[++i]);
    else if (a === "--json") out.json = true;
    else out.rest.push(a);
  }
  if (!out.repo || !Number.isInteger(out.days) || out.days < 1 || out.days > 90) throw new Error(USAGE);
  return out;
}

export const commands = {
  merge: {
    summary: "merge report --repo R [--days N] [--json]: the repo's merge queue report per day; merge dry-run --repo R [on|off]: show or set its dry run",
    async run(args: string[]): Promise<void> {
      const a = parse(args);
      const db = await openDb();
      if (!(await loadRepoScopes(db, [a.repo])).has(a.repo)) throw new Error(`${a.repo} is not tracked`);
      if (a.sub === "report" && !a.rest.length) {
        const until = new Date();
        const since = new Date(until.getTime() - a.days * DAY_MS);
        const data = await loadMergeReportData(db, a.repo, new Date(since.getTime() - LOOKBACK_DAYS * DAY_MS).toISOString(), since.toISOString());
        const r = mergeReport(a.repo, data, { since: since.toISOString(), until: until.toISOString() });
        console.log(a.json ? JSON.stringify(r, null, 2) : reportText(r));
        return;
      }
      if (a.sub === "dry-run" && a.rest.length <= 1 && (!a.rest.length || a.rest[0] === "on" || a.rest[0] === "off")) {
        if (a.rest.length) await setMergeDryRun(db, a.repo, a.rest[0] === "on", "cli");
        const dry = await mergeDryRun(db, a.repo);
        console.log(`${a.repo}: merge queue ${dry ? "in dry run: nothing is pushed, opened or merged" : "live"}`);
        // No check is written in dry run: a ruleset that requires the check keeps every PR from merging, people's merges included.
        if (dry && (await mergeCheckOn(db, a.repo))) console.log(`${a.repo}: the "${MERGE_CHECK_NAME}" check is on and not posted in dry run; a ruleset that requires it blocks people's merges too`);
        return;
      }
      throw new Error(USAGE);
    },
  },
};

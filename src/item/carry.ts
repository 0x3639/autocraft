// Carrying a fork's pull request (ItemRow.carry). GitHub refuses AutoCraft's push to the author's branch for good (a workflow
// change on a fork, which no GitHub App may push; a fork that allows no edits by maintainers), and a person started or approved work
// that needs the push. The writer of the `carry-pr` effect pushes the PR's head, unchanged, to AutoCraft's own branch in the base
// repository (the pipeline account's fork on the legacy identity), opens a pull request from it that credits the author, moves the
// item's work there (ItemEvent `carried`) and closes the carried PR with a comment that links the new one. The new PR then goes
// through the pipeline like any other, and AutoCraft pushes to its branch. Every step is safe to repeat: the open adopts the PR an
// earlier try opened, the event is applied once, and a PR that is no longer open counts as closed.
import type { Db } from "../db/index.ts";
import type { Effect, EffectRow } from "../effects/contract.ts";
import type { EffectWriters } from "../effects/outbox.ts";
import { InfraError } from "../effects/infra.ts";
import { itemId, startedByPerson, type Carried, type ItemEvent, type ItemKey, type ItemRow } from "./contract.ts";
import { eventApplied, loadItemRow } from "../data/item/index.ts";
import { loadItems, loadRepos } from "../data/mirror/index.ts";
import { guardRepo, type GuardedRepo } from "../github/guard.ts";
import { ghCloseCarried, ghOpenPr, httpStatus, pushCarryBranch, type Writer } from "../github/write.ts";
import { forkOf } from "../github/fork.ts";
import { ownPrSelect } from "../github/adopt.ts";
import { pipelineActor } from "../github/pipeline-account.ts";
import { exec as realExec, fixupDir, Git, type Exec, type ExecResult } from "../github/git.ts";
import { Client, ONE_QUERY, writeItemNode, type Querier } from "../mirror.ts";
import { ownerOf, slugOf } from "../owners.ts";
import { emit } from "./events.ts";

type CarryEffect = Extract<Effect, { kind: "carry-pr" }>;
export type CarryOpened = { number: number; url: string };

/** The key of the `carried` event the carrying PR gets: once per carried PR. */
export const carriedKey = (from: ItemKey): string => `carried:${itemId(from)}`;

/** GitHub's side of a carry. */
export type CarryGithub = {
  /** Pushes `head` to `branch` and opens the pull request from it, or adopts the open one an earlier try opened. */
  open(db: Db, o: { item: ItemKey; head: string; branch: string; base: string; title: string; body: string }): Promise<CarryOpened>;
  /** Reads the PR into the mirror; true when the mirror has it with its head. */
  mirror(db: Db, pr: ItemKey): Promise<boolean>;
  /** Closes the carried PR with `text`; `not-open` when GitHub had it closed already. */
  close(db: Db, item: ItemKey, text: string): Promise<"closed" | "not-open">;
};

export type CarryDeps = {
  github: CarryGithub;
  /** Sends the `carried` event (emit). */
  send: (db: Db, event: ItemEvent) => Promise<void>;
  applied: (db: Db, item: ItemKey, key: string) => Promise<boolean>;
  now: () => Date;
};

const short = (sha: string): string => sha.slice(0, 7);

/** The new PR's description: who it carries and why, then the carried PR's own description. */
export function carryBody(from: number, author: string | null, why: string, body: string | null): string {
  const by = author ? ` by @${author}` : "";
  const lines = [
    `Carries #${from}${by}, whose commits it keeps.`,
    "",
    `AutoCraft cannot push to the branch of #${from}: ${why}. This pull request holds that branch's commits unchanged on AutoCraft's side, and the work started on #${from} goes on here.`,
  ];
  if (body?.trim()) lines.push("", "---", "", body.trim());
  return lines.join("\n");
}

/** The carried PR's closing comment. */
export const closeText = (to: CarryOpened, why: string): string =>
  `Carried in #${to.number}, which keeps the commits of this pull request: AutoCraft cannot push to its branch (${why}). The work goes on there.`;

/** The carried PR's work, as the carrying PR takes it over. */
export const movedOf = (row: ItemRow): Carried => ({
  goal: row.goal, fullReview: row.fullReview, afterReview: row.afterReview, started: row.started, approved: row.approved, acceptedHead: row.acceptedHead,
  seenHead: row.seenHead, weight: row.weight, parts: row.parts, requests: row.requests, updateFirst: row.updateFirst ?? null,
});

/**
 * Opens the carrying PR, moves the work there and closes the carried PR. Nothing is written once the PR is no longer carried at the
 * effect's head (someone pushed), nobody started or approved it any more, or it is not open. A PR the mirror or the core has not taken
 * yet is retried, so the carried PR is closed only once its work is on the new one.
 */
export async function writeCarry(db: Db, e: CarryEffect, _row: EffectRow, d: CarryDeps): Promise<{ skipped: string } | CarryOpened> {
  const row = await loadItemRow(db, e.item);
  const carry = row?.carry;
  if (!row || !carry || carry.head !== e.head) return { skipped: `${itemId(e.item)} is not carried at ${short(e.head)} any more` };
  if (!startedByPerson(row)) return { skipped: `nobody started or approved ${itemId(e.item)} any more` };
  const pr = (await loadItems(db, [e.item], "full")).get(itemId(e.item));
  if (!pr || pr.kind !== "pr" || pr.state !== "OPEN") return { skipped: `${itemId(e.item)} is not open` };
  if (pr.head_oid !== e.head) return { skipped: `the head of ${itemId(e.item)} moved to ${short(pr.head_oid ?? "")}` };
  // A carried PR carried again still credits the person who wrote the commits.
  const author = row.carriedFrom?.author ?? pr.author ?? null;
  const base = pr.base_ref ?? (await loadRepos(db, { names: [e.item.repo] })).get(e.item.repo)?.default_branch ?? "main";
  const opened = await d.github.open(db, {
    item: e.item, head: e.head, branch: e.branch, base, title: pr.title?.trim() || `Carries #${e.item.number}`, body: carryBody(e.item.number, author, carry.why, pr.body),
  });
  const to: ItemKey = { repo: e.item.repo, number: opened.number };
  if (!(await d.github.mirror(db, to))) throw new InfraError("github", `${itemId(to)} is not in the mirror yet`);
  const key = carriedKey(e.item);
  if (!(await d.applied(db, to, key))) {
    await d.send(db, { kind: "carried", item: to, at: d.now().toISOString(), key, from: e.item, author, moved: movedOf(row) });
    if (!(await d.applied(db, to, key))) throw new InfraError("github", `${itemId(to)} does not carry the work of ${itemId(e.item)} yet`);
  }
  await d.github.close(db, e.item, closeText(opened, carry.why));
  return opened;
}

/** The writer, for installEffectWriters. */
export function carryWriters(deps?: Partial<CarryDeps>): Pick<EffectWriters, "carry-pr"> {
  const d: CarryDeps = { github: deps?.github ?? githubOf(), send: deps?.send ?? ((db, ev) => emit(db, ev)), applied: deps?.applied ?? eventApplied, now: deps?.now ?? (() => new Date()) };
  return { "carry-pr": (db, e, row) => writeCarry(db, e, row, d) };
}

// ---- GitHub ---------------------------------------------------------------------------------------------------------------

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, 300);
const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/(\d+)$/;

/** A failed write: GitHub's refusal is final, anything else is retried by the outbox. */
function failed(what: string, r: ExecResult): Error {
  const why = `${what}: ${oneLine(r.stderr || r.stdout) || `exit code ${r.code}`}`;
  const status = httpStatus(r);
  return status !== null && status >= 400 && status < 500 && status !== 429 ? new Error(why) : new InfraError("github", why);
}

/** The repo grant of the PR's merge, which the carry serves: the writer checked that a person started or approved the PR. */
async function grantOf(db: Db, repo: string): Promise<GuardedRepo> {
  const g = await guardRepo(db, repo, "merge", "pipeline", undefined, { members: [{ ok: true }] });
  if ("refused" in g) throw new Error(g.refused);
  return g;
}

/** GitHub through src/github/write.ts: the head is fetched into the cached bare clone and pushed to AutoCraft's own branch. */
export function githubOf(o: { exec?: Exec; root?: string; querier?: () => Querier } = {}): CarryGithub {
  const run = o.exec ?? realExec;
  const root = o.root ?? fixupDir();
  let client: Querier | undefined;
  const querier = o.querier ?? (() => (client ??= new Client(1000)));
  const w = (db: Db): Writer => ({ db, login: "carry" });

  return {
    async open(db, c) {
      const repo = c.item.repo;
      const g = await grantOf(db, repo);
      const fork = await forkOf(w(db), g, run, (await pipelineActor(db, repo, run)).login, repo);
      const owner = fork.split("/")[0]!;
      const sel = await ownPrSelect(db, repo, [owner], c.base);
      const find = async (): Promise<CarryOpened | null> => {
        const r = await run("gh", ["pr", "list", "--repo", slugOf(repo), "--state", "open", "--head", c.branch, "--json", sel.json, "--jq", sel.jq]);
        const url = r.code === 0 ? r.stdout.trim().split("\n")[0] ?? "" : "";
        const m = PR_URL.exec(url);
        return m ? { number: Number(m[1]), url } : null;
      };
      const found = await find();
      if (found) return found;
      const git = new Git(run, root, repo);
      await git.init();
      if (!(await git.fetchCommit(ownerOf(repo), repo, c.head))) throw new InfraError("github", `${itemId(c.item)}: the head ${short(c.head)} could not be fetched`);
      const push = await pushCarryBranch(w(db), g, git, { repo, number: c.item.number, remote: fork, branch: c.branch, sha: c.head }, { fork });
      if (push.code !== 0) throw failed(`${itemId(c.item)}: the carry branch was not pushed`, push);
      const pr = await ghOpenPr(w(db), g, run, "carry-pr", { repo, target: itemId(c.item), base: c.base, head: `${owner}:${c.branch}`, title: c.title, body: c.body },
        { by: "fixed" }, { branch: c.branch, head: c.head, carries: c.item.number });
      const url = pr.stdout.trim().split("\n").pop() ?? "";
      const m = PR_URL.exec(url);
      if (pr.code === 0 && m) return { number: Number(m[1]), url };
      // A create whose answer was lost may have opened it.
      const again = await find();
      if (again) return again;
      throw failed(`${itemId(c.item)}: the carrying pull request was not opened`, pr);
    },

    async mirror(db, pr) {
      const has = async () => !!(await loadItems(db, [pr], "pr")).get(itemId(pr))?.head_oid;
      if (await has()) return true;
      const sentAt = new Date();
      const data = await querier().query(ONE_QUERY, { owner: ownerOf(pr.repo), name: pr.repo, number: pr.number }) as { repository?: { issueOrPullRequest?: Parameters<typeof writeItemNode>[2] } };
      await writeItemNode(db, pr.repo, data.repository?.issueOrPullRequest, sentAt);
      return await has();
    },

    async close(db, item, text) {
      const g = await grantOf(db, item.repo);
      const closed = await ghCloseCarried(w(db), g, run, item, { by: "fixed" }, text);
      if (closed.code === 0) return "closed";
      const state = await run("gh", ["pr", "view", String(item.number), "--repo", slugOf(item.repo), "--json", "state", "--jq", ".state"]);
      if (state.code !== 0 || state.stdout.trim() === "OPEN") throw failed(`${itemId(item)}: the carried pull request was not closed`, closed);
      return "not-open";
    },
  };
}

// The fake GitHub (design 10.2). People's actions and the core's writes go into the kept mirror tables (items, comments,
// pr_commits, pr_checks, main_ci, merges, own_pushes) and send the events a webhook or poll would. The core reaches it
// through three seams: the gate's push, the effect sender and the merge adapter.
import type { EffectOutcome, EffectRow } from "../../src/effects/contract.ts";
import type { EffectSender } from "../../src/effects/outbox.ts";
import { AUTO_RULE, itemId, refs, type FailingTest, type ItemKey } from "../../src/item/contract.ts";
import type { MergeAdapter, MergeEvent, MergePass, MergeQueue } from "../../src/merge/adapter.ts";
import type { GateDeps } from "../../src/task/gate.ts";
import type { Surface } from "../../src/item/contract.ts";
import { setRepoSwitches } from "../../src/data/control/repos.ts";
import type { FakeGithub } from "./contract.ts";
import { send, sha, SIM_APP, SIM_CHECK, SIM_MENTION, simRunId, type ItemSim, type RepoSim, type SimState, type Write } from "./world.ts";

export type SimGithub = FakeGithub & {
  /** Adds a tracked repo with a green default branch. */
  repo(name: string, o?: { ciMs?: number; defaultBranch?: string }): Promise<RepoSim>;
  /** A maintainer: signed in to AutoCraft, write access on `repos`, a user token for writes made as them. */
  maintainer(login: string, repos: string[]): Promise<void>;
  /** The text a person sends on another surface (Discord, the agent, the dashboard): the same request() as a comment. */
  command(item: ItemKey, login: string, text: string, via?: Exclude<Surface, "github">): Promise<void>;
  /** A person merges or closes the item on GitHub. */
  mergeByHand(item: ItemKey, by: string): Promise<void>;
  close(item: ItemKey, by: string): Promise<void>;
  draft(item: ItemKey, draft: boolean): Promise<void>;
  /** A person signs in to AutoCraft: writes made as them can run. */
  signIn(login: string): Promise<void>;
  /** A person's user token stops refreshing: writes made as them wait until they sign in again. */
  signOut(login: string): Promise<void>;
  /** A circuit breaker (a stage_trips key, `<stage>:<repo>`) trips, or a person resumes it. */
  breaker(key: string, tripped: boolean): Promise<void>;
  /** A maintainer flips the repo's switch for automatic work. */
  switchRepo(repo: string, on: boolean, by: string): Promise<void>;
  /** The next batch CI of the repo fails. */
  failNextBatch(repo: string): void;
  /**
   * While on, GitHub refuses AutoCraft's approval of the item's fork runs (the identity lacks the permission). Turned off, a
   * person approves the runs waiting at the head on GitHub and CI runs.
   */
  refuseApprovals(item: ItemKey, on: boolean): Promise<void>;
  item(item: ItemKey): ItemSim;
  /** The seams the core writes through. */
  gatePush: GateDeps["push"];
  sendEffect: EffectSender;
  mergeAdapter: MergeAdapter;
};

/** A login's stable fake GitHub id. */
export function githubId(login: string): number {
  let h = 7;
  for (const c of login) h = (h * 31 + c.charCodeAt(0)) % 2_000_000_000;
  return h + 1000;
}

type BatchSim = { id: number; repo: string; members: { item: ItemKey; head: string }[]; ciDoneAt: number; red: boolean };

export function fakeGithub(state: SimState, ciMsDefault: number): SimGithub {
  const { q, clock } = state;
  const now = () => clock.now();
  const batches = new Map<string, BatchSim>();
  const failBatch = new Set<string>();
  const refusing = new Set<string>();
  let batchSeq = 0;

  const repoOf = (name: string): RepoSim => {
    const r = state.repos.get(name);
    if (!r) throw new Error(`sim: repo ${name} is not set up`);
    return r;
  };
  const itemOf = (k: ItemKey): ItemSim => {
    const it = state.items.get(itemId(k));
    if (!it) throw new Error(`sim: no item ${itemId(k)}`);
    return it;
  };
  const record = (w: Omit<Write, "at">): void => { state.writes.push({ at: now(), ...w }); };

  // ---- mirror writes

  const writeChecks = async (it: ItemSim, head: string, ci: { state: "green" | "red" | "pending"; failing: FailingTest[]; transient: boolean; awaiting?: boolean }): Promise<void> => {
    it.ci.set(head, ci);
    if (it.head !== head || it.state !== "open") return;
    const overall = ci.state === "green" ? "success" : ci.state === "red" ? "failure" : "pending";
    const check = {
      name: SIM_CHECK,
      state: overall,
      ...(ci.awaiting ? { conclusion: "action_required" } : ci.state === "red" && ci.transient ? { conclusion: "timed_out" } : {}),
      // GitHub names a failed check's workflow run (src/github/pr-checks.ts); a rerun keeps it.
      ...(ci.state === "red" ? { run: simRunId(head) } : {}),
      ...(ci.failing.length ? { tests: ci.failing } : {}),
    };
    const row = { repo: it.key.repo, number: it.key.number, head_oid: head, state: "OPEN", is_draft: it.draft ? 1 : 0, overall, checks: JSON.stringify([check]), mergeable: it.mergeable.toUpperCase(), maintainer_can_modify: it.fork ? 0 : 1, fetched_at: now() };
    const { repo: _r, number: _n, ...set } = row;
    await q.run(q.k.insertInto("main.pr_checks").values(row).onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(set)));
    await q.run(q.k.updateTable("main.items").set({ ci_state: overall.toUpperCase(), updated_at: now() }).where("repo", "=", it.key.repo).where("number", "=", it.key.number));
    await send(state, { item: it.key, at: now(), key: `checks:${head}:${state.seq++}`, kind: "checks-changed", head });
  };

  /** The fork's runs at `head` as the checks sync records them (ci_run_approvals): waiting, approved, or refused to AutoCraft. */
  const writeRuns = async (it: ItemSim, head: string, o: { waiting: boolean; denied?: boolean }): Promise<void> => {
    const run = { id: simRunId(head), name: SIM_CHECK, event: "pull_request" };
    // An approved run is settled at once: the sim's CI result at the head is what follows.
    const row = { repo: it.key.repo, number: it.key.number, head_oid: head, cross_repo: 1, runs: JSON.stringify(o.waiting ? [run] : []), approved: "[]", reread: 0, failed: JSON.stringify(o.denied ? { denied: 1 } : {}), checked_at: now(), approved_at: o.waiting ? null : now() };
    const { repo: _r, number: _n, ...set } = row;
    await q.run(q.k.insertInto("main.ci_run_approvals").values(row).onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(set)));
  };

  /** CI starts at a new head: pending now, green after the repo's CI time unless the scenario gives a result. */
  const ciStarts = async (it: ItemSim, head: string): Promise<void> => {
    if (it.fork && it.author !== SIM_APP) {
      it.awaitingApproval.add(head);
      await writeRuns(it, head, { waiting: true });
      await writeChecks(it, head, { state: "pending", failing: [], transient: false, awaiting: true });
      return;
    }
    await runCi(it, head, repoOf(it.key.repo).ciMs);
  };
  const runCi = async (it: ItemSim, head: string, ms: number): Promise<void> => {
    await writeChecks(it, head, { state: "pending", failing: [], transient: false });
    clock.at(clock.ms() + ms, async () => {
      if (!it.scripted.has(head) && it.head === head) await writeChecks(it, head, { state: "green", failing: [], transient: false });
    });
  };

  const moveHead = async (it: ItemSim, head: string, by: string | null): Promise<void> => {
    it.head = head;
    it.heads.push({ sha: head, by, at: now() });
    await q.run(q.k.updateTable("main.items").set({ head_oid: head, updated_at: now() }).where("repo", "=", it.key.repo).where("number", "=", it.key.number));
    await q.run(q.k.insertInto("main.pr_commits").values({ repo: it.key.repo, number: it.key.number, oid: head, committed_at: now(), author: by ?? SIM_APP, first_seen_at: now() }).onConflict((oc) => oc.doNothing()));
    await send(state, { item: it.key, at: now(), key: `head:${head}`, kind: "head-moved", head, own: by === null, pusher: by });
    await ciStarts(it, head);
  };

  const ended = async (it: ItemSim, how: "merged" | "closed", by: string | null, mergeSha: string | null): Promise<void> => {
    it.state = how;
    await q.run(q.k.updateTable("main.items").set(how === "merged" ? { state: "MERGED", merged_at: now(), merged_by: by, closed_at: now(), updated_at: now() } : { state: "CLOSED", closed_at: now(), updated_at: now() }).where("repo", "=", it.key.repo).where("number", "=", it.key.number));
    if (how === "merged") {
      const r = repoOf(it.key.repo);
      r.mainHead = sha(state, `${r.name}:main`);
      await writeMainCi(r, r.mainRed, []);
      await send(state, { item: it.key, at: now(), key: `merged:${mergeSha}`, kind: "merged", by, sha: mergeSha });
      const issue = it.closes ? state.items.get(itemId(it.closes)) : undefined;
      if (issue?.state === "open") await ended(issue, "closed", by, null);
    } else {
      await send(state, { item: it.key, at: now(), key: `closed:${now()}`, kind: "closed", by });
    }
  };

  const writeMainCi = async (r: RepoSim, red: boolean, failing: FailingTest[]): Promise<void> => {
    const st = red ? "failure" : "success";
    const row = { repo: r.name, head_sha: r.mainHead, branch: r.defaultBranch, state: st, failing: JSON.stringify(red ? [{ name: SIM_CHECK, url: null }] : []), checks: JSON.stringify([{ name: SIM_CHECK, state: st, url: null, ...(failing.length ? { tests: failing } : {}) }]), committed_at: now(), headline: "sim", first_seen_at: now(), state_changed_at: now(), updated_at: now() };
    const { repo: _r, head_sha: _h, ...set } = row;
    await q.run(q.k.insertInto("main.main_ci").values(row).onConflict((oc) => oc.columns(["repo", "head_sha"]).doUpdateSet(set)));
  };

  const newItem = async (o: { repo: string; author: string; kind: "pr" | "issue"; draft?: boolean; fork?: boolean; branch?: string; title?: string; body?: string; closes?: ItemKey }): Promise<ItemSim> => {
    const r = repoOf(o.repo);
    const key = { repo: o.repo, number: r.next++ };
    const head = o.kind === "pr" ? sha(state, `${itemId(key)}:open`) : null;
    const it: ItemSim = {
      key, kind: o.kind, author: o.author, state: "open", head, heads: head ? [{ sha: head, by: o.author, at: now() }] : [],
      branch: o.kind === "pr" ? o.branch ?? `change-${key.number}` : null, fork: o.fork ?? false, draft: o.draft ?? false,
      mergeable: "mergeable", closes: o.closes ?? null, scripted: new Set(), awaitingApproval: new Set(), ci: new Map(),
    };
    state.items.set(itemId(key), it);
    await q.run(q.k.insertInto("main.items").values({
      repo: key.repo, number: key.number, kind: o.kind, state: "OPEN", title: o.title ?? `${o.kind === "pr" ? "Change" : "Issue"} ${key.number}`, body: o.body ?? "",
      author: o.author, author_type: o.author === SIM_APP ? "Bot" : "User", created_at: now(), updated_at: now(), is_draft: it.draft ? 1 : 0, labels: "[]", assignees: "[]", detail_level: "full",
      ...(o.kind === "pr" ? { head_ref: it.branch, head_oid: head, head_repo: it.fork ? `${o.author}/${key.repo}` : key.repo, base_ref: r.defaultBranch, maintainer_can_modify: it.fork ? 0 : 1, mergeable: "MERGEABLE", additions: 10, deletions: 2, changed_files: 1 } : {}),
    }));
    if (head) await q.run(q.k.insertInto("main.pr_commits").values({ repo: key.repo, number: key.number, oid: head, committed_at: now(), author: o.author, first_seen_at: now() }));
    await send(state, { item: key, at: now(), key: "opened", kind: "opened", itemKind: o.kind });
    if (head) await ciStarts(it, head);
    return it;
  };

  const addComment = async (it: ItemSim, author: string, body: string): Promise<string> => {
    const id = `sim-comment-${state.seq++}`;
    await q.run(q.k.insertInto("main.comments").values({ repo: it.key.repo, number: it.key.number, id, kind: "comment", author, created_at: now(), body }));
    await send(state, { item: it.key, at: now(), key: `comment:${id}`, kind: "comment", author, commentId: id });
    return id;
  };

  /** Invariant I8 at a push or merge: a goal set, a merge approved, and the head reached from accepted_head by our own pushes. */
  const checkI8 = async (w: Write, k: ItemKey, head: string, merge: boolean): Promise<void> => {
    const row = await q.get(q.k.selectFrom("main.item_state").select(["goal", "approved_by", "accepted_head"]).where("repo", "=", k.repo).where("number", "=", k.number));
    const it = state.items.get(itemId(k));
    let why: string | null = null;
    if (!row || !row.goal) why = "no goal";
    else if (merge && !row.approved_by) why = "merge not approved";
    else if (it && it.kind === "pr" && row.accepted_head !== head) {
      const from = it.heads.findIndex((h) => h.sha === row.accepted_head);
      const at = it.heads.findIndex((h) => h.sha === head);
      if (from < 0 || at < from || it.heads.slice(from + 1, at + 1).some((h) => h.by !== null)) why = `head ${head.slice(0, 7)} is not reached from the accepted head by AutoCraft's pushes`;
    }
    if (why) state.outsideI8.push({ ...w, why });
  };

  const mergeItem = async (k: ItemKey, head: string, by: string | null): Promise<string> => {
    const w: Write = { at: now(), item: k, kind: "merge", as: by, head };
    await checkI8(w, k, head, true);
    state.writes.push(w);
    const mergeSha = sha(state, `${itemId(k)}:merge`);
    await q.run(q.k.insertInto("main.merges").values({ repo: k.repo, number: k.number, head_oid: head, run_id: `sim-${state.seq++}`, at: now(), path: by ? "operator" : "rule", method: "squash", outcome: "merged", ci: "SUCCESS", mergeable: "MERGEABLE" }));
    await ended(itemOf(k), "merged", by, mergeSha);
    return mergeSha;
  };

  // ---- the core's seams

  const gatePush: GateDeps["push"] = async (input) => {
    const k = input.task.item;
    const it = itemOf(k);
    if (it.kind === "pr" && it.head !== input.base) return { ok: false, detail: "the head moved" };
    const w: Write = { at: now(), item: k, kind: "push", as: null, head: input.commit, detail: input.task.kind };
    // A `do` task a maintainer asked for carries their own authority at the head they asked at (the gate's item lease), so I8's goal and accepted-head rule does not apply to its push.
    const asked = input.task.kind === "do" && input.task.requestedBy !== null && input.task.requestedBy.login !== AUTO_RULE;
    if (!asked) await checkI8(w, k, input.base, false);
    state.writes.push(w);
    if (it.kind === "issue") {
      // An implement task's push opens the issue's pull request.
      const pr = await newItem({ repo: k.repo, author: SIM_APP, kind: "pr", branch: `implement-${k.number}`, title: `Implement #${k.number}`, body: `Fixes #${k.number}`, closes: k });
      record({ item: pr.key, kind: "open-pr", as: null, head: pr.head ?? undefined, detail: itemId(k) });
      return { ok: true, head: pr.head!, pr: pr.key.number };
    }
    {
      await q.run(q.k.insertInto("main.own_pushes").values({ repo: k.repo, number: k.number, from_oid: input.base, to_oid: input.commit, action: `${input.task.kind}-push`, at: now(), lines: 10, landed_at: now() }));
      await moveHead(it, input.commit, null);
      // A push that merged the default branch in clears the conflict once GitHub recomputes it.
      if (it.mergeable === "conflicting" && (input.task.kind === "conflict" || input.task.kind === "update")) await gh.mergeable(k, "mergeable");
    }
    return { ok: true, head: input.commit };
  };

  const sendEffect: EffectSender = async (_db, row: EffectRow): Promise<EffectOutcome> => {
    const e = row.effect;
    const it = state.items.get(itemId(e.item));
    const as = e.as;
    switch (e.kind) {
      case "comment": case "status-comment": case "reply": case "ask-author": {
        record({ item: e.item, kind: e.kind, as });
        if (!it || (e.kind === "reply" && e.via !== "github")) return { ok: true, result: null };
        const id = `sim-comment-${state.seq++}`;
        await q.run(q.k.insertInto("main.comments").values({ repo: e.item.repo, number: e.item.number, id, kind: "comment", author: as ?? SIM_APP, created_at: now(), body: "body" in e ? e.body : "" }));
        return { ok: true, result: { commentId: id } };
      }
      case "comment-edit":
        record({ item: e.item, kind: e.kind, as });
        await q.run(q.k.updateTable("main.comments").set({ body: e.body }).where("id", "=", e.commentId));
        return { ok: true, result: null };
      case "approve-runs": {
        record({ item: e.item, kind: e.kind, as, head: e.head });
        if (it && refusing.has(itemId(it.key)) && it.awaitingApproval.has(e.head)) {
          await writeRuns(it, e.head, { waiting: true, denied: true });
          return { ok: true, result: { approved: [], denied: true } };
        }
        if (it && it.awaitingApproval.delete(e.head) && it.head === e.head) {
          await writeRuns(it, e.head, { waiting: false });
          await runCi(it, e.head, repoOf(it.key.repo).ciMs);
        }
        return { ok: true, result: null };
      }
      case "rerun-failed": {
        record({ item: e.item, kind: e.kind, as, head: e.head });
        const last = it?.ci.get(e.head);
        if (it && last && it.head === e.head) {
          await writeChecks(it, e.head, { state: "pending", failing: [], transient: false });
          clock.at(clock.ms() + repoOf(it.key.repo).ciMs, async () => {
            if (it.head === e.head) await writeChecks(it, e.head, last.transient ? { state: "green", failing: [], transient: false } : last);
          });
        }
        return { ok: true, result: null };
      }
      case "close":
        record({ item: e.item, kind: e.kind, as, detail: e.reason });
        if (it && it.state === "open") await ended(it, "closed", as ?? SIM_APP, null);
        return { ok: true, result: null };
      case "delete-branch": case "notify":
        record({ item: e.item, kind: e.kind, as });
        return { ok: true, result: null };
      case "open-issue": {
        const issue = await newItem({ repo: e.item.repo, author: SIM_APP, kind: "issue", title: e.title, body: e.body });
        record({ item: issue.key, kind: e.kind, as, detail: itemId(e.item) });
        return { ok: true, result: { number: issue.key.number } };
      }
      case "open-red-main-pr": {
        const pr = await newItem({ repo: e.item.repo, author: SIM_APP, kind: "pr", branch: e.branch, title: e.title, body: e.body });
        record({ item: pr.key, kind: e.kind, as });
        return { ok: true, result: { number: pr.key.number } };
      }
      case "close-red-main-pr": {
        record({ item: e.item, kind: e.kind, as });
        for (const other of state.items.values()) if (other.branch === e.branch && other.key.repo === e.item.repo && other.state === "open") await ended(other, "closed", SIM_APP, null);
        return { ok: true, result: null };
      }
      case "request-merge":
        return { ok: true, result: null };
      // The simulated CI always reports, and no simulated repo lacks CI.
      case "restart-ci":
        record({ item: e.item, kind: e.kind, as, head: e.head });
        return { ok: true, result: { runs: 0, cancelled: [], rerun: [] } };
      case "build-check":
        record({ item: e.item, kind: e.kind, as, head: e.head });
        return { ok: true, result: { task: null } };
    }
  };

  const mergeAdapter: MergeAdapter = {
    async run(_db, queue: MergeQueue): Promise<MergePass> {
      const events: MergeEvent[] = [];
      const moved: MergePass["batches"] = [];
      const repo = queue.repo;
      const inQueue = new Map(queue.entries.map((e) => [itemId(e.item), e]));
      let batch = batches.get(repo);
      if (batch && clock.ms() >= batch.ciDoneAt) {
        if (batch.red) {
          const [first, ...rest] = batch.members;
          if (first) events.push({ kind: "failed-alone", item: first.item, batch: batch.id, failing: [{ id: "test sim::batch", check: SIM_CHECK }] });
          for (const m of rest) events.push({ kind: "left-batch", item: m.item, batch: batch.id, reason: "The batch's CI failed." });
          moved.push({ repo, batch: batch.id, change: "dissolved" });
        } else {
          for (const m of batch.members) {
            const e = inQueue.get(itemId(m.item));
            if (!e || e.head !== m.head || itemOf(m.item).state !== "open") { events.push({ kind: "left-batch", item: m.item, batch: batch.id, reason: "It left the queue." }); continue; }
            events.push({ kind: "merge-started", item: m.item, head: m.head, call: { by: "batch", batch: batch.id } });
            const mergeSha = await mergeItem(m.item, m.head, e.approver);
            events.push({ kind: "merged", item: m.item, head: m.head, sha: mergeSha, by: e.approver });
          }
          moved.push({ repo, batch: batch.id, change: "landed" });
        }
        batches.delete(repo);
        batch = undefined;
      }
      const stale = [];
      for (const e of queue.entries) {
        const it = itemOf(e.item);
        if (batch?.members.some((m) => itemId(m.item) === itemId(e.item))) continue;
        if (it.state !== "open" || it.head !== e.head) continue;
        if (it.mergeable === "conflicting") {
          events.push({ kind: "refused", item: e.item, head: e.head, reason: "GitHub says the pull request has conflicts.", canClear: true });
          continue;
        }
        if (e.fresh) {
          events.push({ kind: "merge-started", item: e.item, head: e.head, call: { by: "job", job: { id: 0, resumes: 0 } } });
          const mergeSha = await mergeItem(e.item, e.head, e.approver);
          events.push({ kind: "merged", item: e.item, head: e.head, sha: mergeSha, by: e.approver });
        } else stale.push(e);
      }
      if (batch) for (const m of batch.members) if (!inQueue.has(itemId(m.item))) events.push({ kind: "left-batch", item: m.item, batch: batch.id, reason: "It left the queue." });
      if (!batch && stale.length) {
        const r = repoOf(repo);
        const b: BatchSim = { id: ++batchSeq, repo, members: stale.map((e) => ({ item: e.item, head: e.head })), ciDoneAt: clock.ms() + r.ciMs, red: failBatch.delete(repo) };
        batches.set(repo, b);
        for (const m of b.members) events.push({ kind: "joined-batch", item: m.item, batch: b.id, ref: `sim-batch-${b.id}` });
        moved.push({ repo, batch: b.id, change: "formed" }, { repo, batch: b.id, change: "ci-started" });
        // The batch's CI ends here: the clock stops so the steps run the merge pass that lands or dissolves it.
        clock.at(b.ciDoneAt, async () => {});
      }
      return { events, batches: moved };
    },
  };

  /** GitHub answers the permission check a surface makes before a person's request: the cached permission is fresh. */
  const liveCheck = async (login: string, repo: string): Promise<void> => {
    await q.run(q.k.updateTable("main.repo_permissions").set({ checked_at: now() }).where("login", "=", login).where("repo", "=", repo));
  };

  const gh: SimGithub = {
    async repo(name, o = {}) {
      const r: RepoSim = { name, defaultBranch: o.defaultBranch ?? "main", ciMs: o.ciMs ?? ciMsDefault, mainHead: sha(state, `${name}:main`), mainRed: false, next: 1 };
      state.repos.set(name, r);
      const row = { name, owner: "sim", visibility: "public", default_branch: r.defaultBranch, synced_at: now() };
      const { name: _n, ...set } = row;
      await q.run(q.k.insertInto("main.repos").values(row).onConflict((oc) => oc.column("name").doUpdateSet(set)));
      await q.run(q.k.insertInto("main.tracked_repos").values({ name, added_by: "sim", added_at: now() }).onConflict((oc) => oc.doNothing()));
      await writeMainCi(r, false, []);
      return r;
    },
    async maintainer(login, repos) {
      await q.run(q.k.insertInto("main.access").values({ login, role: "maintainer", added_by: "sim", added_at: now(), github_id: githubId(login) }).onConflict((oc) => oc.column("login").doNothing()));
      for (const repo of repos) await q.run(q.k.insertInto("main.repo_permissions").values({ login, repo, permission: "write", checked_at: now() }).onConflict((oc) => oc.columns(["login", "repo"]).doUpdateSet({ permission: "write", checked_at: now() })));
      await q.run(q.k.insertInto("main.user_tokens").values({ login, github_id: githubId(login), token_enc: "sim", updated_at: now() }).onConflict((oc) => oc.column("login").doNothing()));
    },
    async openPr(o) {
      return (await newItem({ ...o, kind: "pr" })).key;
    },
    async openIssue(o) {
      return (await newItem({ ...o, kind: "issue" })).key;
    },
    async push(k, by) {
      const it = itemOf(k);
      const head = sha(state, `${itemId(k)}:${by}`);
      await moveHead(it, head, by);
      return head;
    },
    async checks(k, o) {
      const it = itemOf(k);
      const head = it.head;
      if (!head) throw new Error(`sim: ${itemId(k)} has no head`);
      it.scripted.add(head);
      const result = { state: o.state, failing: o.failing ?? [], transient: o.transient ?? false };
      if (o.durationMs && o.durationMs > 0) {
        await writeChecks(it, head, { state: "pending", failing: [], transient: false });
        clock.at(clock.ms() + o.durationMs, () => writeChecks(it, head, result));
      } else await writeChecks(it, head, result);
    },
    async mergeable(k, m) {
      const it = itemOf(k);
      it.mergeable = m;
      await q.run(q.k.updateTable("main.items").set({ mergeable: m.toUpperCase(), updated_at: now() }).where("repo", "=", k.repo).where("number", "=", k.number));
      await q.run(q.k.updateTable("main.pr_checks").set({ mergeable: m.toUpperCase() }).where("repo", "=", k.repo).where("number", "=", k.number));
      await send(state, { item: k, at: now(), key: `mergeable:${m}:${state.seq++}`, kind: "mergeable-changed", mergeable: m });
    },
    async mainCi(repo, o) {
      const r = repoOf(repo);
      r.mainHead = sha(state, `${repo}:main`);
      r.mainRed = o.red;
      await writeMainCi(r, o.red, o.failing ?? []);
      await send(state, { kind: "main-ci", at: now(), repo, head: r.mainHead, red: o.red, failing: o.failing ?? [], keys: [] });
    },
    async comment(k, author, body) {
      const it = itemOf(k);
      const id = await addComment(it, author, body);
      const text = body.trimStart();
      if (!text.startsWith(SIM_MENTION)) return;
      if (!state.commanded.has(itemId(k))) state.commanded.set(itemId(k), clock.ms());
      await liveCheck(author, k.repo);
      await state.core.request(state.db, { actor: { login: author, githubId: githubId(author) }, on: k, items: [], text: text.slice(SIM_MENTION.length).trim(), via: "github", replyTo: id, at: now() });
    },
    async command(k, login, text, via = "dashboard") {
      if (!state.commanded.has(itemId(k))) state.commanded.set(itemId(k), clock.ms());
      await liveCheck(login, k.repo);
      await state.core.request(state.db, { actor: { login, githubId: githubId(login) }, on: k, items: [], text, via, at: now() });
    },
    async mergeByHand(k, by) {
      const it = itemOf(k);
      if (it.state === "open") await ended(it, "merged", by, sha(state, `${itemId(k)}:hand`));
    },
    async close(k, by) {
      const it = itemOf(k);
      if (it.state === "open") await ended(it, "closed", by, null);
    },
    async draft(k, draft) {
      const it = itemOf(k);
      it.draft = draft;
      await q.run(q.k.updateTable("main.items").set({ is_draft: draft ? 1 : 0, updated_at: now() }).where("repo", "=", k.repo).where("number", "=", k.number));
      await send(state, { item: k, at: now(), key: `draft:${draft}:${state.seq++}`, kind: "draft-changed", draft });
    },
    async signIn(login) {
      await q.run(q.k.insertInto("main.user_tokens").values({ login, github_id: githubId(login), token_enc: "sim", updated_at: now() }).onConflict((oc) => oc.column("login").doUpdateSet({ status: "ok", updated_at: now() })));
      await send(state, { kind: "signed-in", at: now(), login, keys: [{ kind: "access", ref: refs.login(login) }] });
    },
    async signOut(login) {
      await q.run(q.k.updateTable("main.user_tokens").set({ status: "refresh-failed", updated_at: now() }).where("login", "=", login));
    },
    async breaker(key, tripped) {
      if (tripped) {
        await q.run(q.k.insertInto("main.stage_trips").values({ stage: key, active: 1, reason: "sim", evidence: "[]", tripped_at: now() })
          .onConflict((oc) => oc.column("stage").doUpdateSet({ active: 1, tripped_at: now(), cleared_at: null, cleared_by: null })));
      } else {
        await q.run(q.k.updateTable("main.stage_trips").set({ active: 0, cleared_at: now(), cleared_by: "sim" }).where("stage", "=", key));
      }
      await send(state, { kind: "breaker-changed", ref: `breaker:${key}`, at: now(), keys: [{ kind: "paused", ref: `breaker:${key}` }] });
    },
    async switchRepo(repo, on, by) {
      await setRepoSwitches(state.db, [{ repo, on }], by);
      await send(state, { kind: "switch-changed", at: now(), repo, keys: [{ kind: "paused", ref: refs.switch(repo) }] });
    },
    failNextBatch(repo) {
      failBatch.add(repo);
    },
    async refuseApprovals(k, on) {
      const it = itemOf(k);
      if (on) { refusing.add(itemId(k)); return; }
      refusing.delete(itemId(k));
      const head = it.head;
      if (!head || it.state !== "open" || !it.awaitingApproval.delete(head)) return;
      await writeRuns(it, head, { waiting: false });
      await runCi(it, head, repoOf(k.repo).ciMs);
    },
    item: itemOf,
    writes: () => state.writes.map((w) => ({ ...w })),
    gatePush,
    sendEffect,
    mergeAdapter,
  };
  return gh;
}

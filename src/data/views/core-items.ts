// reads: item_state, tasks, task_runs, mirror.items
// Read models for the dashboard pages of the new core (design 8.3): the item list and its counts, a login's inbox, delayed waits,
// per-repo counts and the task board. The state sentence itself comes from view() (src/item/view.ts); these only pick which items.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { labelOf } from "../../item/view.ts";
import type { ItemKey, ItemKind, ItemRow, ViewLabel } from "../../item/contract.ts";
import type { Task, TaskRun } from "../../task/contract.ts";
import { loadItems } from "../mirror/index.ts";
import { loadRun, loadTask } from "../task/index.ts";

export const VIEW_LABELS: readonly ViewLabel[] = ["Not started", "Working", "Waiting for author", "Waiting", "Needs answer", "On hold", "Backlog", "Merged", "Closed"];

export const emptyCounts = (): Record<ViewLabel, number> => Object.fromEntries(VIEW_LABELS.map((l) => [l, 0])) as Record<ViewLabel, number>;

/** The mirror's card for each item: title, author, url, state, draft, times. */
export type ItemCardFacts = { title: string; author: string | null; url: string | null; githubState: string; draft: boolean; createdAt: string | null; updatedAt: string | null; /** The mirror head of a pull request; null for an issue. */ head: string | null };

export async function loadCards(db: Db, items: ItemKey[]): Promise<Map<string, ItemCardFacts>> {
  const out = new Map<string, ItemCardFacts>();
  if (!items.length) return out;
  const keys = items.map((i) => ({ repo: i.repo, number: i.number }));
  const [cards, prs] = await Promise.all([loadItems(db, keys, "card"), loadItems(db, keys, "pr")]);
  for (const c of cards.values()) {
    out.set(`${c.repo}#${c.number}`, { head: c.kind === "pr" ? prs.get(`${c.repo}#${c.number}`)?.head_oid ?? null : null, title: c.title ?? "", author: c.author ?? null, url: c.url ?? null, githubState: String(c.state), draft: Number(c.is_draft) === 1, createdAt: c.created_at ?? null, updatedAt: c.updated_at ?? null });
  }
  return out;
}

/** The SQL condition of a label, over item_state columns. */
function labelCond(eb: kx.AnyEb, label: ViewLabel) {
  switch (label) {
    case "Not started": return eb.and([eb("state", "=", "idle"), eb("goal", "is", null)]);
    case "Working": return eb("state", "=", "working");
    case "Waiting for author": return eb.and([eb("state", "=", "waiting"), eb("wait_kind", "=", "author")]);
    case "Waiting": return eb.or([eb.and([eb("state", "=", "idle"), eb("goal", "is not", null)]), eb.and([eb("state", "=", "waiting"), eb.or([eb("wait_kind", "is", null), eb("wait_kind", "!=", "author")])])]);
    case "Needs answer": return eb("state", "=", "asking");
    case "On hold": return eb.and([eb("state", "=", "parked"), eb.or([eb("parked_kind", "is", null), eb("parked_kind", "!=", "backlog")])]);
    case "Backlog": return eb.and([eb("state", "=", "parked"), eb("parked_kind", "=", "backlog")]);
    case "Merged": return eb("state", "=", "merged");
    case "Closed": return eb("state", "=", "closed");
  }
}

export type CoreListFilter = {
  /** The repos the reader may see. */
  repos: readonly string[];
  label?: ViewLabel;
  kind?: ItemKind;
  /** Items this login started or approved. */
  mine?: string;
  /** Only these items (the item references of a search). */
  only?: readonly ItemKey[];
  /** Items whose mirror title contains this text, ignoring ASCII case. */
  title?: string;
  /** Continue after this item in the order (updated_at desc, repo, number desc): the cursor `loadCoreList` returned. */
  cursor?: string;
  limit: number;
};

/** Item keys by most recent state change first; `next` is the cursor for the following page, or null. */
export async function loadCoreList(db: Db, f: CoreListFilter): Promise<{ items: ItemKey[]; next: string | null }> {
  if (!f.repos.length) return { items: [], next: null };
  const q = queryDb(db);
  let sel = q.k.selectFrom("item_state").select(["repo", "number", "updated_at"]).where(kx.inList(db, "repo", [...f.repos]));
  if (f.kind) sel = sel.where("kind", "=", f.kind);
  if (f.label) sel = sel.where((eb) => labelCond(eb as kx.AnyEb, f.label as ViewLabel) as never);
  if (f.mine) sel = sel.where((eb) => eb.or([eb("started_by", "=", f.mine as string), eb("approved_by", "=", f.mine as string)]));
  if (f.only) sel = sel.where(kx.tupleIn(db, ["repo", "number"], f.only.map((i) => [i.repo, i.number]), ["text", "bigint"]));
  if (f.title) {
    const pattern = `%${kx.likeEscape(f.title)}%`;
    sel = sel.where((eb) => eb.exists(eb.selectFrom("items as i").select(eb.lit(1).as("one"))
      .whereRef("i.repo", "=", "item_state.repo").whereRef("i.number", "=", "item_state.number").where((e) => kx.like(db, "i.title", e.val(pattern), "\\"))));
  }
  const cur = f.cursor ? parseCursor(f.cursor) : null;
  if (cur) {
    sel = sel.where((eb) => eb.or([
      eb("updated_at", "<", cur.at),
      eb.and([eb("updated_at", "=", cur.at), eb("repo", ">", cur.repo)]),
      eb.and([eb("updated_at", "=", cur.at), eb("repo", "=", cur.repo), eb("number", "<", cur.number)]),
    ]));
  }
  const rows = await q.all(sel.orderBy("updated_at", "desc").orderBy("repo").orderBy("number", "desc").limit(f.limit + 1));
  const page = rows.slice(0, f.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => ({ repo: r.repo as string, number: Number(r.number) })),
    next: rows.length > f.limit && last ? JSON.stringify({ at: last.updated_at, repo: last.repo, number: Number(last.number) }) : null,
  };
}

function parseCursor(s: string): { at: string; repo: string; number: number } | null {
  try {
    const c = JSON.parse(s) as { at?: unknown; repo?: unknown; number?: unknown };
    return typeof c.at === "string" && typeof c.repo === "string" && typeof c.number === "number" ? { at: c.at, repo: c.repo, number: c.number } : null;
  } catch {
    return null;
  }
}

/** Items per label over the repos; the label comes from the same function as the row's view. */
export async function loadLabelCounts(db: Db, repos: readonly string[]): Promise<Record<ViewLabel, number>> {
  const counts = emptyCounts();
  if (!repos.length) return counts;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_state").select(["state", "goal", "wait_kind", "parked_kind"]).select((eb) => eb.fn.countAll().as("n"))
    .where(kx.inList(db, "repo", [...repos])).groupBy(["state", "goal", "wait_kind", "parked_kind"]));
  for (const r of rows) {
    const row = { state: r.state, goal: r.goal, wait: r.wait_kind ? { kind: r.wait_kind } : null, parked: r.parked_kind ? { kind: r.parked_kind } : null } as unknown as ItemRow;
    counts[labelOf(row)] += Number(r.n);
  }
  return counts;
}

/** Items per repo and state, for the Home page. */
export async function loadRepoCounts(db: Db, repos: readonly string[]): Promise<{ repo: string; state: string; n: number }[]> {
  if (!repos.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_state").select(["repo", "state"]).select((eb) => eb.fn.countAll().as("n"))
    .where(kx.inList(db, "repo", [...repos])).where(kx.inList(db, "state", ["idle", "working", "waiting", "asking"])).groupBy(["repo", "state"]));
  return rows.map((r) => ({ repo: r.repo as string, state: r.state as string, n: Number(r.n) }));
}

/** Waiting items, oldest wait first: the caller keeps those whose view says `delayed`. */
export async function loadWaitingItems(db: Db, repos: readonly string[], limit: number): Promise<ItemKey[]> {
  if (!repos.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_state").select(["repo", "number"]).where(kx.inList(db, "repo", [...repos])).where("state", "=", "waiting")
    .orderBy("wait_since").limit(limit));
  return rows.map((r) => ({ repo: r.repo as string, number: Number(r.number) }));
}

/** Open questions whose inbox holds `login`, oldest first. */
export async function loadInboxItems(db: Db, repos: readonly string[], login: string, limit: number): Promise<ItemKey[]> {
  if (!repos.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("questions").select(["repo", "number", "inbox", "id"]).where("state", "=", "open").where(kx.inList(db, "repo", [...repos])).orderBy("id"));
  const out: ItemKey[] = [];
  for (const r of rows) {
    let inbox: unknown;
    try { inbox = JSON.parse(r.inbox as string); } catch { inbox = []; }
    if (Array.isArray(inbox) && inbox.includes(login)) out.push({ repo: r.repo as string, number: Number(r.number) });
    if (out.length >= limit) break;
  }
  return out;
}

/** Tasks in flight: queued and running, oldest first. */
export async function loadLiveTasks(db: Db, repos: readonly string[], limit: number): Promise<Task[]> {
  if (!repos.length) return [];
  const q = queryDb(db);
  const ids = await q.all(q.k.selectFrom("tasks").select("id").where(kx.inList(db, "repo", [...repos])).where("state", "in", ["queued", "running"]).orderBy("created_at").orderBy("id").limit(limit));
  return loadTasks(db, ids.map((r) => Number(r.id)));
}

/** The newest ended tasks. */
export async function loadRecentTasks(db: Db, repos: readonly string[], limit: number): Promise<Task[]> {
  if (!repos.length) return [];
  const q = queryDb(db);
  const ids = await q.all(q.k.selectFrom("tasks").select("id").where(kx.inList(db, "repo", [...repos])).where("state", "in", ["done", "cancelled"]).orderBy("id", "desc").limit(limit));
  return loadTasks(db, ids.map((r) => Number(r.id)));
}

async function loadTasks(db: Db, ids: number[]): Promise<Task[]> {
  const tasks = await Promise.all(ids.map((id) => loadTask(db, id)));
  return tasks.filter((t): t is Task => t !== null);
}

/** The newest run of each task, by task id. */
export async function loadLatestRuns(db: Db, taskIds: number[]): Promise<Map<number, TaskRun>> {
  const out = new Map<number, TaskRun>();
  if (!taskIds.length) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("task_runs").select(["task_id"]).select((eb) => eb.fn.max("id").as("run")).where(kx.inList(db, "task_id", taskIds, "bigint")).groupBy("task_id"));
  const runs = await Promise.all(rows.map((r) => loadRun(db, Number(r.run))));
  for (const r of runs) if (r) out.set(r.taskId, r);
  return out;
}

/** Cost of each runner's runs claimed since `since`. */
export async function loadRunnerCosts(db: Db, since: string): Promise<Map<string, number>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("task_runs").select(["runner_login"]).select((eb) => eb.fn.sum("cost").as("cost")).where("claimed_at", ">=", since).where("runner_login", "is not", null).groupBy("runner_login"));
  return new Map(rows.map((r) => [r.runner_login as string, Number(r.cost)]));
}

// Dependencies between tracked repos and items (src/deps): `repo_deps` (a default branch's pins on tracked repos), `pr_deps`
// (an open PR head's manifests) and `item_links` (an item waits on another one).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { DepPin } from "../../deps/reader.ts";

type Key = { repo: string; number: number };
const refOf = (repo: string, number: number): string => `${repo}#${number}`;

const parse = <T>(text: string | null | undefined, fallback: T): T => {
  try { return text ? JSON.parse(text) as T : fallback; } catch { return fallback; }
};

/** A default branch's pins on one tracked repo, as read at `sha`. */
export type RepoDep = { repo: string; upstream: string; sha: string; pins: DepPin[]; readAt: string };

/** The stored default-branch dependencies, filtered by dependent repo or by upstream. 1 statement. */
export async function loadRepoDeps(db: Db, f: { repos?: readonly string[]; upstreams?: readonly string[] } = {}): Promise<RepoDep[]> {
  if (f.repos?.length === 0 || f.upstreams?.length === 0) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("repo_deps").selectAll()
    .$if(!!f.repos, (b) => b.where(kx.inList(db, "repo", f.repos!)))
    .$if(!!f.upstreams, (b) => b.where(kx.inList(db, "upstream", f.upstreams!)))
    .orderBy("repo").orderBy("upstream"), { label: "deps.loadRepoDeps" });
  return rows.map((r) => ({ repo: r.repo, upstream: r.upstream, sha: r.sha, pins: parse<DepPin[]>(r.pins, []), readAt: r.read_at }));
}

/** Replaces each repo's default-branch dependencies with what was read at `sha`. 1 transaction. */
export async function saveRepoDeps(db: Db, rows: { repo: string; sha: string; deps: ReadonlyMap<string, DepPin[]> }[], at: string): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.deleteFrom("main.repo_deps").where(kx.inList(db, "repo", rows.map((r) => r.repo))));
    const values = rows.flatMap((r) => [...r.deps].map(([upstream, pins]) => ({ repo: r.repo, upstream, sha: r.sha, pins: JSON.stringify(pins), read_at: at })));
    for (const part of kx.batches(values)) await q.run(q.k.insertInto("main.repo_deps").values(part));
  });
}

/** An open PR head's manifests: `note` says why it could not be read. */
export type PrDeps = { head: string; ecosystems: string[]; pins: DepPin[]; note: string | null; readAt: string };

/** The stored PR head reads, by `<repo>#<n>`. 1 statement. */
export async function loadPrDeps(db: Db, keys: readonly Key[]): Promise<Map<string, PrDeps>> {
  const out = new Map<string, PrDeps>();
  if (!keys.length) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("pr_deps as d").selectAll().where(kx.refIn(db, "d", keys.map((k) => [k.repo, k.number] as const))), { label: "deps.loadPrDeps" });
  for (const r of rows) out.set(refOf(r.repo, r.number), { head: r.head, ecosystems: parse<string[]>(r.ecosystems, []), pins: parse<DepPin[]>(r.pins, []), note: r.note, readAt: r.read_at });
  return out;
}

export async function savePrDeps(db: Db, item: Key, d: PrDeps): Promise<void> {
  const q = queryDb(db);
  const row = { repo: item.repo, number: item.number, head: d.head, ecosystems: JSON.stringify(d.ecosystems), pins: JSON.stringify(d.pins), note: d.note, read_at: d.readAt };
  await db.write(() => q.run(q.k.insertInto("main.pr_deps").values(row)
    .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["head", "ecosystems", "pins", "note", "read_at"])))));
}

export type LinkSource = "manifest" | "body" | "command";

/**
 * One relation: `item` waits on `on`. `head`/`pin`: the PR head a manifest link was read at and the commit or branch that
 * names `on`; `taskId`/`taskLive`: a command link's autorepin task and whether it is queued or running.
 */
export type ItemLink = { item: Key; on: Key; source: LinkSource; head: string | null; pin: string | null; taskId: number | null; taskLive: boolean; at: string };

/** The links from and to `keys`, by `<repo>#<n>`: what each waits on (`from`) and what waits on it (`to`). 1 statement. */
export async function loadLinks(db: Db, keys: readonly Key[]): Promise<{ from: Map<string, ItemLink[]>; to: Map<string, ItemLink[]> }> {
  const from = new Map<string, ItemLink[]>(), to = new Map<string, ItemLink[]>();
  if (!keys.length) return { from, to };
  const q = queryDb(db);
  const pairs = keys.map((k) => [k.repo, k.number] as const);
  const onPairs = kx.tupleIn(db, ["l.on_repo", "l.on_number"], pairs, ["text", "bigint"]);
  const rows = await q.all(q.k.selectFrom("item_links as l").leftJoin("tasks as t", "t.id", "l.task_id")
    .select(["l.repo", "l.number", "l.on_repo", "l.on_number", "l.source", "l.head", "l.pin", "l.task_id", "l.at", "t.state as task_state"])
    .where((eb) => eb.or([kx.refIn(db, "l", pairs), onPairs])), { label: "deps.loadLinks" });
  const want = new Set(keys.map((k) => refOf(k.repo, k.number)));
  for (const r of rows) {
    const link: ItemLink = {
      item: { repo: r.repo, number: Number(r.number) }, on: { repo: r.on_repo, number: Number(r.on_number) }, source: r.source as LinkSource,
      head: r.head, pin: r.pin, taskId: r.task_id === null ? null : Number(r.task_id), taskLive: r.task_state === "queued" || r.task_state === "running", at: r.at,
    };
    const a = refOf(link.item.repo, link.item.number), b = refOf(link.on.repo, link.on.number);
    if (want.has(a)) (from.get(a) ?? from.set(a, []).get(a)!).push(link);
    if (want.has(b)) (to.get(b) ?? to.set(b, []).get(b)!).push(link);
  }
  return { from, to };
}

/**
 * Replaces an item's links of `sources` with `links` (each `{ on, source, head, pin }`); returns the items whose links to it
 * were added or removed. 1 transaction; writes nothing when nothing changed.
 */
export async function replaceLinks(db: Db, item: Key, sources: readonly LinkSource[], links: readonly { on: Key; source: LinkSource; head: string | null; pin: string | null }[], at: string): Promise<Key[]> {
  const q = queryDb(db);
  const was = (await loadLinks(db, [item])).from.get(refOf(item.repo, item.number))?.filter((l) => sources.includes(l.source)) ?? [];
  const sig = (l: { on: Key; source: string; head: string | null; pin: string | null }): string => `${refOf(l.on.repo, l.on.number)}\n${l.source}\n${l.head ?? ""}\n${l.pin ?? ""}`;
  const before = new Set(was.map(sig)), after = new Set(links.map(sig));
  if (before.size === after.size && [...after].every((s) => before.has(s))) return [];
  await db.write(async () => {
    await q.run(q.k.deleteFrom("main.item_links").where("repo", "=", item.repo).where("number", "=", item.number).where(kx.inList(db, "source", sources)));
    const values = [...new Map(links.map((l) => [`${refOf(l.on.repo, l.on.number)}\n${l.source}`, l])).values()].map((l) => ({
      repo: item.repo, number: item.number, on_repo: l.on.repo, on_number: l.on.number, source: l.source, head: l.head, pin: l.pin, task_id: null, at,
    }));
    for (const part of kx.batches(values)) await q.run(q.k.insertInto("main.item_links").values(part));
  });
  const ons = new Map<string, Key>();
  for (const l of was) if (!after.has(sig(l))) ons.set(refOf(l.on.repo, l.on.number), l.on);
  for (const l of links) if (!before.has(sig(l))) ons.set(refOf(l.on.repo, l.on.number), l.on);
  return [...ons.values()];
}

/** Records the relation of a person's autorepin: the item waits on `on` while task `taskId` is live. */
export async function addCommandLink(db: Db, item: Key, on: Key, taskId: number, at: string): Promise<void> {
  const q = queryDb(db);
  const row = { repo: item.repo, number: item.number, on_repo: on.repo, on_number: on.number, source: "command", head: null, pin: null, task_id: taskId, at };
  await db.write(() => q.run(q.k.insertInto("main.item_links").values(row)
    .onConflict((oc) => oc.columns(["repo", "number", "on_repo", "on_number", "source"]).doUpdateSet(kx.excluded(["task_id", "at"])))));
}

/** The open PRs of `repo` whose head is `sha` or that hold it as one of their commits. 1 statement. */
export async function openPrsWithCommit(db: Db, repo: string, sha: string): Promise<number[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("items as i").select("i.number")
    .where("i.repo", "=", repo).where("i.kind", "=", "pr").where("i.state", "=", "OPEN")
    .where((eb) => eb.or([eb("i.head_oid", "=", sha), eb.exists(eb.selectFrom("pr_commits as c").select(eb.lit(1).as("one"))
      .whereRef("c.repo", "=", "i.repo").whereRef("c.number", "=", "i.number").where("c.oid", "=", sha))]))
    .orderBy("i.number", "desc"), { label: "deps.openPrsWithCommit" });
  return rows.map((r) => Number(r.number));
}

/** The open PRs of `repo` whose head is the branch `branch` of `repo` itself (`slug`: its `owner/name`), not of a fork. 1 statement. */
export async function openPrsOnOwnBranch(db: Db, repo: string, branch: string, slug: string): Promise<number[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("items as i").select(["i.number", "i.head_repo"])
    .where("i.repo", "=", repo).where("i.kind", "=", "pr").where("i.state", "=", "OPEN").where("i.head_ref", "=", branch)
    .orderBy("i.number", "desc"), { label: "deps.openPrsOnOwnBranch" });
  return rows.filter((r) => (r.head_repo ?? slug).toLowerCase() === slug.toLowerCase()).map((r) => Number(r.number));
}

/** The open PRs that items wait on (any link), as `{ repo, number }`. 1 statement. */
export async function loadOpenLinkTargets(db: Db): Promise<Key[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_links as l")
    .innerJoin("items as i", (j) => j.onRef("i.repo", "=", "l.on_repo").onRef("i.number", "=", "l.on_number"))
    .select(["l.on_repo", "l.on_number"]).distinct()
    .where("i.kind", "=", "pr").where("i.state", "=", "OPEN")
    .orderBy("l.on_repo").orderBy("l.on_number"), { label: "deps.loadOpenLinkTargets" });
  return rows.map((r) => ({ repo: r.on_repo, number: Number(r.on_number) }));
}

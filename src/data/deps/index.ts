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

/**
 * A PR's manifest reads: `head` the head last read (null: none read yet) with its `ecosystems` and `pins`; `fail` the head
 * whose read failed most recently, how often in a row, since when and when last (null: the last read went through).
 */
export type PrDeps = {
  head: string | null; ecosystems: string[]; pins: DepPin[]; note: string | null; readAt: string | null; fail: PrDepsFail | null;
  /** The head and text hash the links were last brought up to date at, and when (markLinked). */
  linked: { head: string; body: string; at: string } | null;
};
export type PrDepsFail = { head: string; count: number; since: string; at: string };

/** The stored PR head reads, by `<repo>#<n>`. 1 statement. */
export async function loadPrDeps(db: Db, keys: readonly Key[]): Promise<Map<string, PrDeps>> {
  const out = new Map<string, PrDeps>();
  if (!keys.length) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("pr_deps as d").selectAll().where(kx.refIn(db, "d", keys.map((k) => [k.repo, k.number] as const))), { label: "deps.loadPrDeps" });
  for (const r of rows) {
    const fail = r.fail_head && r.failed_since && r.failed_at ? { head: r.fail_head, count: Number(r.fails), since: r.failed_since, at: r.failed_at } : null;
    const linked = r.linked_head && r.linked_body !== null && r.linked_at ? { head: r.linked_head, body: r.linked_body, at: r.linked_at } : null;
    out.set(refOf(r.repo, r.number), { head: r.head, ecosystems: parse<string[]>(r.ecosystems, []), pins: parse<DepPin[]>(r.pins, []), note: r.note, readAt: r.read_at, fail, linked });
  }
  return out;
}

/** Stores a head's read; a failure on record is cleared. */
export async function savePrDeps(db: Db, item: Key, d: { head: string; ecosystems: string[]; pins: DepPin[]; readAt: string }): Promise<void> {
  const q = queryDb(db);
  const row = { repo: item.repo, number: item.number, head: d.head, ecosystems: JSON.stringify(d.ecosystems), pins: JSON.stringify(d.pins), note: null, read_at: d.readAt, fail_head: null, fails: 0, failed_since: null, failed_at: null };
  await db.write(() => q.run(q.k.insertInto("main.pr_deps").values(row)
    .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["head", "ecosystems", "pins", "note", "read_at", "fail_head", "fails", "failed_since", "failed_at"])))));
}

/**
 * Records that the item's links were brought up to date at `head` with a text whose hash is `body` (refreshItemLinks skips a
 * refresh that would read the same). 1 statement.
 */
export async function markLinked(db: Db, item: Key, head: string, body: string, at: string): Promise<void> {
  const q = queryDb(db);
  const row = { repo: item.repo, number: item.number, head: null, ecosystems: "[]", pins: "[]", note: null, read_at: null, linked_head: head, linked_body: body, linked_at: at };
  await db.write(() => q.run(q.k.insertInto("main.pr_deps").values(row)
    .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["linked_head", "linked_body", "linked_at"])))));
}

/** Records a failed read of `head` (`note`: why); the last good read stays. Returns the failure as stored. 1 transaction. */
export async function failPrDeps(db: Db, item: Key, head: string, note: string, at: string): Promise<PrDepsFail> {
  const q = queryDb(db);
  return await db.write(async () => {
    const was = (await loadPrDeps(db, [item])).get(refOf(item.repo, item.number))?.fail ?? null;
    const fail: PrDepsFail = was?.head === head ? { ...was, count: was.count + 1, at } : { head, count: 1, since: at, at };
    const row = { repo: item.repo, number: item.number, head: null, ecosystems: "[]", pins: "[]", note, read_at: null, fail_head: fail.head, fails: fail.count, failed_since: fail.since, failed_at: fail.at };
    await q.run(q.k.insertInto("main.pr_deps").values(row)
      .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["note", "fail_head", "fails", "failed_since", "failed_at"]))));
    return fail;
  });
}

export type LinkSource = "manifest" | "body" | "command";
/** `ignored`: a person said the item goes on without its link to `on` (ignoreLink); never a relation. */
type StoredSource = LinkSource | "ignored";
/** A person's `ignore`: the item never waits on `on` for its text, and not for a pin at `head` (the head it was said at). */
export type Ignored = { on: Key; head: string | null };

/**
 * One relation: `item` waits on `on`. `head`/`pin`: the PR head a manifest link was read at and the commit or branch that
 * names `on`; `taskId`/`taskLive`: a command link's autorepin task and whether it is queued or running.
 */
export type ItemLink = { item: Key; on: Key; source: LinkSource; head: string | null; pin: string | null; taskId: number | null; taskLive: boolean; at: string };

/**
 * The links from and to `keys`, by `<repo>#<n>`: what each waits on (`from`), what waits on it (`to`), and the text links a
 * person dropped from it (`ignored`). 1 statement.
 */
export async function loadLinks(db: Db, keys: readonly Key[]): Promise<{ from: Map<string, ItemLink[]>; to: Map<string, ItemLink[]>; ignored: Map<string, Ignored[]> }> {
  const from = new Map<string, ItemLink[]>(), to = new Map<string, ItemLink[]>(), ignored = new Map<string, Ignored[]>();
  if (!keys.length) return { from, to, ignored };
  const q = queryDb(db);
  const pairs = keys.map((k) => [k.repo, k.number] as const);
  const onPairs = kx.tupleIn(db, ["l.on_repo", "l.on_number"], pairs, ["text", "bigint"]);
  const rows = await q.all(q.k.selectFrom("item_links as l").leftJoin("tasks as t", "t.id", "l.task_id")
    .select(["l.repo", "l.number", "l.on_repo", "l.on_number", "l.source", "l.head", "l.pin", "l.task_id", "l.at", "t.state as task_state"])
    .where((eb) => eb.or([kx.refIn(db, "l", pairs), onPairs])), { label: "deps.loadLinks" });
  const want = new Set(keys.map((k) => refOf(k.repo, k.number)));
  for (const r of rows) {
    if ((r.source as StoredSource) === "ignored") {
      const a = refOf(r.repo, Number(r.number));
      if (want.has(a)) (ignored.get(a) ?? ignored.set(a, []).get(a)!).push({ on: { repo: r.on_repo, number: Number(r.on_number) }, head: r.head });
      continue;
    }
    const link: ItemLink = {
      item: { repo: r.repo, number: Number(r.number) }, on: { repo: r.on_repo, number: Number(r.on_number) }, source: r.source as LinkSource,
      head: r.head, pin: r.pin, taskId: r.task_id === null ? null : Number(r.task_id), taskLive: r.task_state === "queued" || r.task_state === "running", at: r.at,
    };
    const a = refOf(link.item.repo, link.item.number), b = refOf(link.on.repo, link.on.number);
    if (want.has(a)) (from.get(a) ?? from.set(a, []).get(a)!).push(link);
    if (want.has(b)) (to.get(b) ?? to.set(b, []).get(b)!).push(link);
  }
  return { from, to, ignored };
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

/** A PR a pin may name, in any state; `head`: the pin is its head commit. */
export type PinnedPr = { number: number; state: string; head: boolean };

/**
 * The PRs of `repo`, in any state, whose head is `sha` or whose commits at their latest read hold it (rows a force-push left
 * from an earlier read do not count). AutoCraft's own merge-batch PRs never count. Head matches first, then by number. 4
 * statements at most.
 */
export async function prsWithCommit(db: Db, repo: string, sha: string): Promise<PinnedPr[]> {
  const q = queryDb(db);
  const heads = await q.all(q.k.selectFrom("items").select(["number", "state"]).where("repo", "=", repo).where("kind", "=", "pr").where("head_oid", "=", sha), { label: "deps.prsWithCommit" });
  const held = await q.all(q.k.selectFrom("pr_commits").select(["number", "seen_at"]).where("repo", "=", repo).where("oid", "=", sha), { label: "deps.prsWithCommit" });
  const others = held.map((r) => Number(r.number)).filter((n) => !heads.some((h) => Number(h.number) === n));
  const latest = others.length ? await q.all(q.k.selectFrom("pr_commits").select((eb) => ["number", eb.fn.max("seen_at").as("m")])
    .where("repo", "=", repo).where(kx.inList(db, "number", others, "bigint")).groupBy("number"), { label: "deps.prsWithCommit" }) : [];
  // A row with no seen_at predates per-read marks: whether the PR still holds it is unknown (a force-push or a retarget to
  // another base may have dropped it), so only rows of the PR's latest read count.
  const current = new Set(held.filter((r) => r.seen_at != null && r.seen_at === latest.find((l) => Number(l.number) === Number(r.number))?.m).map((r) => Number(r.number)));
  const states = current.size ? await q.all(q.k.selectFrom("items").select(["number", "state"]).where("repo", "=", repo).where("kind", "=", "pr")
    .where(kx.inList(db, "number", [...current], "bigint")), { label: "deps.prsWithCommit" }) : [];
  const all: PinnedPr[] = [
    ...heads.map((r) => ({ number: Number(r.number), state: r.state, head: true })),
    ...states.map((r) => ({ number: Number(r.number), state: r.state, head: false })),
  ];
  const batch = await ownBatchPrs(db, repo, all.map((p) => p.number));
  return all.filter((p) => !batch.has(p.number)).sort((x, y) => Number(y.head) - Number(x.head) || x.number - y.number);
}

/** The numbers among `numbers` that are AutoCraft's own merge-batch PRs in `repo`. 1 statement. */
async function ownBatchPrs(db: Db, repo: string, numbers: readonly number[]): Promise<Set<number>> {
  if (!numbers.length) return new Set();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_batches").select("pr_number").where("repo", "=", repo).where(kx.inList(db, "pr_number", numbers, "bigint")), { label: "deps.ownBatchPrs" });
  return new Set(rows.flatMap((r) => (r.pr_number === null ? [] : [Number(r.pr_number)])));
}

/**
 * The PRs of `repo`, in any state, whose head is the branch `branch` of `repo` itself (`slug`: its `owner/name`), not of a
 * fork, with their head commit. 2 statements.
 */
export async function prsOnOwnBranch(db: Db, repo: string, branch: string, slug: string): Promise<{ number: number; state: string; headOid: string | null }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("items as i").select(["i.number", "i.state", "i.head_oid", "i.head_repo"])
    .where("i.repo", "=", repo).where("i.kind", "=", "pr").where("i.head_ref", "=", branch)
    .orderBy("i.number", "desc"), { label: "deps.prsOnOwnBranch" });
  const own = rows.filter((r) => (r.head_repo ?? slug).toLowerCase() === slug.toLowerCase());
  const batch = await ownBatchPrs(db, repo, own.map((r) => Number(r.number)));
  return own.filter((r) => !batch.has(Number(r.number))).map((r) => ({ number: Number(r.number), state: r.state, headOid: r.head_oid }));
}

/**
 * The PRs open items pin (a manifest link, or a person's autorepin while its task is live) or say they depend on while those
 * are open, whatever their own state: a build of the pinned commit needs its head while anything pins it. Each with its state,
 * its head repo (`owner/name`; null: the repo itself) and whether a person started or approved it. 3 statements.
 */
export async function loadPinnedTargets(db: Db): Promise<{ repo: string; number: number; state: string; headRepo: string | null; dependants: Key[] }[]> {
  const q = queryDb(db);
  const links = await q.all(q.k.selectFrom("item_links as l")
    .innerJoin("items as d", (j) => j.onRef("d.repo", "=", "l.repo").onRef("d.number", "=", "l.number"))
    .leftJoin("tasks as t", "t.id", "l.task_id")
    .select(["l.repo", "l.number", "l.on_repo", "l.on_number", "l.source", "t.state as task_state"])
    .where("d.state", "=", "OPEN"), { label: "deps.loadPinnedTargets" });
  const live = links.filter((l) => l.source !== "command" || l.task_state === "queued" || l.task_state === "running");
  const byTarget = new Map<string, { on: Key; body: boolean; pins: boolean; dependants: Key[] }>();
  for (const l of live) {
    const k = refOf(l.on_repo, Number(l.on_number));
    const e = byTarget.get(k) ?? byTarget.set(k, { on: { repo: l.on_repo, number: Number(l.on_number) }, body: false, pins: false, dependants: [] }).get(k)!;
    if (l.source === "body") e.body = true; else e.pins = true;
    e.dependants.push({ repo: l.repo, number: Number(l.number) });
  }
  if (!byTarget.size) return [];
  const targets = [...byTarget.values()];
  const items = await q.all(q.k.selectFrom("items as i").select(["i.repo", "i.number", "i.state", "i.head_repo"]).where("i.kind", "=", "pr")
    .where(kx.refIn(db, "i", targets.map((t) => [t.on.repo, t.on.number] as const))), { label: "deps.loadPinnedTargets" });
  const out: { repo: string; number: number; state: string; headRepo: string | null; dependants: Key[] }[] = [];
  for (const i of items) {
    const e = byTarget.get(refOf(i.repo, Number(i.number)))!;
    if (!e.pins && i.state !== "OPEN") continue;
    out.push({ repo: i.repo, number: Number(i.number), state: i.state, headRepo: i.head_repo, dependants: e.dependants });
  }
  return out.sort((x, y) => x.repo.localeCompare(y.repo) || x.number - y.number);
}

/**
 * Drops an item's text and manifest links to `on` and keeps them out at later reads (a person's `ignore`, recorded as source
 * `ignored` with the head it was said at): the text link for good, a pin while the head is `head`. 1 transaction.
 */
export async function ignoreLink(db: Db, item: Key, on: Key, head: string | null, at: string): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.deleteFrom("main.item_links").where("repo", "=", item.repo).where("number", "=", item.number)
      .where("on_repo", "=", on.repo).where("on_number", "=", on.number).where(kx.inList(db, "source", ["body", "manifest"])));
    await q.run(q.k.insertInto("main.item_links").values({ repo: item.repo, number: item.number, on_repo: on.repo, on_number: on.number, source: "ignored", head, pin: null, task_id: null, at })
      .onConflict((oc) => oc.columns(["repo", "number", "on_repo", "on_number", "source"]).doUpdateSet(kx.excluded(["head", "at"]))));
  });
}

/**
 * For each of `starts`, a chain of waits that comes back to it: the start waits on an open item that waits on … that waits on the
 * start, along manifest and text links and live command links, `maxDepth` steps at most. The chain from the start to the item that
 * waits on it, keyed by the start's ref; a start with none is absent. The searches go step by step together: 2 statements per step.
 */
export async function findWaitCycles(db: Db, starts: readonly Key[], maxDepth = 8): Promise<Map<string, Key[]>> {
  const q = queryDb(db);
  const out = new Map<string, Key[]>();
  type Search = { startKey: string; prev: Map<string, string | null>; keyed: Map<string, Key>; frontier: Key[] };
  let searches: Search[] = [...new Map(starts.map((k) => [refOf(k.repo, k.number), k])).entries()]
    .map(([startKey, k]) => ({ startKey, prev: new Map<string, string | null>([[startKey, null]]), keyed: new Map([[startKey, k]]), frontier: [k] }));
  for (let depth = 0; depth < maxDepth && searches.length; depth++) {
    const nodes = [...new Map(searches.flatMap((x) => x.frontier).map((k) => [refOf(k.repo, k.number), k])).values()];
    const { from } = await loadLinks(db, nodes);
    const edgesOf = (x: Search) => x.frontier.flatMap((k) => (from.get(refOf(k.repo, k.number)) ?? []).filter((l) => l.source !== "command" || l.taskLive).map((l) => [refOf(k.repo, k.number), l.on] as const));
    const edges = new Map(searches.map((x) => [x, edgesOf(x)] as const));
    searches = searches.filter((x) => edges.get(x)!.length > 0);
    const ons = [...new Map([...edges.values()].flat().map(([, on]) => [refOf(on.repo, on.number), on])).values()];
    if (!ons.length) break;
    const open = new Set((await q.all(q.k.selectFrom("items as i").select(["i.repo", "i.number"]).where("i.state", "=", "OPEN")
      .where(kx.refIn(db, "i", ons.map((o) => [o.repo, o.number] as const))), { label: "deps.findWaitCycles" })).map((r) => refOf(r.repo, Number(r.number))));
    const going: Search[] = [];
    for (const x of searches) {
      const next: Key[] = [];
      let found = false;
      for (const [by, on] of edges.get(x)!) {
        const k = refOf(on.repo, on.number);
        if (!open.has(k)) continue;
        if (k === x.startKey) {
          const chain: Key[] = [];
          for (let at: string | null = by; at !== null; at = x.prev.get(at) ?? null) chain.unshift(x.keyed.get(at)!);
          out.set(x.startKey, chain);
          found = true;
          break;
        }
        if (x.prev.has(k)) continue;
        x.prev.set(k, by);
        x.keyed.set(k, on);
        next.push(on);
      }
      if (found || !next.length) continue;
      x.frontier = next;
      going.push(x);
    }
    searches = going;
  }
  return out;
}

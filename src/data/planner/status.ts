// The item state machine's rows (`item_status`, src/core/status): one per item of the plan cache, written by the planner in the
// transaction of the plan cache. Shadow: nothing decides on them yet.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import type { RefKey } from "./types.ts";

const refKey = (repo: string, number: number): RefKey => `${repo}#${number}`;

/** A stored row, as the planner writes it (src/core/status/derive.ts StatusRow). */
export type ItemStatusRow = {
  repo: string; number: number; kind: "pr" | "issue";
  state: string; step: string | null; resource: string | null; external: string | null;
  executorKind: string | null; executorId: number | null;
  owner: string | null; who: string | null; waitCode: string | null; invariant: string | null; detail: string | null; background: string | null;
  key: string; since: string; deadlineAt: string | null;
};

const COLS = ["repo", "number", "kind", "state", "step", "resource", "external", "executor_kind", "executor_id", "owner", "who", "wait_code", "invariant", "detail", "background", "key", "since", "deadline_at"] as const;
type Db_ = { repo: string; number: number; kind: string; state: string; step: string | null; resource: string | null; external: string | null; executor_kind: string | null; executor_id: number | null; owner: string | null; who: string | null; wait_code: string | null; invariant: string | null; detail: string | null; background: string | null; key: string; since: string; deadline_at: string | null };

const toRow = (r: Db_): ItemStatusRow => ({
  repo: r.repo, number: Number(r.number), kind: r.kind as "pr" | "issue", state: r.state, step: r.step, resource: r.resource, external: r.external,
  executorKind: r.executor_kind, executorId: r.executor_id === null ? null : Number(r.executor_id), owner: r.owner, who: r.who, waitCode: r.wait_code,
  invariant: r.invariant, detail: r.detail, background: r.background, key: r.key, since: r.since, deadlineAt: r.deadline_at,
});
const toDb = (r: ItemStatusRow): Db_ => ({
  repo: r.repo, number: r.number, kind: r.kind, state: r.state, step: r.step, resource: r.resource, external: r.external, executor_kind: r.executorKind,
  executor_id: r.executorId, owner: r.owner, who: r.who, wait_code: r.waitCode, invariant: r.invariant, detail: r.detail, background: r.background,
  key: r.key, since: r.since, deadline_at: r.deadlineAt,
});

/** Every stored row by `repo#number`. 1 statement; joins the pass's wave. */
export async function loadItemStatus(db: Db): Promise<Map<RefKey, ItemStatusRow>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.item_status").select([...COLS]), { label: "planner.loadItemStatus" }) as Db_[];
  return new Map(rows.map((r) => [refKey(r.repo, Number(r.number)), toRow(r)]));
}

/** Rows in `states`, or of the refs, oldest `since` first. 1 statement. */
export async function loadItemStatusRows(db: Db, f: { states?: readonly string[]; refs?: readonly (readonly [string, number])[]; overdueAt?: string }): Promise<ItemStatusRow[]> {
  if (f.states?.length === 0 || f.refs?.length === 0) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.item_status as s").select(COLS.map((c) => `s.${c}` as const))
    .where((eb) => {
      const or = [
        ...(f.states ? [eb("s.state", "in", [...f.states])] : []),
        ...(f.refs ? [kx.refIn(db, "s", f.refs)] : []),
        ...(f.overdueAt ? [eb.and([eb("s.deadline_at", "is not", null), eb("s.deadline_at", "<", f.overdueAt), eb("s.state", "<>", "fault")])] : []),
      ];
      return or.length ? eb.or(or) : eb.lit(true);
    })
    .orderBy("s.since").orderBy("s.repo").orderBy("s.number"), { label: "planner.loadItemStatusRows" }) as Db_[];
  return rows.map(toRow);
}

/** Faults and rows past their deadline at `at`: counts and the oldest `since` of each. 1 statement. */
export async function loadStatusHealth(db: Db, at: string): Promise<{ faults: number; overdue: number; oldestFault: string | null; oldestOverdue: string | null; rows: number }> {
  const q = queryDb(db);
  const late = (eb: kx.AnyEb) => eb.and([eb("deadline_at", "is not", null), eb("deadline_at", "<", at), eb("state", "<>", "fault")]);
  const r = await q.get(q.k.selectFrom("main.item_status").select((eb) => [
    eb.fn.countAll<number>().as("n"),
    eb.fn.sum<number>(eb.case().when("state", "=", "fault").then(1).else(0).end()).as("faults"),
    eb.fn.sum<number>(eb.case().when(late(eb)).then(1).else(0).end()).as("overdue"),
    eb.fn.min<string | null>(eb.case().when("state", "=", "fault").then(eb.ref("since")).end()).as("oldest_fault"),
    eb.fn.min<string | null>(eb.case().when(late(eb)).then(eb.ref("since")).end()).as("oldest_overdue"),
  ]), { label: "planner.loadStatusHealth" });
  return { rows: Number(r?.n ?? 0), faults: Number(r?.faults ?? 0), overdue: Number(r?.overdue ?? 0), oldestFault: r?.oldest_fault ?? null, oldestOverdue: r?.oldest_overdue ?? null };
}

export type StatusDiff = { changed: ItemStatusRow[]; gone: RefKey[] };

/** The rows that differ from the stored ones, and the stored refs with no row. */
export function diffItemStatus(rows: readonly ItemStatusRow[], stored: ReadonlyMap<RefKey, ItemStatusRow>): StatusDiff {
  const seen = new Set<RefKey>(), changed: ItemStatusRow[] = [];
  for (const r of rows) {
    const k = refKey(r.repo, r.number);
    seen.add(k);
    const old = stored.get(k);
    if (!old || COLS.some((c) => toDb(old)[c] !== toDb(r)[c])) changed.push(r);
  }
  return { changed, gone: [...stored.keys()].filter((k) => !seen.has(k)) };
}

/** Writes the diff; inside the caller's transaction when one is open. */
export async function saveItemStatus(db: Db, d: StatusDiff): Promise<number> {
  if (!d.changed.length && !d.gone.length) return 0;
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.batches(d.changed)) {
      await q.run(q.k.insertInto("main.item_status").values(part.map(toDb))
        .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(COLS.filter((c) => c !== "repo" && c !== "number")))));
    }
    const pairs = d.gone.map((k) => { const i = k.lastIndexOf("#"); return [k.slice(0, i), Number(k.slice(i + 1))] as [string, number]; });
    for (const part of kx.chunks(pairs)) await q.run(q.k.deleteFrom("main.item_status").where(kx.tupleIn(db, ["repo", "number"], part, ["text", "bigint"])));
  });
  return d.changed.length + d.gone.length;
}

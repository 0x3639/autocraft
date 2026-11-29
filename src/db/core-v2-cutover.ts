// The old core's tables as the core v2 cut-over reads them (`core migrate`, design 10.4) and writes them back on a rollback
// (`core export-intent`, design 10.5): item_workflows, workflow_events and item_status, frozen at the switch, and the
// mirror's open items of tracked repos. The old modules that own these tables are deleted at the switch, so the shapes
// they stored are read here as plain JSON, with only the fields the cut-over needs.
import type { Db } from "./index.ts";
import * as kx from "./kx.ts";
import { queryDb } from "./query-db.ts";
import type { ItemKey, ItemKind } from "../item/contract.ts";

// ---- the old shapes ----------------------------------------------------------------------------------------------------

export type OldEntry = "review" | "fixup" | "implement" | "merge";
export type OldState = "running" | "waiting" | "blocked" | "recommending" | "done" | "stopped" | "closed" | "backlog" | "superseded";
export const OLD_LIVE: readonly OldState[] = ["running", "waiting", "blocked", "recommending"];

/** A numbered part of the old plan (src/workflow/types.ts PlanPart, as stored). */
export type OldPart = {
  n: number; title: string; source: "review" | "change" | "implement"; file?: string; major?: boolean; minor?: true;
  droppedBy?: string; droppedAt?: string; state: "planned" | "dropped" | "fixed";
};

/** The old recommendation (Recommendation), the fields a question or a yes is built from. */
export type OldRec = {
  text: string;
  parts?: { fix?: number[]; drop?: number[] };
  merges?: boolean;
  close?: boolean;
  closeAs?: { as: "completed" | "not-planned" } | { as: "duplicate"; of: { repo: string | null; number: number } };
  backlog?: true;
  author?: "ask" | "scope";
  issue?: { review: number; action: "implement" | "backlog" | "ask"; question?: string };
  again?: "review" | "fixup";
  /** A stuck implementation's Try again: a yes answers the implementation's question with this option. */
  answer?: { question: { implementation: number; round: number }; option: string; label?: string };
  /** The open question of the implementation the recommendation stands for. */
  question?: { implementation: number; round: number };
};

/** The author ask of a workflow that waits for its PR's author (blocker_params.author). */
export type OldAuthorAsk = { login: string | null; head: string; text: string; by: string; at: string };

/** What a held workflow goes back to (blocker_params.held). */
export type OldHeld = { unstarted?: true; rec?: OldRec; blocker?: string; params?: Record<string, unknown> };

export type OldWorkflow = {
  id: number;
  kind: ItemKind;
  entry: OldEntry;
  weight: number;
  state: OldState;
  startedBy: string; startedAt: string; startedVia: string;
  baseHead: string | null; acceptedHead: string | null;
  approvedBy: string | null; approvedAt: string | null; approvedVia: string | null;
  stoppedBy: string | null; stoppedAt: string | null;
  blocker: string | null;
  blockerParams: Record<string, unknown> | null;
  rec: OldRec | null; recAt: string | null; recHead: string | null;
  plan: OldPart[];
  prNumber: number | null;
  reviewAskedAt: string | null;
  takenBy: string | null;
  version: number;
  updatedAt: string;
};

/** An open item of a tracked repo with what the old core held for it. */
export type OldItem = {
  item: ItemKey;
  kind: ItemKind;
  head: string | null;
  /** The newest workflow row of the item, any state; null when it never had one. */
  workflow: OldWorkflow | null;
  /** The last `backlog` event of that workflow (who sent it to the backlog, and when). */
  backlogBy: { login: string; at: string } | null;
  /** The old status state the planner last showed (item_status.state), null when none. */
  status: string | null;
};

// ---- helpers ------------------------------------------------------------------------------------------------------------

const parse = <T>(s: unknown, fallback: T): T => {
  if (typeof s !== "string" || !s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
};
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const key = (repo: string, number: number): string => `${repo}#${number}`;

const WORKFLOW_COLUMNS = [
  "w.id", "w.repo", "w.number", "w.kind", "w.entry", "w.weight", "w.state", "w.started_by", "w.started_at", "w.started_via", "w.base_head", "w.accepted_head",
  "w.approved_by", "w.approved_at", "w.approved_via", "w.stopped_by", "w.stopped_at", "w.blocker", "w.blocker_params", "w.rec", "w.rec_at", "w.rec_head", "w.plan",
  "w.pr_number", "w.review_asked_at", "w.taken_by", "w.version", "w.updated_at",
] as const;

function workflowOf(r: Record<string, unknown>): OldWorkflow {
  return {
    id: Number(r.id), kind: r.kind === "issue" ? "issue" : "pr", entry: String(r.entry) as OldEntry, weight: Number(r.weight), state: String(r.state) as OldState,
    startedBy: String(r.started_by), startedAt: String(r.started_at), startedVia: String(r.started_via),
    baseHead: str(r.base_head), acceptedHead: str(r.accepted_head),
    approvedBy: str(r.approved_by), approvedAt: str(r.approved_at), approvedVia: str(r.approved_via),
    stoppedBy: str(r.stopped_by), stoppedAt: str(r.stopped_at),
    blocker: str(r.blocker), blockerParams: parse<Record<string, unknown> | null>(r.blocker_params, null),
    rec: parse<OldRec | null>(r.rec, null), recAt: str(r.rec_at), recHead: str(r.rec_head),
    plan: parse<OldPart[]>(r.plan, []), prNumber: num(r.pr_number), reviewAskedAt: str(r.review_asked_at), takenBy: str(r.taken_by),
    version: Number(r.version ?? 0), updatedAt: String(r.updated_at),
  };
}

/** The newest workflow row of each item in `refs` (any state). */
async function newestWorkflows(db: Db, refs: readonly ItemKey[] | null): Promise<Map<string, OldWorkflow>> {
  const q = queryDb(db);
  const out = new Map<string, OldWorkflow>();
  const lists = refs === null ? [null] : kx.batches(refs);
  for (const part of lists) {
    if (part && part.length === 0) continue;
    const rows = await q.all(q.k.selectFrom("item_workflows as w").select([...WORKFLOW_COLUMNS])
      .where((eb) => eb("w.id", "=", eb.selectFrom("item_workflows as n").select((e) => e.fn.max("n.id").as("m")).whereRef("n.repo", "=", "w.repo").whereRef("n.number", "=", "w.number")))
      .$if(part !== null, (b) => b.where(kx.refIn(db, "w", part!.map((r) => [r.repo, r.number] as const)))));
    for (const r of rows) out.set(key(String(r.repo), Number(r.number)), workflowOf(r as Record<string, unknown>));
  }
  return out;
}

// ---- migrate: reads ------------------------------------------------------------------------------------------------------

/**
 * The open items of tracked repos the old core holds something for: every one whose newest workflow row is not superseded,
 * done or closed, and every PR the planner last showed in `statuses` (the automatic rule's work, which has no workflow row).
 */
export async function loadOldItems(db: Db, statuses: readonly string[]): Promise<OldItem[]> {
  const q = queryDb(db);
  const open = (b: any) => b.innerJoin("items as i", (j: any) => j.onRef("i.repo", "=", "w.repo").onRef("i.number", "=", "w.number"))
    .innerJoin("tracked_repos as t", "t.name", "w.repo").where("i.state", "=", "OPEN");
  const ended = ["done", "closed", "superseded"];
  const withRows = await q.all(open(q.k.selectFrom("item_workflows as w")).select(["w.repo", "w.number"]).distinct()
    .where((eb: any) => eb("w.id", "=", eb.selectFrom("item_workflows as n").select((e: any) => e.fn.max("n.id").as("m")).whereRef("n.repo", "=", "w.repo").whereRef("n.number", "=", "w.number")))
    .where(kx.inList(db, "w.state", ended, "text", true))) as { repo: string; number: number }[];
  const statusRows = statuses.length === 0 ? [] : await q.all(q.k.selectFrom("item_status as s")
    .innerJoin("items as i", (j) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
    .innerJoin("tracked_repos as t", "t.name", "s.repo")
    .select(["s.repo", "s.number"]).where("i.state", "=", "OPEN").where("i.kind", "=", "pr").where(kx.inList(db, "s.state", statuses)));
  const refs = new Map<string, ItemKey>();
  for (const r of [...withRows, ...statusRows]) refs.set(key(String(r.repo), Number(r.number)), { repo: String(r.repo), number: Number(r.number) });
  const list = [...refs.values()];
  if (list.length === 0) return [];
  const workflows = await newestWorkflows(db, list);
  const items = new Map<string, { kind: ItemKind; head: string | null; status: string | null }>();
  for (const part of kx.batches(list)) {
    const rows = await q.all(q.k.selectFrom("items as i").leftJoin("item_status as s", (j) => j.onRef("s.repo", "=", "i.repo").onRef("s.number", "=", "i.number"))
      .select(["i.repo", "i.number", "i.kind", "i.head_oid", "s.state as status"]).where(kx.refIn(db, "i", part.map((r) => [r.repo, r.number] as const))));
    for (const r of rows) items.set(key(r.repo, Number(r.number)), { kind: r.kind === "issue" ? "issue" : "pr", head: r.head_oid ?? null, status: r.status ?? null });
  }
  const backlogIds = [...workflows.values()].filter((w) => w.state === "backlog").map((w) => w.id);
  const backlog = new Map<number, { login: string; at: string }>();
  for (const part of kx.batches(backlogIds)) {
    const rows = await q.all(q.k.selectFrom("workflow_events").select(["workflow_id", "login", "at"]).where("kind", "=", "backlog")
      .where(kx.inList(db, "workflow_id", part, "bigint")).orderBy("id"));
    for (const r of rows) backlog.set(Number(r.workflow_id), { login: r.login, at: r.at });
  }
  return list.flatMap((item) => {
    const i = items.get(key(item.repo, item.number));
    if (!i) return [];
    const workflow = workflows.get(key(item.repo, item.number)) ?? null;
    return [{ item, kind: i.kind, head: i.head, workflow, backlogBy: workflow ? backlog.get(workflow.id) ?? null : null, status: i.status }];
  });
}

/** A page of the open items of tracked repos, after `after` in (repo, number) order. */
export async function openItemsPage(db: Db, after: ItemKey | null, limit: number): Promise<{ item: ItemKey; kind: ItemKind }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("items as i").innerJoin("tracked_repos as t", "t.name", "i.repo").select(["i.repo", "i.number", "i.kind"])
    .where("i.state", "=", "OPEN")
    .$if(after !== null, (b) => b.where((eb) => eb.or([eb("i.repo", ">", after!.repo), eb.and([eb("i.repo", "=", after!.repo), eb("i.number", ">", after!.number)])])))
    .orderBy("i.repo").orderBy("i.number").limit(limit));
  return rows.map((r) => ({ item: { repo: r.repo, number: Number(r.number) }, kind: r.kind === "issue" ? "issue" : "pr" }));
}

// ---- export-intent: reads and writes ----------------------------------------------------------------------------------------

/** One command or answer event of the core since the switch (item_events), with its stored event. */
export type CoreIntentEvent = { id: number; item: ItemKey; at: string; actor: string | null; via: string | null; kind: "command" | "answer"; data: unknown };

export async function intentEventsSince(db: Db, since: string): Promise<CoreIntentEvent[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_events").select(["id", "repo", "number", "at", "actor", "via", "kind", "data"])
    .where("at", ">=", since).where(kx.inList(db, "kind", ["command", "answer"])).orderBy("id"));
  return rows.map((r) => ({ id: Number(r.id), item: { repo: r.repo, number: Number(r.number) }, at: r.at, actor: r.actor ?? null, via: r.via ?? null, kind: r.kind as "command" | "answer", data: parse<unknown>(r.data, null) }));
}

/** The line an exported event's workflow event carries: it marks the event as written back, so a second run skips it. */
export const exportedLine = (eventId: number): string => `Carried over from core v2 (event ${eventId}).`;
const EXPORTED = /^Carried over from core v2 \(event (\d+)\)\.$/;

/** What the old tables hold for the items a rollback writes back: the newest workflow, the item's kind and the core's accepted head, and which events were written back before. */
export async function loadExportTargets(db: Db, refs: readonly ItemKey[]): Promise<Map<string, { kind: ItemKind; workflow: OldWorkflow | null; acceptedHead: string | null; exported: Set<number> }>> {
  const q = queryDb(db);
  const out = new Map<string, { kind: ItemKind; workflow: OldWorkflow | null; acceptedHead: string | null; exported: Set<number> }>();
  if (refs.length === 0) return out;
  const workflows = await newestWorkflows(db, refs);
  for (const part of kx.batches(refs)) {
    const pairs = part.map((r) => [r.repo, r.number] as const);
    const items = await q.all(q.k.selectFrom("items as i").leftJoin("item_state as s", (j) => j.onRef("s.repo", "=", "i.repo").onRef("s.number", "=", "i.number"))
      .select(["i.repo", "i.number", "i.kind", "i.head_oid", "s.accepted_head"]).where(kx.refIn(db, "i", pairs)));
    for (const r of items) out.set(key(r.repo, Number(r.number)), { kind: r.kind === "issue" ? "issue" : "pr", workflow: workflows.get(key(r.repo, Number(r.number))) ?? null, acceptedHead: r.accepted_head ?? r.head_oid ?? null, exported: new Set() });
    const lines = await q.all(q.k.selectFrom("workflow_events as e").select(["e.repo", "e.number", "e.line"]).where(kx.refIn(db, "e", pairs)).where("e.line", "like", "Carried over from core v2 (event %"));
    for (const r of lines) {
      const m = EXPORTED.exec(r.line ?? "");
      if (m) out.get(key(r.repo, Number(r.number)))?.exported.add(Number(m[1]));
    }
  }
  return out;
}

/** The old workflow row a rollback leaves: `id` null inserts a new one, `deleted` removes the row (a resumed hold nobody had started). */
export type ExportRow = {
  id: number | null; repo: string; number: number; kind: ItemKind; entry: OldEntry; weight: number; state: OldState;
  startedBy: string; startedAt: string; startedVia: string; baseHead: string | null;
  approvedBy: string | null; approvedAt: string | null; approvedVia: string | null;
  stoppedBy: string | null; stoppedAt: string | null;
  blocker: string | null; blockerParams: Record<string, unknown> | null; rec: OldRec | null;
  plan: OldPart[];
  deleted?: true;
};

export type ExportEvent = { login: string; via: string; kind: string; parsed: unknown; line: string; at: string };

/** Writes one item's row and its events, in the caller's write transaction. */
export async function writeExport(db: Db, row: ExportRow, events: readonly ExportEvent[], at: string): Promise<void> {
  const q = queryDb(db);
  const k = q.k as any;
  let id = row.id;
  if (row.deleted) {
    if (id !== null) await q.run(k.deleteFrom("main.item_workflows").where("id", "=", id));
    id = null;
  } else {
    const cols = {
      entry: row.entry, weight: row.weight, state: row.state, approved_by: row.approvedBy, approved_at: row.approvedAt, approved_via: row.approvedVia,
      stopped_by: row.stoppedBy, stopped_at: row.stoppedAt, blocker: row.blocker, blocker_params: row.blockerParams ? JSON.stringify(row.blockerParams) : null,
      rec: row.rec ? JSON.stringify(row.rec) : null, plan: JSON.stringify(row.plan), updated_at: at,
    };
    if (id === null) {
      const got = await q.get(k.insertInto("main.item_workflows").values({
        ...cols, repo: row.repo, number: row.number, kind: row.kind, started_by: row.startedBy, started_at: row.startedAt, started_via: row.startedVia,
        base_head: row.baseHead, accepted_head: row.kind === "pr" ? row.baseHead : null, person_head: row.kind === "pr" ? row.baseHead : null,
      }).returning(["id"])) as { id: number } | undefined;
      id = got ? Number(got.id) : null;
    } else {
      await q.run(k.updateTable("main.item_workflows").set((eb: any) => ({ ...cols, version: eb("version", "+", 1) })).where("id", "=", id));
    }
  }
  if (events.length === 0) return;
  await q.run(k.insertInto("main.workflow_events").values(events.map((e) => ({
    workflow_id: id, repo: row.repo, number: row.number, login: e.login, via: e.via, kind: e.kind, parsed: JSON.stringify(e.parsed), line: e.line, at: e.at,
  }))));
}

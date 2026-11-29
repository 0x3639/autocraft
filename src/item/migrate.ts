// The cut-over migration (design 10.4): copies only what people decided (goal, approval, parts, holds, open questions a
// person must answer, the author ask, the implementation PR link) and lets next() derive the rest through the reducer.
//
// Each item with intent is one write transaction: the row's intent, its question, then one event with key MIGRATE_EVENT that
// the reducer applies, so next() sets the state. An item whose MIGRATE_EVENT event is already in its history is skipped, so a
// second run changes nothing and a run cut short is completed by the next one. A dry run does the same work and rolls each
// transaction back after reading the item's state and line, so its report shows what a real run writes. Every other open
// item of a tracked repo gets an idle row with no goal.
import type { Db } from "../db/index.ts";
import { loadOldItems, openItemsPage, type OldItem, type OldPart, type OldRec, type OldWorkflow } from "../db/core-v2-cutover.ts";
import { ensureItemRow, eventApplied, writeItemRow } from "../data/item/index.ts";
import type { Command } from "../commands/contract.ts";
import { AUTO_RULE, WEIGHT_DEFAULT, WEIGHT_MAX, WEIGHT_MIN, itemId, type Ask, type AuthorAsk, type By, type Goal, type ItemKey, type ItemKind, type ItemRow, type Parked, type Part, type State, type Surface, type Via } from "./contract.ts";
import { reduceItem } from "./reduce.ts";
import { ask } from "./questions.ts";
import { view } from "./view.ts";

/** The event key of the migration's one event per item: its presence marks the item migrated. */
export const MIGRATE_EVENT = "core-v2-migrate";

/**
 * The bulk CLI start of 11-25/26 (design 11, question 6): unapproved rows started from the CLI in this window that still
 * wait for an answer to their recommendation. They move to Not started; their reviews stay in the item history.
 */
export const BULK_START = { via: "cli", from: "2026-11-25T00:00:00Z", to: "2026-11-27T00:00:00Z" } as const;

/** The old statuses of a PR the automatic rule worked on with no workflow row: shown Working (queued, running, waiting outside). */
export const RULE_STATUSES = ["queued", "running", "external"] as const;

/** The old rows' starter for the automatic rule (RULE_STARTER of the old core): the same words as AUTO_RULE. */
const RULE_STARTER = AUTO_RULE;

/**
 * The task a migrated question's cause names: none of the core's tasks asked it (the old core did). A contract request makes
 * `taskId` nullable for this case (core-v2/contract-requests.md).
 */
export const NO_TASK = 0;

/** What the migration writes for one item: the copied intent, the question to open, and the event the reducer applies. */
export type Intent = {
  item: ItemKey;
  kind: ItemKind;
  /** The design 10.4 row the item falls in, as the report shows it. */
  from: string;
  row: Pick<ItemRow, "goal" | "fullReview" | "started" | "approved" | "acceptedHead" | "weight" | "parts" | "authorAsk" | "parked" | "prNumber">;
  ask: Ask | null;
  /** `auto-eligible` for the automatic rule's work: that event's own transition decides the goal (a runner opted in for the repo). */
  event: "migrated" | "auto-eligible";
};

export type MigrationRow = { item: ItemKey; from: string; goal: string | null; state: State; line: string };
export type MigrationReport = {
  /** Open items of tracked repos covered: rows with intent plus idle rows. */
  items: number;
  byState: Partial<Record<State, number>>;
  /** Every item with intent: its old state, its new state and line. */
  rows: MigrationRow[];
  /** Items an earlier run migrated, left as they are. */
  already: number;
  /** Items whose state line came back empty: no item may map to unknown (design 10.2). */
  noLine: ItemKey[];
  failed: { item: ItemKey; error: string }[];
  dryRun: boolean;
};

// ---- the mapping (pure) -----------------------------------------------------------------------------------------------------

const SURFACES: readonly string[] = ["github", "discord", "agent", "dashboard", "cli"];
const asVia = (v: string | null): Via => (v !== null && SURFACES.includes(v) ? (v as Surface) : "migration");
const by = (login: string | null, at: string | null, via: string | null): By | null => (login && at ? { login, at, via: login === RULE_STARTER ? "auto" : asVia(via) } : null);
const clampWeight = (w: number): number => (Number.isFinite(w) ? Math.min(WEIGHT_MAX, Math.max(WEIGHT_MIN, Math.round(w))) : WEIGHT_DEFAULT);

/** An old plan part as a part. A minor finding that is still planned is filed as a follow-up at the merge: `listed`. */
export function partOf(p: OldPart): Part {
  const state = p.state === "planned" && p.minor ? "listed" : p.state;
  return {
    n: p.n, title: p.title, source: p.source === "change" ? "person" : p.source, blocking: p.major === true && !p.minor, state,
    ...(p.file ? { file: p.file } : {}),
    ...(p.state === "dropped" && p.droppedBy ? { droppedBy: p.droppedBy } : {}),
  };
}

/** What a yes to an old recommendation runs, as commands. */
export function commandsOfRec(rec: OldRec, item: ItemKey): Command[] {
  if (rec.close) {
    const a = rec.closeAs;
    if (!a) return [{ word: "close" }];
    return [{ word: "close", reason: a.as === "duplicate" ? { as: "duplicate", of: { repo: a.of.repo ?? item.repo, number: a.of.number } } : { as: a.as } }];
  }
  if (rec.issue?.action === "implement") return [{ word: "implement", thenMerge: false }];
  if (rec.issue?.action === "ask") return [rec.issue.question ? { word: "ask-author", words: rec.issue.question } : { word: "ask-author" }];
  if (rec.backlog || rec.issue?.action === "backlog") return [{ word: "backlog" }];
  if (rec.author) return [{ word: "ask-author" }];
  const out: Command[] = [];
  const fix = rec.parts?.fix ?? [];
  if (fix.length) out.push({ word: "fix", parts: fix });
  for (const n of rec.parts?.drop ?? []) out.push({ word: "drop", part: n });
  if (rec.merges) out.push({ word: "merge", fullReview: false });
  else if (rec.again === "fixup" && !fix.length) out.push({ word: "fix", parts: null });
  if (!out.length) out.push({ word: "review" });
  return out;
}

/** The goal of an old row: on a PR an approval is a merge, otherwise where it entered; an issue implements or is reviewed. */
function goalOf(w: OldWorkflow): { goal: Goal; fullReview: boolean } {
  if (w.kind === "issue") return { goal: w.entry === "implement" ? "implement" : "review", fullReview: false };
  if (w.approvedBy) return { goal: "merge", fullReview: w.entry === "review" || w.entry === "fixup" || w.reviewAskedAt !== null };
  return { goal: w.entry === "implement" ? "implement" : "review", fullReview: false };
}

function baseRow(o: OldItem, w: OldWorkflow, goal: { goal: Goal | null; fullReview: boolean }): Intent["row"] {
  return {
    goal: goal.goal, fullReview: goal.goal === "merge" && goal.fullReview,
    started: goal.goal === null ? null : by(w.startedBy, w.startedAt, w.startedVia),
    approved: goal.goal === null ? null : by(w.approvedBy, w.approvedAt, w.approvedVia),
    acceptedHead: o.kind === "pr" ? w.acceptedHead ?? w.baseHead : null,
    weight: clampWeight(w.weight),
    parts: w.plan.map(partOf),
    authorAsk: null, parked: null,
    prNumber: o.kind === "issue" ? w.prNumber : null,
  };
}

const NONE: Intent["row"] = { goal: null, fullReview: false, started: null, approved: null, acceptedHead: null, weight: WEIGHT_DEFAULT, parts: [], authorAsk: null, parked: null, prNumber: null };

const inBulkStart = (w: OldWorkflow): boolean => w.startedVia === BULK_START.via && w.startedAt >= BULK_START.from && w.startedAt < BULK_START.to && !w.approvedBy;

/** The open question a recommending row keeps, as an ask. */
function recommendationAsk(o: OldItem, w: OldWorkflow, kind: "recommendation" | "decision", recommendation: Command[]): Ask {
  return { kind, text: w.rec!.text, recommendation, cause: { kind, head: o.kind === "pr" ? w.recHead : null, taskId: NO_TASK } };
}

/**
 * The intent of one item, by the rows of design 10.4; null for an item with none (no workflow, or an ended one), which gets
 * an idle row. Pure.
 */
export function intentOf(o: OldItem): Intent | null {
  const w = o.workflow;
  const make = (from: string, row: Intent["row"], q: Ask | null = null, event: Intent["event"] = "migrated"): Intent => ({ item: o.item, kind: o.kind, from, row, ask: q, event });
  if (!w || w.state === "superseded") {
    if (o.kind === "pr" && o.status !== null && (RULE_STATUSES as readonly string[]).includes(o.status)) return make("automatic rule in flight", NONE, null, "auto-eligible");
    return null;
  }
  const approved = w.approvedBy !== null;
  switch (w.state) {
    case "done": case "closed":
      return null;
    case "running":
      return make(`running, ${approved ? "approved" : "not approved"}`, baseRow(o, w, goalOf(w)));
    case "blocked":
      // The old question is not copied: next() derives what is due (a CI fix, a rerun, a conflict) or asks its own.
      return make(`blocked, ${approved ? "approved" : "not approved"}`, baseRow(o, w, goalOf(w)));
    case "waiting": {
      const a = w.blockerParams?.author as { by?: unknown; at?: unknown; text?: unknown } | undefined;
      const authorAsk: AuthorAsk | null = a && typeof a.by === "string" && typeof a.at === "string"
        ? { by: { login: a.by, at: a.at, via: "migration" }, at: a.at, ...(typeof a.text === "string" && a.text ? { text: a.text } : {}) }
        : null;
      return make("waiting for the author", { ...baseRow(o, w, goalOf(w)), authorAsk });
    }
    case "stopped": case "backlog": {
      const held = (w.blockerParams?.held ?? {}) as { unstarted?: true };
      const goal = held.unstarted ? { goal: null, fullReview: false } : goalOf(w);
      const parked: Parked = w.state === "stopped"
        ? { kind: "hold", by: w.stoppedBy ?? w.startedBy, at: w.stoppedAt ?? w.updatedAt }
        : { kind: "backlog", by: w.stoppedBy ?? o.backlogBy?.login ?? w.startedBy, at: w.stoppedAt ?? o.backlogBy?.at ?? w.updatedAt };
      return make(w.state, { ...baseRow(o, w, goal), parked });
    }
    case "recommending": {
      if (!w.rec) return make("recommending, no recommendation", baseRow(o, w, goalOf(w)));
      if (w.kind === "issue" && w.entry === "implement") {
        // A stuck implementation's Try again is derived again (an implement task, or wait infra); its question is not copied.
        if (w.rec.answer || !w.rec.question) return make("recommending, implement stuck", baseRow(o, w, goalOf(w)));
        return make("recommending, implement asked", baseRow(o, w, goalOf(w)), recommendationAsk(o, w, "decision", [{ word: "implement", thenMerge: approved }]));
      }
      if (w.startedBy === RULE_STARTER) {
        // The automatic rule stopped for a person's judgement: the rule's approval stays, and a person decides.
        const rule = (at: string): By => ({ login: AUTO_RULE, at, via: "auto" });
        const row = { ...baseRow(o, w, { goal: "merge", fullReview: false }), started: rule(w.startedAt), approved: rule(w.approvedAt ?? w.startedAt) };
        return make("recommending, automatic rule", row, recommendationAsk(o, w, "decision", commandsOfRec(w.rec, o.item)));
      }
      // An approved item asks only at a hard blocker: next() derives what is due.
      if (approved) return make("recommending, approved", baseRow(o, w, goalOf(w)));
      if (inBulkStart(w)) return make("recommending, bulk CLI start", NONE);
      return make("recommending", baseRow(o, w, { goal: "review", fullReview: false }), recommendationAsk(o, w, "recommendation", commandsOfRec(w.rec, o.item)));
    }
  }
  return null;
}

/**
 * An issue's implementation PR takes the issue's intent when it has none of its own: approved → goal merge with a full
 * review, by the same approver; otherwise goal review. Pure.
 */
export function prIntentOf(issue: Intent, pr: OldItem): Intent | null {
  if (issue.row.goal !== "implement" || issue.row.parked || pr.kind !== "pr") return null;
  const approved = issue.row.approved;
  return {
    item: pr.item, kind: "pr", from: `implementation PR of ${itemId(issue.item)}`, ask: null, event: "migrated",
    row: { ...NONE, goal: approved ? "merge" : "review", fullReview: approved !== null, started: issue.row.started, approved, acceptedHead: pr.workflow?.acceptedHead ?? pr.head, weight: issue.row.weight },
  };
}

/** Every item's intent, the implementation PRs included. `openPr` finds an open PR among the old items. Pure. */
export function intentsOf(items: readonly OldItem[], openPr: (k: ItemKey) => OldItem | null): Intent[] {
  const out = new Map<string, Intent>();
  for (const o of items) {
    const i = intentOf(o);
    if (i) out.set(itemId(o.item), i);
  }
  for (const i of [...out.values()]) {
    if (i.kind !== "issue" || i.row.prNumber === null) continue;
    const k = { repo: i.item.repo, number: i.row.prNumber };
    if (out.has(itemId(k))) continue;
    const pr = openPr(k);
    const p = pr ? prIntentOf(i, pr) : null;
    if (p) out.set(itemId(k), p);
  }
  return [...out.values()];
}

/** The state an item holds between its intent and the reducer's event, inside one transaction, so the row's checks hold. */
function interimState(i: Intent): State {
  if (i.row.parked) return "parked";
  if (i.ask) return "asking";
  return i.row.goal === null ? "idle" : "working";
}

// ---- the run ------------------------------------------------------------------------------------------------------------------

/** The parts of the core the migration goes through; the real ones by default. */
export type MigrateDeps = {
  ensureItemRow: typeof ensureItemRow;
  writeItemRow: typeof writeItemRow;
  eventApplied: typeof eventApplied;
  ask: typeof ask;
  reduceItem: typeof reduceItem;
  /** The item's state and its one state line, read inside the item's transaction. */
  describe: (db: Db, item: ItemKey) => Promise<{ state: State; line: string } | null>;
  loadOldItems: typeof loadOldItems;
  openItemsPage: typeof openItemsPage;
};

export const migrateDeps: MigrateDeps = {
  ensureItemRow, writeItemRow, eventApplied, ask, reduceItem, loadOldItems, openItemsPage,
  describe: async (db, item) => {
    const v = await view(db, item);
    return v ? { state: v.state, line: v.line } : null;
  },
};

const PAGE = 500;

/** Rolls a dry run's transaction back, carrying what it read. */
class DryRun extends Error {
  readonly result: { state: State; line: string };
  constructor(result: { state: State; line: string }) {
    super("dry run");
    this.result = result;
  }
}

export async function migrate(db: Db, o: { dryRun: boolean; now: string }, deps: MigrateDeps = migrateDeps): Promise<MigrationReport> {
  const now = o.now;
  const old = await deps.loadOldItems(db, RULE_STATUSES);
  const byKey = new Map(old.map((x) => [itemId(x.item), x]));
  const intents = intentsOf(old, (k) => byKey.get(itemId(k)) ?? null);
  const report: MigrationReport = { items: 0, byState: {}, rows: [], already: 0, noLine: [], failed: [], dryRun: o.dryRun };
  const count = (s: State, n = 1) => { report.byState[s] = (report.byState[s] ?? 0) + n; };

  for (const i of intents) {
    const one = async (): Promise<{ state: State; line: string } | "already"> => {
      if (await deps.eventApplied(db, i.item, MIGRATE_EVENT)) return "already";
      const base = await deps.ensureItemRow(db, i.item, i.kind, now);
      const row: ItemRow = { ...base, ...i.row, state: interimState(i), wait: null, mergeQueued: null, updatedAt: now };
      if (!(await deps.writeItemRow(db, row, base.version))) throw new Error("the row was written meanwhile");
      if (i.ask) await deps.ask(db, i.item, i.ask, now);
      const r = await deps.reduceItem(db, { item: i.item, at: now, key: MIGRATE_EVENT, kind: i.event });
      const d = (await deps.describe(db, i.item)) ?? { state: r.after, line: "" };
      if (o.dryRun) throw new DryRun(d);
      return d;
    };
    try {
      let got: { state: State; line: string } | "already";
      try {
        got = await db.write(one);
      } catch (e) {
        if (!(e instanceof DryRun)) throw e;
        got = e.result;
      }
      report.items += 1;
      if (got === "already") { report.already += 1; continue; }
      count(got.state);
      report.rows.push({ item: i.item, from: i.from, goal: i.row.goal, state: got.state, line: got.line });
      if (!got.line.trim()) report.noLine.push(i.item);
    } catch (e) {
      report.failed.push({ item: i.item, error: e instanceof Error ? e.message : String(e) });
    }
  }

  // Every other open item: an idle row with no goal; an existing row is left as it is.
  const intentKeys = new Set(intents.map((i) => itemId(i.item)));
  let after: ItemKey | null = null;
  for (;;) {
    const page = await deps.openItemsPage(db, after, PAGE);
    if (page.length === 0) break;
    after = page[page.length - 1]!.item;
    const rest = page.filter((p) => !intentKeys.has(itemId(p.item)));
    if (!o.dryRun && rest.length) await db.write(async () => { for (const p of rest) await deps.ensureItemRow(db, p.item, p.kind, now); });
    report.items += rest.length;
    if (rest.length) count("idle", rest.length);
    if (page.length < PAGE) break;
  }
  return report;
}

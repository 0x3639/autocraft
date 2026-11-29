// The archive of the decision system, which the switch to the maintainer workflow made: people's answers, the open questions and the
// actions taken for them became `archived` workflow events, one per item a decision names, or an audit row for a decision that names
// none. The switch ran once on every database (its marker is SWITCH_KEY); the removal of the retired tables (src/db/retired.ts)
// archives with the same functions what is left before it drops `decisions` and `actions`.
//
// Idempotent: the archive skips rows it has written (unique index workflow_events_archived), and the audit rows of decisions without
// an item are written once each.
import type { Db } from "./index.ts";
import * as kx from "./kx.ts";
import { queryDb } from "./query-db.ts";

/** The settings row that records the switch: `{ at, heartbeat }`. */
export const SWITCH_KEY = "workflow_switch";
const ACTOR = "pipeline";
const WITHDRAWN = "withdrawn";
const PIPELINE_ANSWERS = [WITHDRAWN, "superseded"];
const PAGE = 500;
/** Longest question or reason kept on an archived line. */
const LINE_CHARS = 300;

/** What an archive pass wrote, by kind. */
export type ArchiveReport = { archived: { answered: number; withdrawn: number; actions: number; withoutItem: number } };

type Row = Record<string, any>;
/** Read at each use: the builder of the open transaction. */
const q = (db: Db): any => queryDb(db).k;
const all = (db: Db, x: any): Promise<Row[]> => queryDb(db).all(x) as Promise<Row[]>;
const run = (db: Db, x: any): Promise<{ changes: number }> => queryDb(db).run(x);
const key = (r: { repo: string; number: number | string }): string => `${r.repo}#${r.number}`;

function parse(text: unknown): unknown {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** One line of at most LINE_CHARS characters. */
const oneLine = (text: string): string => {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > LINE_CHARS ? `${s.slice(0, LINE_CHARS - 1)}…` : s;
};

type Archived = { repo: string; number: number; login: string; legacy: string; line: string; at: string };

/** Writes archived events; a row already archived (same item and `legacy`) is skipped. Returns how many it wrote. */
async function addArchived(db: Db, rows: Archived[]): Promise<number> {
  let n = 0;
  for (const part of kx.batches(rows)) {
    n += (await run(db, q(db).insertInto("main.workflow_events").values(part.map((e) => ({
      workflow_id: null, repo: e.repo, number: e.number, login: e.login, via: "cli", kind: "archived",
      parsed: JSON.stringify({ kind: "archived", legacy: e.legacy }), line: e.line, at: e.at,
    }))).onConflict((oc: any) => oc.doNothing()))).changes;
  }
  return n;
}

type ItemAnswer = { repo: string; number: number; answer?: string };

/** The items of a decision: its own, or those its `items` JSON names. */
function itemsOf(d: Row): ItemAnswer[] {
  if (d.number !== null && d.repo !== null) return [{ repo: d.repo as string, number: Number(d.number) }];
  const list = (text: unknown): ItemAnswer[] => {
    const v = parse(text);
    return (Array.isArray(v) ? v : []).filter((x): x is ItemAnswer => typeof x?.repo === "string" && Number.isInteger(x?.number));
  };
  const other = new Map(list(d.exceptions).map((x) => [key(x), x.answer]));
  return list(d.items).map((x) => ({ repo: x.repo, number: x.number, answer: other.get(key(x)) }));
}

/** The label of an answer among the decision's options, else its key. */
function labelOf(d: Row, answer: string): string {
  const options = parse(d.options);
  const label = (Array.isArray(options) ? options : []).find((x) => x?.key === answer)?.label as unknown;
  return typeof label === "string" && label ? label : answer;
}

/**
 * Archives every decision a person answered, at the time of the answer, and, with `open`, every unanswered one as withdrawn:
 * one event per item it names (open questions with the same text on one item make one), or an audit row for a decision that
 * names none. What the pipeline withdrew or replaced by itself is left out.
 * Paged by id, a transaction per page.
 */
export async function archiveDecisions(db: Db, r: ArchiveReport, now: string, open: boolean): Promise<void> {
  const listed = new Set((await all(db, q(db).selectFrom("main.audit").select("target").where("action", "=", "decision-archived"))).map((x) => x.target as string));
  for (let last = ""; ;) {
    const page = await all(db, q(db).selectFrom("main.decisions").select(["id", "kind", "repo", "number", "items", "question", "options", "exceptions", "answer", "answered_by", "answered_at", "asked_at"])
      .where("id", ">", last).where((eb: any) => eb.or([...(open ? [eb("answer", "is", null)] : []), answeredByPerson(eb)])).orderBy("id").limit(PAGE));
    if (!page.length) return;
    last = page.at(-1)!.id as string;
    const answered: Archived[] = [];
    const withdrawn: Archived[] = [];
    const audits: Row[] = [];
    for (const d of page) {
      const done = d.answer !== null;
      const items = itemsOf(d);
      const line = (answer: string | null): string => (answer === null ? `${oneLine(d.question)} Withdrawn at the switch to the maintainer workflow.`
        : `${oneLine(d.question)} Answer: ${oneLine(labelOf(d, answer))}.`);
      const login = (d.answered_by as string | null) ?? ACTOR;
      const at = (done ? (d.answered_at ?? d.asked_at) as string : now);
      const id = `decision:${d.id}${done ? "" : ":open"}`;
      const legacy = done ? id : `open:${oneLine(d.question)}`;
      for (const i of items) (done ? answered : withdrawn).push({ repo: i.repo, number: i.number, login, legacy, line: line(done ? i.answer ?? d.answer as string : null), at });
      if (!items.length && !listed.has(id)) audits.push({ at, login, action: "decision-archived", target: id, details: JSON.stringify({ repo: d.repo, kind: d.kind, line: line(d.answer as string | null) }) });
    }
    await db.write(async () => {
      r.archived.answered += await addArchived(db, answered);
      r.archived.withdrawn += await addArchived(db, withdrawn);
      if (audits.length) await run(db, q(db).insertInto("main.audit").values(audits));
    });
    r.archived.withoutItem += audits.length;
  }
}

/** A person's answer (an early one names nobody): not one the pipeline gave to close a question that no longer applied. */
const answeredByPerson = (eb: any): any => eb.and([eb("answer", "is not", null), eb("answer", "not in", PIPELINE_ANSWERS), eb(eb.fn.coalesce("answered_by", eb.val("")), "<>", ACTOR)]);

const ACTION_WORDS: Record<string, string> = { "comment-close": "Comment and close" };

/** Archives every row of `actions`, once per state it was seen in. */
export async function archiveActions(db: Db, r: ArchiveReport): Promise<void> {
  for (let last = 0; ;) {
    const page = await all(db, q(db).selectFrom("main.actions as a").leftJoin("main.decisions as d", "d.id", "a.decision_id")
      .select(["a.id", "a.repo", "a.number", "a.kind", "a.state", "a.comment_url", "a.reason", "a.created_at", "d.answered_by"]).where("a.id", ">", last).orderBy("a.id").limit(PAGE));
    if (!page.length) return;
    last = Number(page.at(-1)!.id);
    const rows = page.map((a): Archived => ({
      repo: a.repo, number: Number(a.number), login: a.answered_by ?? ACTOR, legacy: `action:${a.id}:${a.state}`, at: a.created_at,
      line: oneLine(`${ACTION_WORDS[a.kind as string] ?? a.kind}: ${a.state}${a.reason ? ` (${a.reason})` : ""}${a.comment_url ? ` ${a.comment_url}` : ""}`),
    }));
    r.archived.actions += await db.write(() => addArchived(db, rows));
  }
}

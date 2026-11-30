// One item on the new core: view() plus the item's tasks, runs and questions. GET /api/v2/items/:repo/:n
import { loadCards } from "../../../data/views/core-items.ts";
import { markNotesRead, questionsOf } from "../../../data/item/index.ts";
import { countQueuedInteractive } from "../../../data/runners/index.ts";
import { loadQuiet } from "../../../data/security/index.ts";
import { loadRouteView, talkOf } from "../../../runner/core-route.ts";
import { runsOf, tasksOf } from "../../../data/task/index.ts";
import { commandsText } from "../../../item/line.ts";
import { view } from "../../../item/view.ts";
import { itemId, type ItemKey, type Question, type Talk } from "../../../item/contract.ts";
import { HttpError } from "../../server/util.ts";
import type { Req } from "../../types.ts";
import { needVisible } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { mayRunRepo } from "../../repo-access.ts";
import { relationsOf } from "../../../deps/relations.ts";
import { isHiddenRepo } from "../../../data/control/index.ts";
import { factsOf, headOf, historyFor, questionShape, reader, refOf, stateFields, veilFacts, veiled, stateFor } from "./common.ts";
import type { ItemQuestionShape, ItemResponse, ItemRunShape, ItemTaskShape } from "./shapes.ts";

const TASKS = 20;

export const endText = (e: import("../../../task/contract.ts").RunEnd | null): string | null =>
  !e ? null : e.end === "infra" || e.end === "stopped" ? e.error : e.outcome === "failed" ? e.why : null;

export function questionOf(q: Question): ItemQuestionShape {
  return {
    id: q.id, kind: q.kind, text: q.text, yesRuns: q.recommendation, yesLine: commandsText(q.recommendation), options: q.options, state: q.state, askedAt: q.askedAt,
    answeredBy: q.answer?.by.login ?? null, answerText: q.answer?.text ?? null, withdrawnWhy: q.withdrawn?.why ?? null,
  };
}

export async function get(db: Db, req: Req): Promise<ItemResponse> {
  const number = Number(req.params.n);
  if (!Number.isInteger(number)) throw new HttpError(400, "not an item number");
  return itemResponse(db, req, { repo: req.params.repo!, number });
}

/** How long one reader's talk state on one item is reused: every change of the core reads the open item again. */
const TALK_KEEP_MS = 3_000;
const talkKept = new Map<string, { at: number; talk: Promise<Talk> }>();

/** Whether a model can read what the reader writes on the item now; the composer shows it before they type (Talk). */
function talkFor(db: Db, login: string, item: ItemKey): Promise<Talk> {
  const now = Date.now();
  const key = `${login.toLowerCase()}\n${itemId(item)}`;
  const hit = talkKept.get(key);
  if (hit && now - hit.at < TALK_KEEP_MS) return hit.talk;
  for (const [k, v] of talkKept) if (now - v.at >= TALK_KEEP_MS) talkKept.delete(k);
  const talk = (async () => {
    const [v, ahead, quiet] = await Promise.all([loadRouteView(db, now), countQueuedInteractive(db), loadQuiet(db, [itemId(item)])]);
    return talkOf(v, login, item.repo, { quiet: quiet.size > 0, ahead });
  })();
  talkKept.set(key, { at: now, talk });
  void talk.catch(() => talkKept.delete(key));
  return talk;
}

/**
 * POST /api/v2/items/:repo/:n/notes/read: the reader has seen the notes written to them on the item, which leaves their inbox.
 * The pane sends it once a note is in view; reading the item has no side effects.
 */
export async function notesRead(db: Db, req: Req): Promise<{ read: number }> {
  const number = Number(req.params.n);
  if (!Number.isInteger(number)) throw new HttpError(400, "not an item number");
  const repo = req.params.repo!;
  await needVisible(db, req, repo);
  return { read: await markNotesRead(db, { repo, number }, req.user.login, new Date().toISOString()) };
}

/** The item page's response for the reader of `req`; 404 when the repo is not visible to them or the item is not on the core. */
export async function itemResponse(db: Db, req: Req, item: ItemKey): Promise<ItemResponse> {
  const { repo, number } = item;
  await needVisible(db, req, repo);
  const v = await view(db, item);
  if (!v) throw new HttpError(404, `no item ${repo}#${number} on the core`);
  const r = await reader(db, req);
  const quiet = veiled(r, item);
  const staff = r.staff && !quiet;
  const [cards, tasks, questions, canAct, relations] = await Promise.all([
    loadCards(db, [item]), tasksOf(db, item, { limit: TASKS }), questionsOf(db, item), mayRunRepo(req.user, repo), relationsOf(db, [item], (o) => !isHiddenRepo(r.hidden, o)),
  ]);
  const rel = relations.get(refOf(item)) ?? { waitsOn: [], neededBy: [] };
  const talk = canAct ? await talkFor(db, req.user.login, item) : null;
  const runs = await Promise.all(tasks.map((t) => runsOf(db, t.id)));
  const taskShapes: ItemTaskShape[] = tasks.map((t, i) => ({
    id: t.id, kind: t.kind, scope: t.scope, pushes: t.pushes, state: t.state, outcome: t.outcome, requestedBy: t.requestedBy?.login ?? null, createdAt: t.createdAt,
    endedAt: t.endedAt, tries: t.tries, infraFailures: t.infraFailures, notBefore: t.notBefore,
    summary: staff ? t.result?.summary ?? null : null, instruction: staff ? t.instruction : null, conflicts: staff ? t.result?.conflicts ?? [] : [],
    runs: (runs[i] ?? []).map((run): ItemRunShape => ({
      id: run.id, try: run.try, runner: run.runner?.login ?? null, claimedAt: run.claimedAt, endedAt: run.endedAt, end: run.end?.end ?? null,
      outcome: run.end?.end === "outcome" ? run.end.outcome : null, layer: run.end?.end === "infra" ? run.end.layer : null, turns: run.turns, cost: run.cost, ...(run.costUnreported && { costUnreported: run.costUnreported }),
      error: staff ? endText(run.end) : null,
    })),
  }));
  const state = stateFields(v);
  const facts = factsOf(cards.get(refOf(item)));
  return {
    item, kind: v.kind, ...(quiet ? veilFacts(facts) : facts), ...stateFor(state, r, quiet),
    question: v.question && !quiet ? questionShape(v.question) : null, head: headOf(cards.get(refOf(item)), quiet),
    parts: quiet ? [] : v.parts, link: v.link, tasks: quiet ? [] : taskShapes,
    questions: quiet ? [] : questions.map(questionOf),
    history: quiet ? [] : historyFor(v.history, r.staff), canAct, talk, waitsOn: rel.waitsOn, neededBy: rel.neededBy,
  };
}

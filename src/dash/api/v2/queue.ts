// The merge queue on the new core: each repo's merge order from queueOf() with the item's view, and its train's cars. GET /api/v2/queue?repo=
import { loadCards } from "../../../data/views/core-items.ts";
import { loadItemRows } from "../../../data/item/index.ts";
import { itemId, WEIGHT_DEFAULT } from "../../../item/contract.ts";
import { views } from "../../../item/view.ts";
import { queueOf } from "../../../merge/adapter.ts";
import { loadTrain } from "../../../data/merge/index.ts";
import { carLines } from "../../../merge/queue-view.ts";
import type { Req } from "../../types.ts";
import { visibleRepos } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { reader, refOf, veilEntry, veiled } from "./common.ts";
import type { QueueEntryShape, QueueResponse } from "./shapes.ts";

export async function get(db: Db, req: Req): Promise<QueueResponse> {
  const all = await visibleRepos(db, req);
  const only = req.query.get("repo");
  const repos = only ? all.filter((r) => r === only) : all;
  const r = await reader(db, req);
  const out: QueueResponse["repos"] = [];
  for (const repo of repos) {
    const queue = await queueOf(db, repo);
    // Car members stay queued until they land, so a repo with an empty queue has no car to show.
    if (!queue.entries.length) continue;
    const keys = queue.entries.map((e) => e.item);
    const [vs, cards, rows, train] = await Promise.all([views(db, keys), loadCards(db, keys), loadItemRows(db, keys), loadTrain(db, repo)]);
    const entries: QueueEntryShape[] = [];
    queue.entries.forEach((e, i) => {
      const v = vs.get(refOf(e.item));
      if (!v) return;
      const row = rows.get(itemId(e.item));
      const quiet = veiled(r, e.item);
      const { title, author, url, githubState, draft, createdAt, updatedAt, line, label, delayed } = veilEntry(r, v, cards.get(refOf(e.item)));
      // A veiled entry keeps only its place: who approved it, its weight, head and car stay blank.
      entries.push({
        title, author, url, githubState, draft, createdAt, updatedAt, item: e.item, place: i + 1, line, label, delayed,
        ...(quiet
          ? { approver: null, weight: WEIGHT_DEFAULT, head: "", batch: null, redMain: false }
          : { approver: e.approver, weight: e.rank.weight, head: e.head, batch: v.queue?.batch ?? null, redMain: e.rank.redMain }),
        refused: r.staff && !quiet ? row?.mergeRefused?.reason ?? null : null,
      });
    });
    // As in its entry, a veiled PR's car is not shown: it is left out of the cars' members.
    const quiet = new Set(queue.entries.filter((e) => veiled(r, e.item)).map((e) => e.item.number));
    const cars = (await carLines(db, train, new Date())).map((c) => ({ id: c.id, index: c.index, of: c.of, state: c.state, pr: c.pr, members: c.members.filter((n) => !quiet.has(n)), minutesLeft: c.minutesLeft }));
    out.push({ repo, entries, cars });
  }
  return { repos: out };
}

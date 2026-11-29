// The Repos page and the count of open questions addressed to the reader (GET /api/maintain/repos, /api/maintain/asked).
import type { MaintainRepo } from "../../../web/src/api/types.ts";
import { parseTripKey } from "../../core/push-outcome.ts";
import * as control from "../../data/control/index.ts";
import { liveCountsByRepo, openQuestionsFor } from "../../data/item/index.ts";
import * as mirror from "../../data/mirror/index.ts";
import type { Db } from "../../db/index.ts";
import { mayRunRepo } from "../repo-access.ts";
import type { Req } from "../types.ts";
import { stepTitle } from "./step-title.ts";
import { allVisibleRepos, blankIfHidden, hiddenRepos } from "./visible.ts";

const WEEK_MS = 7 * 24 * 3600 * 1000;
const FAR = "9999-12-31";

/** How many open questions are addressed to the reader. */
export async function asked(db: Db, req: Req): Promise<{ count: number }> {
  return { count: (await openQuestionsFor(db, req.user.login)).length };
}

/** The Repos page, for every role. Counts and switches are the reader's visible tracked repos; only who may act differs. */
export async function repos(db: Db, req: Req): Promise<MaintainRepo[]> {
  const names = await allVisibleRepos(db, req);
  if (!names.length) return [];
  const hidden = await hiddenRepos(db, req);
  const since = new Date(Date.now() - WEEK_MS).toISOString();
  const [tracked, open, mergedWeek, trips, live] = await db.together(() => Promise.all([
    control.loadTrackedRepos(db, names),
    mirror.countItems(db, { repos: names, states: ["OPEN"] }, "repo"),
    mirror.countItems(db, { repos: names, mergedBetween: [since, FAR] }, "repo"),
    control.loadTrips(db, { active: true }),
    liveCountsByRepo(db, names),
  ]));
  const allTrips = [...trips.values()].sort((a, b) => a.trippedAt.localeCompare(b.trippedAt));
  const out: MaintainRepo[] = [];
  for (const r of [...tracked.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const stops: MaintainRepo["trips"] = [];
    for (const trip of allTrips) {
      const k = parseTripKey(trip.stage);
      if (k?.repo !== r.name) continue;
      stops.push({ key: trip.stage, text: `${stepTitle(k.stage)}: ${blankIfHidden(trip.reason, hidden)}`, since: trip.trippedAt, canResume: await control.mayResumeTrip(db, req.user, trip.stage) });
    }
    const c = live.get(r.name);
    out.push({ name: r.name, on: r.on, canRun: await mayRunRepo(req.user, r.name), open: open.get(r.name) ?? 0, started: c?.started ?? 0, waiting: c?.waiting ?? 0, mergedWeek: mergedWeek.get(r.name) ?? 0, trips: stops });
  }
  return out;
}

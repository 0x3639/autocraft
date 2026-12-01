// How long a repo's CI takes, for the Delayed bound of a `ci` wait (WAIT_TABLE: twice the median). Read from the mirror's
// default-branch CI history, the same heads the merge line's CI report bound reads (loadMainCiTimes).
// reads: main.main_ci
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";

/** Newest settled default-branch heads a median is taken over. */
const HEADS = 20;
const SETTLED = ["red", "green", "optional"];

/** Median of the times, or null for none. */
export function medianMs(times: number[]): number | null {
  if (!times.length) return null;
  const s = [...times].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** The median time (ms) a repo's newest settled default-branch heads took from first seen to settled; null without history. Heads first seen already settled tell nothing. */
export async function ciMedianMsOf(db: Db, repo: string): Promise<number | null> {
  const q = queryDb(db);
  const rows = await q.all(
    q.k.selectFrom("main.main_ci as m").where("m.repo", "=", repo).where("m.state", "in", SETTLED).whereRef("m.state_changed_at", ">", "m.first_seen_at")
      .select(["m.first_seen_at", "m.state_changed_at"]).orderBy("m.first_seen_at", "desc").limit(HEADS),
    { label: "item.ciMedianMs" },
  );
  const times = rows.map((r) => Date.parse(r.state_changed_at) - Date.parse(r.first_seen_at)).filter((ms) => Number.isFinite(ms) && ms > 0);
  return medianMs(times);
}

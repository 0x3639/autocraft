// The live automatic autorepins an older release queued carry the fix-up kind they route as (TaskTrigger.routeAs), which the
// routing reads. It runs at every open (src/db/open.ts), so the tasks an older pod queues during a rollout get it too; a second
// run changes nothing.
import type { Db } from "./index.ts";
import { queryDb } from "./query-db.ts";

/** Adds `routeAs: "fix"` to the triggers of live autorepin tasks without one; returns how many. */
export async function markAutorepinRoutes(db: Db): Promise<number> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("tasks").select(["id", "trigger"]).where("state", "in", ["queued", "running"]).where("kind", "=", "do")
    .where("trigger", "like", '%"preset":"autorepin"%').where("trigger", "not like", '%"routeAs"%'));
  if (!rows.length) return 0;
  return await db.write(async () => {
    let n = 0;
    for (const r of rows) {
      let trigger: Record<string, unknown>;
      try { trigger = JSON.parse(r.trigger as string) as Record<string, unknown>; } catch { continue; }
      n += (await q.run(q.k.updateTable("tasks").set({ trigger: JSON.stringify({ ...trigger, routeAs: "fix" }) }).where("id", "=", r.id).where("trigger", "=", r.trigger))).changes;
    }
    return n;
  });
}

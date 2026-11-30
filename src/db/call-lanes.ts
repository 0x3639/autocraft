// Live calls an older release queued on an interactive prompt carry the interactive lane in remote_calls.lane, which the claim reads.
// It runs at every open (src/db/open.ts), so the calls an older pod queues during a rollout get it too; a second run changes nothing.
import type { Db } from "./index.ts";
import { queryDb } from "./query-db.ts";
import { INTERACTIVE_PROMPTS } from "../data/runners/calls-shared.ts";

/** Marks the queued and leased calls of interactive prompts that have no lane; returns how many. */
export async function markCallLanes(db: Db): Promise<number> {
  const q = queryDb(db);
  return await db.write(async () => (await q.run(q.k.updateTable("remote_calls").set({ lane: "interactive" })
    .where("state", "in", ["queued", "leased"]).where("lane", "is", null)
    .where((eb) => eb.or(INTERACTIVE_PROMPTS.map((p) => eb("prompt_id", "like", `${p}%`)))))).changes);
}

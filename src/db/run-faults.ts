// Runs an older release marked as AutoCraft's own fault with layer 'harness' (an own fault's end, and an own failed try) carry it
// in the fault column, with no layer. It runs at every open (src/db/open.ts), so the rows an older pod writes during a rollout
// are moved too; a partial index finds them, and a second run changes nothing.
import type { Db } from "./index.ts";
import { queryDb } from "./query-db.ts";

/** Moves layer 'harness' to fault 'own'; returns how many runs it moved. */
export async function moveRunFaults(db: Db): Promise<number> {
  const q = queryDb(db);
  return await db.write(async () => (await q.run(q.k.updateTable("task_runs").set({ fault: "own", layer: null }).where("layer", "=", "harness"))).changes);
}

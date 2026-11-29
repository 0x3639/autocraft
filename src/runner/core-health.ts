// AutoCraft's own faults in item core tasks (a HarnessFault, an unbuilt seam), kept in one setting row that the task step
// writes and the health checks (src/health-checks.ts) read. The sweep's record is the lane_state mark (src/data/jobs/lanes.ts).
import type { Db } from "../db/index.ts";
import { freshConfig, SETTINGS, writeSetting } from "../data/control/index.ts";
import { itemId, type ItemKey } from "../item/contract.ts";

/** One fault of AutoCraft's own in a task: no try and no layer's failure. */
export type CoreFault = { at: string; taskId: number; kind: string; item: string; error: string };
export type CoreHealth = { faults: CoreFault[] };

/** Faults kept, newest last. */
const FAULTS_KEPT = 20;

export async function loadCoreHealth(db: Db): Promise<CoreHealth> {
  const raw = (await freshConfig(db, [SETTINGS.coreHealth.name])).coreHealth;
  try {
    const v = raw ? (JSON.parse(raw) as Partial<CoreHealth>) : {};
    return { faults: Array.isArray(v.faults) ? v.faults : [] };
  } catch {
    return { faults: [] };
  }
}

async function change(db: Db, f: (h: CoreHealth) => CoreHealth): Promise<void> {
  await db.write(async () => {
    const next = f(await loadCoreHealth(db));
    await writeSetting(db, SETTINGS.coreHealth.name, JSON.stringify(next));
  });
}

/** Records a fault of AutoCraft's own in a task. */
export async function recordFault(db: Db, o: { at: string; taskId: number; kind: string; item: ItemKey; error: string }): Promise<void> {
  const fault: CoreFault = { at: o.at, taskId: o.taskId, kind: o.kind, item: itemId(o.item), error: o.error.slice(0, 300) };
  await change(db, (h) => ({ ...h, faults: [...h.faults.filter((x) => x.taskId !== o.taskId), fault].slice(-FAULTS_KEPT) }));
}

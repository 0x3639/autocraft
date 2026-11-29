// The item core's health record (design 2.6): what the last sweep corrected (each a missed event, by wait kind) and the
// invariant faults it found, and AutoCraft's own faults in tasks (a HarnessFault, an unbuilt seam). Kept in one setting row
// that the sweep and the task step write and the health checks (src/health-checks.ts) read.
import type { Db } from "../db/index.ts";
import { freshConfig, SETTINGS, writeSetting } from "../data/control/index.ts";
import { itemId, type ItemKey } from "../item/contract.ts";
import type { SweepReport } from "../item/sweep.ts";

/** One fault of AutoCraft's own in a task: no try and no layer's failure. */
export type CoreFault = { at: string; taskId: number; kind: string; item: string; error: string };
export type CoreHealth = {
  sweep: { at: string; checked: number; corrected: Record<string, number>; violations: number; sample: { item: string; invariant: string; detail: string }[] } | null;
  faults: CoreFault[];
};

/** Faults kept, newest last. */
const FAULTS_KEPT = 20;
const SAMPLE = 5;

export async function loadCoreHealth(db: Db): Promise<CoreHealth> {
  const raw = (await freshConfig(db, [SETTINGS.coreHealth.name])).coreHealth;
  try {
    const v = raw ? (JSON.parse(raw) as Partial<CoreHealth>) : {};
    return { sweep: v.sweep ?? null, faults: Array.isArray(v.faults) ? v.faults : [] };
  } catch {
    return { sweep: null, faults: [] };
  }
}

async function change(db: Db, f: (h: CoreHealth) => CoreHealth): Promise<void> {
  await db.write(async () => {
    const next = f(await loadCoreHealth(db));
    await writeSetting(db, SETTINGS.coreHealth.name, JSON.stringify(next));
  });
}

/** Records one sweep: its corrections counted by wait kind (`none` for an item that had no wait), and its invariant faults. */
export async function recordSweep(db: Db, r: SweepReport, at: string): Promise<void> {
  const corrected: Record<string, number> = {};
  for (const c of r.corrected) corrected[c.waitKind ?? "none"] = (corrected[c.waitKind ?? "none"] ?? 0) + 1;
  const sample = r.violations.slice(0, SAMPLE).map((v) => ({ item: itemId(v.item), invariant: v.invariant, detail: v.detail.slice(0, 200) }));
  await change(db, (h) => ({ ...h, sweep: { at, checked: r.checked, corrected, violations: r.violations.length, sample } }));
}

/** Records a fault of AutoCraft's own in a task. */
export async function recordFault(db: Db, o: { at: string; taskId: number; kind: string; item: ItemKey; error: string }): Promise<void> {
  const fault: CoreFault = { at: o.at, taskId: o.taskId, kind: o.kind, item: itemId(o.item), error: o.error.slice(0, 300) };
  await change(db, (h) => ({ ...h, faults: [...h.faults.filter((x) => x.taskId !== o.taskId), fault].slice(-FAULTS_KEPT) }));
}

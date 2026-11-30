// The item core's layer health, kept in one setting row (core_health) so every job reads the same: AutoCraft's own faults in
// tasks (a HarnessFault), which are the health of infra layer `harness`, and what each probed layer's health check
// (src/effects/infra.ts) found last. The task step records faults, the item step releases them and stores check results, and
// the facts and the health checks (src/health-checks.ts) read them. The sweep's record is the lane_state mark
// (src/data/jobs/lanes.ts).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db/index.ts";
import { freshConfig, SETTINGS, writeSetting } from "../data/control/index.ts";
import { itemId, type ItemKey } from "../item/contract.ts";
import type { InfraLayer } from "../task/contract.ts";

/** One fault of AutoCraft's own in a task: no try and no layer's failure. */
export type CoreFault = { at: string; taskId: number; kind: string; item: string; error: string };
/** What a layer's health check found when it last ran. */
export type LayerSeen = { healthy: boolean; at: string };
/**
 * `releasedAt`: when faults were last released; only faults after it hold the `harness` layer. `releasedFor`: the code
 * versions (codeVersion) that released them, newest last, so a version released once never releases again, also when two
 * versions run side by side during a rollout or a rollback returns to an older one.
 */
export type CoreHealth = { faults: CoreFault[]; releasedAt?: string; releasedFor: string[]; layers: Partial<Record<InfraLayer, LayerSeen>> };

/** Released versions kept. */
const VERSIONS_KEPT = 50;

/** Faults kept, newest last. */
const FAULTS_KEPT = 20;

export async function loadCoreHealth(db: Db): Promise<CoreHealth> {
  const raw = (await freshConfig(db, [SETTINGS.coreHealth.name])).coreHealth;
  try {
    const v = raw ? (JSON.parse(raw) as Omit<Partial<CoreHealth>, "releasedFor"> & { releasedFor?: unknown }) : {};
    return {
      faults: Array.isArray(v.faults) ? v.faults : [],
      ...(typeof v.releasedAt === "string" && { releasedAt: v.releasedAt }),
      releasedFor: Array.isArray(v.releasedFor) ? v.releasedFor.filter((x): x is string => typeof x === "string") : typeof v.releasedFor === "string" ? [v.releasedFor] : [],
      layers: v.layers && typeof v.layers === "object" ? v.layers : {},
    };
  } catch {
    return { faults: [], releasedFor: [], layers: {} };
  }
}

/** Reads, changes and writes the row in one write transaction; `next` null writes nothing. */
async function change<T>(db: Db, f: (h: CoreHealth) => { next: CoreHealth | null; out: T }): Promise<T> {
  return await db.write(async () => {
    const { next, out } = f(await loadCoreHealth(db));
    if (next) await writeSetting(db, SETTINGS.coreHealth.name, JSON.stringify(next));
    return out;
  });
}

/** Records a fault of AutoCraft's own in a task. */
export async function recordFault(db: Db, o: { at: string; taskId: number; kind: string; item: ItemKey; error: string }): Promise<void> {
  const fault: CoreFault = { at: o.at, taskId: o.taskId, kind: o.kind, item: itemId(o.item), error: o.error.slice(0, 300) };
  await change(db, (h) => ({ next: { ...h, faults: [...h.faults.filter((x) => x.taskId !== o.taskId), fault].slice(-FAULTS_KEPT) }, out: undefined }));
}

/** Whether layer `harness` is healthy: no fault recorded after the last release. */
export function harnessHealthyOf(h: CoreHealth): boolean {
  return !h.faults.some((x) => h.releasedAt === undefined || x.at > h.releasedAt);
}

export async function harnessHealthy(db: Db): Promise<boolean> {
  return harnessHealthyOf(await loadCoreHealth(db));
}

/**
 * New code may fix what faulted: the first item step that runs code `version` releases the faults recorded so far (they stay
 * listed on health). True when it released them; false when this version had released them before (another process of
 * the same deploy, a restart of the same code, the old version still running beside the new one, or a rollback).
 */
export async function releaseFaults(db: Db, version: string, at: string): Promise<boolean> {
  return await change(db, (h) => (h.releasedFor.includes(version) ? { next: null, out: false } : { next: { ...h, releasedAt: at, releasedFor: [...h.releasedFor, version].slice(-VERSIONS_KEPT) }, out: true }));
}

/** Whether code `version` released AutoCraft's own faults before. */
export async function released(db: Db, version: string): Promise<boolean> {
  return (await loadCoreHealth(db)).releasedFor.includes(version);
}

/** A layer's stored health: what its check found last; a layer never checked is healthy. */
export async function storedLayerHealthy(db: Db, layer: InfraLayer): Promise<boolean> {
  return (await loadCoreHealth(db)).layers[layer]?.healthy ?? true;
}

/**
 * Stores what the layers' health checks found at `at` and returns the layers whose health differs from the stored one (a
 * layer never checked counts as healthy), compared and written in one transaction so two jobs never both report a flip.
 */
export async function storeLayerHealth(db: Db, found: ReadonlyMap<InfraLayer, boolean>, at: string): Promise<{ layer: InfraLayer; healthy: boolean }[]> {
  if (!found.size) return [];
  return await change(db, (h) => {
    const layers = { ...h.layers };
    const flips: { layer: InfraLayer; healthy: boolean }[] = [];
    for (const [layer, healthy] of found) {
      if ((layers[layer]?.healthy ?? true) !== healthy) flips.push({ layer, healthy });
      layers[layer] = { healthy, at };
    }
    return { next: { ...h, layers }, out: flips };
  });
}

let version: string | undefined;

/**
 * The version of the code this process runs: a hash of every file under src/, so a deploy that changes the code changes it
 * and a restart of the same code does not. Read once per process.
 */
export function codeVersion(): string {
  if (version !== undefined) return version;
  const root = join(import.meta.dirname, "..");
  const h = createHash("sha256");
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort();
  for (const f of files) h.update(f.slice(root.length)).update("\0").update(readFileSync(f)).update("\0");
  version = h.digest("hex").slice(0, 16);
  return version;
}

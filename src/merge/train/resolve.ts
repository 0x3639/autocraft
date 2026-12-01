// Conflicts inside a car: a PR that does not merge onto its car's base asks the core for a conflict resolution at that base, and the
// resolved PR joins the last layer of a later car, built on the tip of the clean layers.
import type { Db } from "../../db/index.ts";
import type { MergeEvent } from "./events.ts";
import { notBuilt, type BuiltCar, type ResolutionLookup } from "./types.ts";

/** AutoCraft's stored resolutions of the repo (resolutions, keyed by number, head and base). */
export function resolutionLookup(db: Db, repo: string): ResolutionLookup {
  return () => notBuilt("the resolution lookup");
}

/** One `needs-resolution` event per PR the build left out. */
export function resolutionEvents(repo: string, built: BuiltCar): Extract<MergeEvent, { kind: "needs-resolution" }>[] {
  return built.unresolved.map((u) => ({ kind: "needs-resolution", item: { repo, number: u.number }, head: u.head, base: u.base }));
}

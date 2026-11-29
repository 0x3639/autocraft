// Circuit-breaker keys of the push stages, and the split of stage rows from before every push stage tripped per repo. Pure.

/** The stages that push or merge, as the circuit breaker names them. */
export const TRIP_STAGES = ["fixup", "cifix", "implement", "merge"] as const;
export type TripStage = (typeof TRIP_STAGES)[number];

/** The stage and repo of a per-repo push-breaker key (`implement:deckcraft`), or null for any other key (`implement`, `outside-surge`). */
export function parseTripKey(key: string): { stage: TripStage; repo: string } | null {
  const i = key.indexOf(":");
  if (i < 1 || i === key.length - 1) return null;
  const stage = key.slice(0, i);
  return (TRIP_STAGES as readonly string[]).includes(stage) ? { stage: stage as TripStage, repo: key.slice(i + 1) } : null;
}

/** The stage of a push-breaker key of either tier, with its repo (null: the instance-wide breaker), or null for any other key (`outside-surge`). */
export function tripOf(key: string): { stage: TripStage; repo: string | null } | null {
  if ((TRIP_STAGES as readonly string[]).includes(key)) return { stage: key as TripStage, repo: null };
  return parseTripKey(key);
}

/** The repos a trip's evidence entries name ("repo#7@6df9331b", "repo@sha"). */
function evidenceRepos(evidence: string[]): string[] {
  const repos = new Set<string>();
  for (const e of evidence) { const m = /^([^#@\s]+)[#@]/.exec(e); if (m) repos.add(m[1]!); }
  return [...repos];
}

/** The evidence entries that name `repo`. */
export const evidenceOf = (evidence: string[], repo: string): string[] => evidence.filter((e) => evidenceRepos([e])[0] === repo);


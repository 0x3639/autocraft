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

export type StageTripRow = { stage: string; active: number; reason: string; evidence: string; tripped_at: string; cleared_at: string | null; cleared_by: string | null };

/** The push stages when every push stage came to trip per repo: the stage rows splitStageTrips splits are theirs. */
export const SPLIT_STAGES = ["fixup", "cifix", "fixissue", "merge"] as const;

/**
 * The per-repo rows that a stage row (key `fixup`, `cifix`, `fixissue` or `merge`, from before every push stage tripped per repo)
 * splits into. An active row becomes an active row for each repo its evidence names, with that repo's entries; with none named,
 * for each of `reposOf(stage)`, so nothing that was paused starts. The last resume of a stage row (`cleared_at`) carries to every
 * repo of `reposOf(stage)` that gets no active row, so pushes before it still do not count. Each reason names its repo.
 */
export function splitStageTrips(rows: StageTripRow[], reposOf: (stage: string) => string[]): StageTripRow[] {
  const out = new Map<string, StageTripRow>();
  const tripKey = (stage: string, repo: string): string => `${stage}:${repo}`;
  for (const r of rows) {
    if (!(SPLIT_STAGES as readonly string[]).includes(r.stage)) continue;
    const stage = r.stage;
    let evidence: string[] = [];
    try { const v = JSON.parse(r.evidence) as unknown; if (Array.isArray(v)) evidence = v.filter((e): e is string => typeof e === "string"); } catch { /* no evidence */ }
    const named = r.active ? evidenceRepos(evidence) : [];
    const active = new Set(r.active ? (named.length ? named : reposOf(stage)) : []);
    const row = (repo: string, on: number, ev: string[]): StageTripRow => ({ ...r, stage: tripKey(stage, repo), active: on, reason: `${r.reason} in ${repo}`, evidence: JSON.stringify(ev) });
    for (const repo of active) out.set(tripKey(stage, repo), row(repo, 1, named.length ? evidenceOf(evidence, repo) : evidence));
    if (!r.cleared_at) continue;
    for (const repo of reposOf(stage)) if (!active.has(repo)) out.set(tripKey(stage, repo), row(repo, 0, evidenceOf(evidence, repo)));
  }
  return [...out.values()];
}

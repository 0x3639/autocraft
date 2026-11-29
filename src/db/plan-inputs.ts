// The condition under which a repo_permissions UPDATE counts for the `plan-inputs` live topic (src/data/access/triggers.ts).

const changed = (cols: string[]): string => cols.map((c) => `old.${c} IS NOT new.${c}`).join(" OR ");

/**
 * An UPDATE of repo_permissions that moves facts: a new login, repo or permission, or the refresh of a row that was no longer
 * fresh. `permReadTtlMs` is how long a cached write permission counts as fresh (access PERM_READ_TTL), so a refresh of a fresh
 * row changes nothing. The threshold is a minute stricter than the lifetime, for clock skew between the database and the app.
 */
export function permissionMoved(permReadTtlMs: number): { sqlite: string; pg: string } {
  const freshS = Math.round(permReadTtlMs / 1000) - 60;
  const moved = (fresh: string): string => `${changed(["login", "repo", "permission"])} OR NOT (old.checked_at > ${fresh})`;
  return {
    sqlite: moved(`strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${freshS} seconds')`),
    pg: moved(`to_char(now() AT TIME ZONE 'UTC' - interval '${freshS} seconds', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`).replace(/ IS NOT /g, " IS DISTINCT FROM "),
  };
}

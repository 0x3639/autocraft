// The repos the support work runs in, one rule per kind of work. Automatic work runs where the repo's switch is on; the
// cleanup work (status comments, the self-evaluation) runs in every tracked repo. Work a person started or approved is
// the item core's and runs in every tracked repo whatever its switch says.
import type { Db } from "../db/index.ts";
import { onRepos } from "../data/control/index.ts";
import { trackedNames } from "../repos.ts";

/** `work`, `cards` and `builds`: the repo's switch is on; `cleanup`: every tracked repo. */
export type ScopeFor = "work" | "cards" | "cleanup" | "builds";

/** The repos in scope for `o.for` (`work` when omitted). */
export async function scopeRepos(db: Db, o: { for?: ScopeFor } = {}): Promise<Set<string>> {
  if (o.for === "cleanup") return new Set(await trackedNames(db));
  return await onRepos(db, "all");
}

/** Whether `repo` is in scope for `what`. */
export const inRepoScope = async (db: Db, repo: string, what: ScopeFor): Promise<boolean> =>
  what === "cleanup" ? (await trackedNames(db)).includes(repo) : (await onRepos(db, [repo])).has(repo);

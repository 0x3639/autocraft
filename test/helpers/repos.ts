// `repos` rows for tests. Every row names its owner (the column has no default); a row the tracked-repo seed of an app
// database already made (src/db/owners-explicit.ts) is updated rather than refused.
import type { Db } from "./raw-db.ts";

/** The owner of the repos tests insert without naming one: the seed's owner. */
export const TEST_OWNER = "storytold";

type RepoInsert = {
  name: string; owner?: string; visibility?: string | null; default_branch?: string | null; open_prs?: number | null; open_issues?: number | null;
  synced_at?: string | null; high_water?: string | null; reconciled_at?: string | null;
};

/** Inserts or updates `rows`, under TEST_OWNER unless a row names its owner. */
export async function putRepos(db: Db, rows: RepoInsert | readonly RepoInsert[]): Promise<void> {
  for (const r of Array.isArray(rows) ? rows : [rows as RepoInsert]) {
    const row = { owner: TEST_OWNER, ...r };
    const { name: _name, ...set } = row;
    await db.run(db.k.insertInto("repos").values(row).onConflict((oc) => oc.column("name").doUpdateSet(set)));
  }
}

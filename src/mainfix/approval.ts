// Per-repo approval for the pipeline to act on a red default branch: rerun the failed jobs, push a fix PR, and open an issue for an
// infrastructure failure. Its own approval beside the repo switch, and it acts only while the repo is on. Given by an operator, or a
// maintainer with write access to the repo, from the dashboard (src/dash/api/admin.ts).
import { loadMainFixApprovals, onRepos } from "../data/control/index.ts";
import type { Db } from "../db/index.ts";

export { setMainFixApproval } from "../data/control/index.ts";

/** Those of `repos` where Fix red main may act now: the repo is on and has the approval. */
export async function mainFixRepos(db: Db, repos: readonly string[]): Promise<Set<string>> {
  const [on, approved] = await db.together(() => Promise.all([onRepos(db, repos), loadMainFixApprovals(db, repos)]));
  return new Set(repos.filter((r) => on.has(r) && approved.has(r)));
}

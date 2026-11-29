// The PR status comment rows (src/prstatus).
// reads: mirror.items
import type { Db } from "../db/index.ts";
import * as kx from "../db/kx.ts";
import { queryDb } from "../db/query-db.ts";
import type { StatusRow } from "./workflow/types.ts";

const T = "main.pr_status_comments";

/** Every row of the repo, final ones included (a final row is never written again). */
export async function loadStatusRows(db: Db, repo: string): Promise<StatusRow[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("main.pr_status_comments as c").select(kx.cols(T, "c")).where("c.repo", "=", repo).orderBy("c.number")) as StatusRow[];
}

/** Upserts whole rows, one per item. */
export async function saveStatusRows(db: Db, rows: StatusRow[]): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.batches(rows)) {
      await q.run(q.k.insertInto(T).values(part).onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["comment_id", "author", "line", "steps", "final", "failures", "retry_at", "updated_at", "pinged", "ping_failures"]))));
    }
  });
}

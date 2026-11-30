// Once, at the release where a PR's landing is its own record: the conflict resolutions and the branch refusals that finished
// update, conflict and ci-fix tasks kept in their results (`resolution`, `forkWorkflows`, `pushDenied`) are copied into
// `resolutions` and `landing_refusals`, so a PR already on its way through a merge batch keeps its resolution and its landing.
// Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg (src/db/pg-triggers.ts); the LANDING_RECORDS_DONE
// marker makes a second run change nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const LANDING_RECORDS_VERSION = 1;
export const LANDING_RECORDS_DONE = "landing_records_done";

type Row = { id: number | string; repo: string; number: number | string; head_at_start: string; result: string; ended_at: string | null; created_at: string };
type Old = { summary?: string; forkWorkflows?: string[]; pushDenied?: string; resolution?: { commit: string | null; base: string; remote?: string; branch?: string } };

const SELECT = `SELECT id, repo, number, head_at_start, result, ended_at, created_at FROM tasks
  WHERE kind IN ('update', 'conflict', 'ci-fix') AND state = 'done' AND head_at_start IS NOT NULL AND result IS NOT NULL
    AND (result LIKE '%"resolution"%' OR result LIKE '%"forkWorkflows"%' OR result LIKE '%"pushDenied"%') ORDER BY id`;

type Records = { refusals: unknown[][]; resolutions: unknown[][] };

/** The rows to write, oldest task first: a later refusal at the same head replaces an earlier one. */
function recordsOf(rows: readonly Row[]): Records {
  const out: Records = { refusals: [], resolutions: [] };
  for (const r of rows) {
    let res: Old;
    try { res = JSON.parse(r.result) as Old; } catch { continue; }
    const at = r.ended_at ?? r.created_at, id = Number(r.id), n = Number(r.number);
    if (res.resolution?.base) out.resolutions.push([r.repo, n, r.head_at_start, res.resolution.base, res.resolution.commit ?? null, res.resolution.remote ?? null, res.resolution.branch ?? null, id, at]);
    if (res.forkWorkflows?.length) out.refusals.push([r.repo, n, r.head_at_start, "fork-workflows", res.summary ?? res.forkWorkflows.join(", "), id, at]);
    else if (res.pushDenied) out.refusals.push([r.repo, n, r.head_at_start, "push-denied", res.pushDenied, id, at]);
  }
  return out;
}

export function landingRecordsSqlite(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM main.settings WHERE key = ?").get(LANDING_RECORDS_DONE)) return;
  const { refusals, resolutions } = recordsOf(db.prepare(SELECT.replace("FROM tasks", "FROM main.tasks")).all() as Row[]);
  const refusal = db.prepare(`INSERT INTO main.landing_refusals (repo, number, head, why, detail, task_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (repo, number, head) DO UPDATE SET why = excluded.why, detail = excluded.detail, task_id = excluded.task_id, at = excluded.at`);
  const resolution = db.prepare("INSERT INTO main.resolutions (repo, number, head, base, commit_sha, remote, branch, task_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const r of refusals) refusal.run(...(r as never[]));
  for (const r of resolutions) resolution.run(...(r as never[]));
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(LANDING_RECORDS_DONE);
}

export async function landingRecordsPg(client: PgClient): Promise<void> {
  if ((await client.query("SELECT 1 FROM settings WHERE key = $1", [LANDING_RECORDS_DONE])).rows.length) return;
  const { refusals, resolutions } = recordsOf((await client.query(SELECT)).rows as Row[]);
  for (const r of refusals) {
    await client.query(`INSERT INTO landing_refusals (repo, number, head, why, detail, task_id, at) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (repo, number, head) DO UPDATE SET why = excluded.why, detail = excluded.detail, task_id = excluded.task_id, at = excluded.at`, r);
  }
  for (const r of resolutions) await client.query("INSERT INTO resolutions (repo, number, head, base, commit_sha, remote, branch, task_id, at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)", r);
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [LANDING_RECORDS_DONE]);
}

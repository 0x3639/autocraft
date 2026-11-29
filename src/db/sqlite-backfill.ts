// SQLite-only migration code that runs on the synchronous DatabaseSync inside connect()'s migrations (src/db.ts). Raw SQL
// lives here so the rest of src/ uses the query builder.
import type { DatabaseSync } from "node:sqlite";
import { BATCH, FIELD_COLUMNS, SCHEME_ID, classifyHash, embedHash, type Fields } from "../itemhash.ts";
import { textRefs } from "../core/open-prs.ts";

const FIELDS = FIELD_COLUMNS.join(", ");

/** `select`, `update` and `values` are the SQL text of the synchronous fill of one hash column set. */
type SyncFill = { select: string; update: string; values: (r: Fields) => string[] };

const EMBED: SyncFill = {
  select: `SELECT ${FIELDS} FROM main.items WHERE embed_hash IS NULL LIMIT ${BATCH}`,
  update: "UPDATE main.items SET embed_hash = ? WHERE repo = ? AND number = ?", values: (r) => [embedHash(r.title, r.body)],
};

const CLASS: SyncFill = {
  select: `SELECT ${FIELDS} FROM main.items WHERE state = 'OPEN' AND class_scheme IS NOT '${SCHEME_ID}' LIMIT ${BATCH}`,
  update: `UPDATE main.items SET class_hash = ?, class_scheme = '${SCHEME_ID}' WHERE repo = ? AND number = ?`, values: (r) => [classifyHash(r)],
};

/** fillEmbedHashes() then fillClassHashes(), for connect()'s migrations, which stay synchronous. */
export function fillHashesSync(db: DatabaseSync): void {
  for (const { select, update, values } of [EMBED, CLASS]) {
    const sel = db.prepare(select), upd = db.prepare(update);
    for (;;) {
      const rows = sel.all() as unknown as Fields[];
      if (!rows.length) break;
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const r of rows) upd.run(...values(r), r.repo, r.number);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
  }
}

/** Writes text_refs of the open PRs without one, in batches so other processes can write between them. */
export function fillTextRefs(db: DatabaseSync): void {
  const sel = db.prepare("SELECT repo, number, title, body FROM main.items WHERE kind = 'pr' AND state = 'OPEN' AND text_refs IS NULL LIMIT 2000");
  const upd = db.prepare("UPDATE main.items SET text_refs = ? WHERE repo = ? AND number = ? AND text_refs IS NULL");
  for (;;) {
    const rows = sel.all() as { repo: string; number: number; title: string | null; body: string | null }[];
    if (!rows.length) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of rows) upd.run(textRefs(r.title, r.body), r.repo, r.number);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
}

/** Tables of the planner's change log, which older releases made when they opened a database. */
export const PLAN_CHANGE_TABLES = ["item_changes", "plan_full", "plan_full_causes", "plan_bulk", "plan_shadow_diffs", "plan_pass_stats", "review_blockers"] as const;

/** Drops the planner's change log (its `plan_` triggers and PLAN_CHANGE_TABLES) where an older release left it. Idempotent. */
export function dropPlanChangesSync(db: DatabaseSync): void {
  const triggers = db.prepare("SELECT name FROM main.sqlite_master WHERE type = 'trigger' AND name LIKE 'plan\\_%' ESCAPE '\\'").all() as { name: string }[];
  for (const { name } of triggers) db.exec(`DROP TRIGGER IF EXISTS main.${name}`);
  for (const t of PLAN_CHANGE_TABLES) db.exec(`DROP TABLE IF EXISTS main.${t}`);
  if (db.prepare("SELECT 1 FROM main.sqlite_master WHERE name = 'sqlite_sequence'").get()) db.exec("DELETE FROM main.sqlite_sequence WHERE name = 'item_changes'");
}

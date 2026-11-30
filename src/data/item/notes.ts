// Notes between people on an item (item_notes): one row per recipient, in their inbox until they open the item. The note's text
// is also the item's history line (item_events kind note); messages a model reads later wait for their reply there too.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { ItemKey } from "../../item/contract.ts";

export type NoteRow = { id: number; item: ItemKey; from: string; to: string; text: string; at: string; readAt: string | null };

/** Stores one row per recipient. */
export async function addNotes(db: Db, n: { item: ItemKey; from: string; to: readonly string[]; text: string; at: string }): Promise<void> {
  if (!n.to.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const to of n.to) {
      await q.run(q.k.insertInto("main.item_notes").values({ repo: n.item.repo, number: n.item.number, from_login: n.from, to_login: to, text: n.text, at: n.at }));
    }
  });
}

/** The notes to `login` they have not read, on `repos` (every repo when absent), oldest first. */
export async function unreadNotes(db: Db, login: string, repos?: readonly string[]): Promise<NoteRow[]> {
  if (repos && !repos.length) return [];
  const q = queryDb(db);
  let sel = q.k.selectFrom("item_notes").select(["id", "repo", "number", "from_login", "to_login", "text", "at", "read_at"])
    .where("read_at", "is", null).where((eb) => kx.ciEq(db, "to_login", eb.val(login)));
  if (repos) sel = sel.where(kx.inList(db, "repo", [...repos]));
  return (await q.all(sel.orderBy("id"))).map((r) => ({
    id: Number(r.id), item: { repo: r.repo, number: Number(r.number) }, from: r.from_login, to: r.to_login, text: r.text, at: r.at, readAt: r.read_at,
  }));
}

/** Marks `login`'s notes on the item read; returns how many were unread. */
export async function markNotesRead(db: Db, item: ItemKey, login: string, at: string): Promise<number> {
  const q = queryDb(db);
  const r = await db.write(() => q.run(q.k.updateTable("main.item_notes").set({ read_at: at })
    .where("repo", "=", item.repo).where("number", "=", item.number).where("read_at", "is", null).where((eb) => kx.ciEq(db, "to_login", eb.val(login)))));
  return r.changes;
}

/** Everyone who wrote a note on the item or was named in one. */
export async function noteParticipants(db: Db, item: ItemKey): Promise<string[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_notes").select(["from_login", "to_login"]).where("repo", "=", item.repo).where("number", "=", item.number));
  return rows.flatMap((r) => [r.from_login, r.to_login]);
}

/**
 * Messages on the items written between `since` and `before` that have no reply (item_events kind message without a `reply:<key>`
 * event): their reading was lost, as when the process that read them stopped.
 */
export async function unrepliedMessages(db: Db, o: { since: string; before: string }): Promise<{ item: ItemKey; key: string }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_events").select(["repo", "number", "event_key"])
    .where("kind", "=", "message").where("at", ">=", o.since).where("at", "<", o.before).where("event_key", "is not", null));
  if (!rows.length) return [];
  const replies = new Set((await q.all(q.k.selectFrom("item_events").select(["repo", "number", "event_key"])
    .where("kind", "=", "reply").where(kx.inList(db, "event_key", rows.map((r) => `reply:${r.event_key}`)))))
    .map((r) => `${r.repo}#${r.number}:${r.event_key}`));
  return rows.filter((r) => !replies.has(`${r.repo}#${r.number}:reply:${r.event_key}`))
    .map((r) => ({ item: { repo: r.repo, number: Number(r.number) }, key: r.event_key! }));
}

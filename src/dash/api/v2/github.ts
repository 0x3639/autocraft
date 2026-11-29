// The GitHub tab of the item page: the item's body, its comments and the CI summary of the head, from the mirror. GET /api/v2/items/:repo/:n/github
import { loadComments, loadItems, loadPrMirror } from "../../../data/mirror/index.ts";
import { HttpError } from "../../server/util.ts";
import type { Req } from "../../types.ts";
import { needVisible } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { reader, refOf, veiled } from "./common.ts";
import type { ItemGithubResponse } from "./shapes.ts";

export async function get(db: Db, req: Req): Promise<ItemGithubResponse> {
  const number = Number(req.params.n);
  if (!Number.isInteger(number)) throw new HttpError(400, "not an item number");
  const item = { repo: req.params.repo!, number };
  await needVisible(db, req, item.repo);
  const [r, text] = await Promise.all([reader(db, req), loadItems(db, [item], "text")]);
  const row = text.get(refOf(item));
  if (!row) throw new HttpError(404, `no item ${refOf(item)}`);
  if (veiled(r, item)) return { item, url: null, author: null, body: "", ci: null, comments: [] };
  const [comments, pr] = await Promise.all([loadComments(db, [item], { order: "created", body: true }), row.kind === "pr" ? loadPrMirror(db, [item]) : Promise.resolve(null)]);
  return {
    item, url: row.url ?? null, author: row.author ?? null, body: row.body ?? "", ci: pr?.get(refOf(item))?.checks?.overall ?? null,
    comments: (comments.get(refOf(item)) ?? []).map((c) => ({ id: c.id, kind: c.kind, author: c.author, at: c.created_at, body: c.body ?? "", reviewState: c.review_state })),
  };
}

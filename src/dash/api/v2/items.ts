// The Items list on the new core: rows from view(), counts per label. GET /api/v2/items
import { loadCards, loadCoreList, loadLabelCounts, VIEW_LABELS } from "../../../data/views/core-items.ts";
import type { ItemKind, ViewLabel } from "../../../item/contract.ts";
import { views } from "../../../item/view.ts";
import { HttpError } from "../../server/util.ts";
import type { Req } from "../../types.ts";
import { visibleRepos } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { factsOf, questionShape, reader, refOf, stateFields, veilFacts, veiled, veilState } from "./common.ts";
import type { ItemsResponse, ItemsRow } from "./shapes.ts";

const PAGE = 50;
const MAX_PAGE = 200;

function labelParam(s: string | null): ViewLabel | undefined {
  if (!s) return undefined;
  if (!(VIEW_LABELS as readonly string[]).includes(s)) throw new HttpError(400, `unknown label ${s}`);
  return s as ViewLabel;
}

export async function list(db: Db, req: Req): Promise<ItemsResponse> {
  const q = req.query;
  const kind = q.get("kind");
  if (kind && kind !== "pr" && kind !== "issue") throw new HttpError(400, "kind is pr or issue");
  const limitText = q.get("limit");
  const limit = limitText ? Math.min(MAX_PAGE, Math.max(1, Number(limitText) || PAGE)) : PAGE;
  const all = await visibleRepos(db, req);
  const repo = q.get("repo");
  const repos = repo ? all.filter((r) => r === repo) : all;
  const r = await reader(db, req);
  const page = await loadCoreList(db, {
    repos, label: labelParam(q.get("label")), kind: (kind as ItemKind | null) ?? undefined, mine: q.get("mine") === "1" ? req.user.login : undefined, cursor: q.get("cursor") ?? undefined, limit,
  });
  const [vs, cards, counts] = await Promise.all([views(db, page.items), loadCards(db, page.items), loadLabelCounts(db, all)]);
  const rows: ItemsRow[] = [];
  for (const item of page.items) {
    const v = vs.get(refOf(item));
    if (!v) continue;
    const quiet = veiled(r, item);
    const state = stateFields(v);
    rows.push({
      item, kind: v.kind, ...(quiet ? veilFacts(factsOf(cards.get(refOf(item)))) : factsOf(cards.get(refOf(item)))), ...(quiet ? veilState(state) : state),
      question: v.question && !quiet ? questionShape(v.question) : null,
    });
  }
  return { rows, counts, next: page.next };
}

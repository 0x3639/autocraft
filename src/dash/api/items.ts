// Items API: the top-bar search and the hover card.
import type { ItemPeek, ItemPhase, ItemStatus, SearchHit } from "../../../web/src/api/types.ts";
import { loadItemPeek, loadQuickSearch } from "../../data/views/items.ts";
import { view } from "../../item/view.ts";
import type { ViewLabel } from "../../item/contract.ts";
import { HttpError } from "../server/util.ts";
import type { Req } from "../types.ts";
import { itemState } from "./shown.ts";
import { readerOf, veiledFor } from "./reader.ts";
import { blankIfHidden, needVisible, hiddenRepos } from "./visible.ts";
import type { Db } from "../../db/index.ts";

/** Top-bar search: `repo#n`, `#n` and bare numbers jump by number; a word may be an author's login; text goes through the full-text index. */
export async function quickSearch(db: Db, req: Req): Promise<SearchHit[]> {
  const rows = await loadQuickSearch(db, { hidden: await hiddenRepos(db, req) }, req.query.get("q") ?? "", { limit: 20 });
  return rows.map((r) => ({ repo: r.repo, number: r.number, kind: r.kind === "pr" ? "pr" : "issue", title: r.title ?? "", author: r.author ?? "", state: itemState(r.state) }));
}

/** The issue numbers in an item's stored closing list; a malformed list counts as none. */
function closesOf(json: string | null): number[] {
  if (!json) return [];
  try { return (JSON.parse(json) as unknown[]).filter((x): x is number => typeof x === "number"); } catch { return []; }
}

const PHASE: Record<ViewLabel, ItemPhase> = {
  "Not started": "Triage", Working: "Review", "Waiting for author": "Review", Waiting: "Review", "Needs answer": "Waiting for a person",
  "On hold": "Held", Backlog: "Held", Merged: "Merged", Closed: "Closed",
};

/** `GET /api/items/:repo/:n/peek`: the item in brief for the hover card on its number; a viewer of a quiet pull request gets the phase only. */
export async function peek(db: Db, req: Req): Promise<ItemPeek> {
  const repo = req.params.repo!;
  const n = Number(req.params.n);
  if (!Number.isInteger(n)) throw new HttpError(400, "not an item number");
  await needVisible(db, req, repo);
  const r = await loadItemPeek(db, { repo, number: n });
  if (!r) throw new HttpError(404, `no item ${repo}#${n} in the mirror`);
  const reader = await readerOf(db, req);
  const v = await view(db, { repo, number: n });
  let labels: string[] = [];
  try { labels = (JSON.parse(r.labels ?? "[]") as unknown[]).filter((x): x is string => typeof x === "string"); } catch { /* none */ }
  const status: ItemStatus = {
    phase: v ? PHASE[v.label] : r.state === "MERGED" ? "Merged" : r.state === "CLOSED" ? "Closed" : "Triage",
    waiting: v && !veiledFor(reader, repo, n) && v.label !== "Merged" && v.label !== "Closed" ? (blankIfHidden(v.line, reader.hidden) ? v.line : v.label) : null,
    next: null, since: r.updated_at ?? "",
  };
  return {
    repo: r.repo, number: r.number, kind: r.kind === "pr" ? "pr" : "issue", state: itemState(r.state), title: r.title ?? "", author: r.author ?? null,
    createdAt: r.created_at, updatedAt: r.updated_at, labels, status,
    closes: r.kind === "pr" ? closesOf(r.closing_issues) : [],
  };
}

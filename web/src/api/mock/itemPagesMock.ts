// Mock API of the item page read and the hover card.
import type { Api } from "../client";
import { setClock } from "../../lib/format";
import { realData } from "./realStore";
import { peekRows } from "./itemPagesData";

const wait = <T,>(v: T, ms = 60) => new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), ms));
export type ItemPagesApi = Pick<Api, "itemPeek">;

export function createItemPagesMock(): ItemPagesApi {
  const real = realData();
  if (real) setClock(() => Date.parse(real.exportedAt));
  return {
    async itemPeek(repo, number) {
      const row = [...(real?.rows ?? []), ...peekRows()].find((r) => r.repo === repo && r.number === number);
      if (row) return wait({ repo, number, kind: row.kind, state: row.state, title: row.title, author: row.author, createdAt: null, updatedAt: row.updatedAt, labels: [], status: row.status, closes: row.closes });
      return wait({ repo, number, kind: "issue", state: "open", title: `${repo}#${number}`, author: null, createdAt: null, updatedAt: null, labels: [], status: { phase: "Triage", waiting: null, next: null, since: "" }, closes: [] });
    },
  };
}

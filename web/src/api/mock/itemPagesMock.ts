// Mock API of the item page read and the hover card.
import type { Api } from "../client";
import type { User } from "../types";
import { setClock } from "../../lib/format";
import { realData } from "./realStore";
import { barFromStatus, itemPageFor, mockHeader, peekRows } from "./itemPagesData";

const wait = <T,>(v: T, ms = 60) => new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), ms));
export type ItemPagesApi = Pick<Api, "itemPage" | "itemPeek">;

export function createItemPagesMock(me: User, base: Pick<Api, "item">): ItemPagesApi {
  const real = realData();
  if (real) setClock(() => Date.parse(real.exportedAt));
  return {
    itemPage: async (repo, number) => {
      const p = real?.pages.find((x) => x.repo === repo && x.number === number) ?? itemPageFor(repo, number);
      if (p) return wait(me.role === "viewer" ? { ...p, reviews: { latest: p.reviews.latest && { ...p.reviews.latest, fixes: [], risks: [], claims: [] }, earlier: [] }, timeline: p.timeline.map((h) => ({ ...h, calls: [], body: null, lines: [] })), implementation: p.implementation && { ...p.implementation, queuedBy: null, plan: null, questions: [], shots: [], calls: p.implementation.calls.map((c) => ({ ...c, summary: null, error: null, runId: null, via: undefined })), checks: p.implementation.checks.map((c) => ({ ...c, findings: [], notes: [] })) }, bar: { ...p.bar, headline: { ...p.bar.headline, text: p.bar.headline.tone === "failed" ? p.bar.headline.text.split(":")[0]! : p.bar.headline.text } } } : p);
      const it = await base.item(repo, number);
      const status = { phase: it.state === "merged" ? "Merged" : it.state === "closed" ? "Closed" : "Triage", waiting: null, next: null, since: it.updatedAt } as const;
      return wait({
        repo, number, kind: it.kind, state: it.state, draft: false, title: it.title, author: it.author, costUsd: 0, stamp: "mock", header: mockHeader(it.kind, it.labels),
        status, bar: barFromStatus(status),
        reviews: { latest: null, earlier: [] }, timeline: [], screenshots: [],
        github: { description: it.body, url: `https://github.com/storytold/${repo}/${it.kind === "pr" ? "pull" : "issues"}/${number}`, events: [{ id: "g1", type: "opened", at: it.createdAt, actor: it.author, body: it.body, autocraft: null }], checks: [], commits: [], files: [], syncedAt: new Date(Date.now() - 120_000).toISOString() },
      });
    },
    async itemPeek(repo, number) {
      const row = [...(real?.rows ?? []), ...peekRows()].find((r) => r.repo === repo && r.number === number);
      if (row) return wait({ repo, number, kind: row.kind, state: row.state, title: row.title, author: row.author, createdAt: null, updatedAt: row.updatedAt, labels: [], status: row.status, closes: row.closes });
      const it = await base.item(repo, number);
      return wait({ repo, number, kind: it.kind, state: it.state, title: it.title, author: it.author, createdAt: it.createdAt, updatedAt: it.updatedAt, labels: it.labels,
        status: { phase: it.state === "merged" ? "Merged" : it.state === "closed" ? "Closed" : "Triage", waiting: null, next: null, since: it.updatedAt }, closes: [] });
    },
  };
}

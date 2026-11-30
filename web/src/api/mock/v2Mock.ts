// Mock of the new core's dashboard API: a few items in different states, and a request call that answers with a confirmation line.
import type { Api } from "../client";
import { parseItemQuery, PRESETS } from "../../../../src/core/item-query.ts";
import type { HomeResponse, ItemResponse, ItemsResponse, ItemsRow, QuestionShape, RequestResult, ViewLabel } from "../v2";

const wait = <T,>(v: T, ms = 60) => new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), ms));
const LABELS: ViewLabel[] = ["Not started", "Working", "Waiting for author", "Waiting", "Needs answer", "On hold", "Backlog", "Merged", "Closed"];

const question: QuestionShape = {
  id: 7, kind: "decision", text: "The review found one blocking problem in src/parse.ts: the new branch never reads the trailing byte.",
  yesRuns: [{ word: "fix", parts: null }, { word: "merge", fullReview: false }], yesLine: "Fix the parser, then merge it when CI is green.", options: [],
};
const base = { head: null, goal: null, fullReview: false, weight: 5, people: { startedBy: null, approvedBy: null, heldBy: null, answeredBy: null }, queue: null, task: null, delayed: false };
const facts = (title: string, author: string) => ({ title, author, url: null, githubState: "open", draft: false, createdAt: "2026-11-28T10:00:00Z", updatedAt: "2026-11-29T01:00:00Z" });
const rows: ItemsRow[] = [
  { item: { repo: "photocraft", number: 12031 }, kind: "pr", ...facts("Fix trailing byte in the PNG chunk reader", "mira"), ...base, state: "asking" as never, label: "Needs answer", line: "Needs an answer: fix the parser, then merge it when CI is green.", question, people: { ...base.people, startedBy: "mira" } },
  { item: { repo: "photocraft", number: 12040 }, kind: "pr", ...facts("Add a crop tool shortcut", "lee"), ...base, state: "working" as never, label: "Working", line: "mira's Task Runner is reviewing 3f2a1c0", question: null, task: { id: 3, kind: "review", scope: "full", runner: "mira", since: "2026-11-29T02:00:00Z" } },
  { item: { repo: "designcraft", number: 1484 }, kind: "issue", ...facts("Palette export loses alpha", "sam"), ...base, state: "idle" as never, label: "Not started", line: "Not started. Say review, implement or merge to start it.", question: null },
  { item: { repo: "photocraft", number: 12025 }, kind: "pr", ...facts("Rework layer blending", "jo"), ...base, state: "parked" as never, label: "Waiting", delayed: true, line: "Waiting for mira's Task Runner (offline since 11-23 14:02)", question: null },
];
const counts = Object.fromEntries(LABELS.map((l) => [l, rows.filter((r) => r.label === l).length])) as Record<ViewLabel, number>;

const detail = (r: ItemsRow): ItemResponse => ({
  ...r, head: r.kind === "pr" ? "3f2a1c0" : null, parts: [{ n: 1, title: "Read the trailing byte", state: "planned" }, { n: 2, title: "Add a regression test", state: "planned" }] as never, link: null, questions: [], canAct: true,
  // One item of each composer state: a runner of the sender's own, other users' Interactive slots all in use, and none.
  talk: r.item.number === 12025 ? { state: "none", changes: false } : r.item.number === 12040 ? { state: "busy", ahead: 3, changes: false } : { state: "own", changes: true },
  tasks: r.kind === "pr" ? [{
    id: 3, kind: "review", scope: "full", pushes: false, state: "done", outcome: "replied", requestedBy: "mira", createdAt: "2026-11-29T01:00:00Z", endedAt: "2026-11-29T01:18:00Z",
    tries: 1, infraFailures: 0, notBefore: null, summary: "The reader drops the last byte of a chunk.", instruction: null,
    conflicts: [{ statement: "photocraft (2026-11-12): Keep the PNG reader streaming; no whole-file buffers.", reason: "The fix reads the whole chunk into memory before checking its length." }],
    runs: [],
  }] : [],
  history: [
    { at: "2026-11-29T01:00:00Z", kind: "started" as never, actor: "mira", line: "mira started it: review and merge" },
    { at: "2026-11-29T01:20:00Z", kind: "asked" as never, actor: null, line: "AutoCraft asked: fix the parser, then merge it?" },
  ],
});

export function createV2Mock(me: { login: string }): Pick<Api, "v2"> {
  return {
    v2: {
      enabled: () => wait({ on: true }, 10),
      items: (q) => {
        // The mock applies the label and the search's words; qualifiers are the server's (src/data/views/core-query.ts).
        const words = q.q ? parseItemQuery(q.q).text.toLowerCase() : "";
        const shown = rows.filter((r) => (!q.label || r.label === q.label) && (!words || `${r.item.repo}#${r.item.number} ${r.title}`.toLowerCase().includes(words)));
        const presets = Object.fromEntries(PRESETS.map((p) => [p.id, p.id === "needs" ? rows.filter((r) => r.question).length : rows.length]));
        return wait<ItemsResponse>({ rows: shown, counts, presets, unknown: [], repos: [...new Set(rows.map((r) => r.item.repo))], next: null });
      },
      item: (repo, number) => {
        const r = rows.find((x) => x.item.repo === repo && x.item.number === number);
        return r ? wait(detail(r)) : Promise.reject(new Error(`no item ${repo}#${number}`));
      },
      home: () => wait<HomeResponse>({ counts, inbox: rows.filter((r) => r.question).map((r) => ({ ...r, question: r.question! })),
        notes: [{ ...rows[1]!, note: { from: "lee", text: `@${me.login} can you check the shortcut clash with the crop tool?`, at: "2026-11-29T02:10:00Z" } }], delayed: rows.filter((r) => r.delayed), repos: [], running: [], runners: [{ login: me.login, runs: 1 }] }),
      queue: () => wait({ repos: [] }),
      agents: () => wait({ queued: [], running: [], recent: [], byRunner: [] }),
      github: (repo, number) => {
        const r = rows.find((x) => x.item.repo === repo && x.item.number === number);
        return wait({ item: { repo, number }, url: r?.url ?? null, author: r?.author ?? null, body: "Mock item text.", ci: null, comments: [] });
      },
      stats: () => wait({ now: new Date().toISOString(), days: 7, kinds: [{ kind: "review", done: 12, pushed: 0, replied: 11, nothing: 1, needsDecision: 0, failed: 0, cancelled: 0, infraFailures: 1 }], queued: 1, running: 1, cost: 4.2 }),
      request: (b) => {
        const text = b.text.trim();
        const result: RequestResult = /^(yes|approve|lgtm|go)\b/i.test(text)
          ? { kind: "refused", code: "not-applicable", line: "Mock: a clear yes would run the recommended commands." }
          : { kind: "ambiguous", reading: { kind: "ambiguous" } as never, line: `I did not run anything. I read "${text}" as unclear; say review, fix-up, implement, merge, hold or backlog.` };
        return wait({ result, item: null });
      },
    },
  };
}

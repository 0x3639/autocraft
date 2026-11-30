// Mock of the new core's dashboard API: a few items in different states, and a request call that answers with a confirmation line.
import type { Api } from "../client";
import { parseItemQuery, PRESETS } from "../../../../src/core/item-query.ts";
import type { HomeResponse, ItemEntry, ItemEventsResponse, ItemResponse, ItemsResponse, ItemsRow, QuestionShape, RequestResult, ViewLabel } from "../v2";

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

const at = (hhmm: string, day = 29) => `2026-11-${day}T${hhmm}:00Z`;
const run = (o: { id: number; runner: string; model: string; turns: number; minutes: number; cost: number; outcome: "replied" | "needs-decision" | "pushed"; from: string }) => ({
  id: o.id, try: 1, runner: o.runner, claimedAt: at(o.from), endedAt: new Date(Date.parse(at(o.from)) + o.minutes * 60_000).toISOString(), end: "outcome" as const,
  outcome: o.outcome, layer: null, turns: o.turns, cost: o.cost, model: o.model, durationMs: o.minutes * 60_000, error: null, agentRun: null,
});
const task = (id: number, kind: "review" | "fix" | "do", scope: string | null, by: string, outcome: "replied" | "needs-decision", summary: string) => ({
  id, kind, scope, state: "done" as const, outcome, requestedBy: by, requestedVia: "github" as const, endedAt: null, summary, reply: null,
});
/** The log of photocraft#12031 (the item the design walks through); other items get its first lines. */
const LOG: ItemEntry[] = [
  { id: "e1", at: at("21:02", 28), group: "github", actor: "lee", line: "Pull request opened", cost: null, kind: "event", event: "opened", via: null },
  { id: "e2", at: at("21:02", 28), group: "github", actor: "lee", line: "lee pushed 3f2a1c0", cost: null, kind: "event", event: "head-moved", via: null },
  { id: "e4", at: at("08:14"), group: "people", actor: "mira", line: "Started by mira: full review, then merge when it is clean. Approved for merge by mira.", cost: null, kind: "said", via: "github", text: "@autocraftbot review and merge", reply: "Started by mira: full review, then merge when it is clean. Approved for merge by mira.", answers: null },
  { id: "t6", at: at("08:15"), group: "autocraft", actor: "mira", line: "Review (full): replied", cost: 0.42, kind: "task", task: task(6, "review", "full", "mira", "replied", "One blocking problem: the reader drops the trailing byte."), runs: [run({ id: 61, runner: "mira", model: "opus", turns: 31, minutes: 18, cost: 0.42, outcome: "replied", from: "08:15" })] },
  { id: "w7", at: at("08:33"), group: "autocraft", actor: null, line: "Posted review as mira", cost: null, kind: "write", action: "review-post", identity: "person", as: "mira", state: "done", url: null, error: null },
  { id: "w8", at: at("08:33"), group: "bookkeeping", actor: null, line: "Edited comment as the app", cost: null, kind: "write", action: "pr-status-comment-edit", identity: "app", as: null, state: "done", url: null, error: null },
  { id: "t9", at: at("08:34"), group: "autocraft", actor: null, line: "Fix: needs a decision", cost: 0.11, kind: "task", task: task(9, "fix", null, "mira", "needs-decision", "The fix goes against a maintainer statement."), runs: [run({ id: 91, runner: "mira", model: "sonnet", turns: 12, minutes: 7, cost: 0.11, outcome: "needs-decision", from: "08:34" })] },
  { id: "q7", at: at("08:41"), group: "autocraft", actor: null, line: `Asked: ${question.text}`, cost: null, kind: "question", question: { ...question, state: "open", askedAt: at("08:41"), answeredBy: null, answerText: null, withdrawnWhy: null } },
  { id: "e12", at: at("09:05"), group: "people", actor: "david", line: "Asked AutoCraft. david's Task Runner reads it.", cost: null, kind: "said", via: "discord", text: "is the streaming rule still right for chunks under 64 KiB? those are tiny", reply: "Asked AutoCraft. david's Task Runner reads it.", answers: null },
  { id: "t13", at: at("09:05"), group: "autocraft", actor: "david", line: "The requested change (read-only): replied", cost: 0.04, kind: "task", task: { ...task(13, "do", "read-only", "david", "replied", "Answered david."), requestedVia: "discord" }, runs: [run({ id: 131, runner: "david", model: "sonnet", turns: 4, minutes: 1, cost: 0.04, outcome: "replied", from: "09:05" })] },
  { id: "cH5", at: at("09:20"), group: "github", actor: "lee", line: "lee commented", cost: null, kind: "github", what: "comment", review: null, url: null },
];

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
      home: () => wait<HomeResponse>({ counts, inbox: rows.filter((r) => r.question).map((r) => ({ ...r, question: r.question! })), delayed: rows.filter((r) => r.delayed), repos: [], running: [], runners: [{ login: me.login, runs: 1 }] }),
      queue: () => wait({ repos: [] }),
      agents: () => wait({ queued: [], running: [], recent: [], byRunner: [] }),
      github: (repo, number) => {
        const r = rows.find((x) => x.item.repo === repo && x.item.number === number);
        return wait({ item: { repo, number }, url: r?.url ?? null, author: r?.author ?? null, body: "Mock item text.", ci: null, comments: [] });
      },
      events: (repo, number) => {
        const entries = repo === "photocraft" && number === 12031 ? LOG : LOG.slice(0, 2);
        return wait<ItemEventsResponse>({ item: { repo, number }, entries, older: null, cost: entries.reduce((s, e) => s + (e.cost ?? 0), 0) });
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

// The replay loader (design 10.2): the histories of the items people started, read from a copy of a production database,
// as a scenario for the simulator. Mirror events (opening, author pushes and their CI, merges and closes by hand),
// commands and answers come in their real order and spacing; task outcomes are scripted from what the old steps recorded
// (reviews, fix-ups, CI fixes, conflict merges, implementations). Where a record is missing the item keeps the default
// outcome and the gap is listed on the item, not dropped.
import type { Db } from "../../src/db/index.ts";
import { queryDb } from "../../src/db/query-db.ts";
import type { Command } from "../../src/commands/contract.ts";
import { itemId, type ItemKey, type Surface } from "../../src/item/contract.ts";
import type { SessionReport, TaskKind } from "../../src/task/contract.ts";
import type { Scenario, SimWorld } from "./contract.ts";
import { sim, SIM_CHECK, SIM_MENTION } from "./world.ts";

export type ReplayItem = {
  old: ItemKey;
  kind: "pr" | "issue";
  startedBy: string;
  startedAt: string;
  startedVia: string;
  /** How the item ended on GitHub, and whether AutoCraft's merge did it (a `merges` row). */
  ended: "merged" | "closed" | "open";
  mergedByAutoCraft: boolean;
  commands: number;
  /** The old core's questions (blocked workflow events), for the comparison with v2's result. */
  questions: { at: string; line: string }[];
  /** Task outcomes scripted from old records, by kind. */
  scripted: Partial<Record<TaskKind, number>>;
  /** What the replay could not find in the old records. */
  missing: string[];
  /** The item's key in the simulated world, once its opening act has run. */
  key(): ItemKey | null;
};

export type Replay = { start: string; items: ReplayItem[]; scenario: Scenario };

type Act = { at: number; act: (w: SimWorld, key: ItemKey) => Promise<void> };

/** The words of one old parsed command (src/workflow/types.ts Parsed), as a person would write them. */
export function commandText(parsed: unknown, fallback: string | null): string | null {
  const p = parsed as { kind?: string; parts?: { word: string; args?: string; part?: number | string; text?: string; weight?: number; reason?: { as?: string } }[]; weight?: number } | null;
  if (!p || typeof p !== "object") return fallback;
  if (p.kind === "yes") return p.weight !== undefined ? `yes, weight ${p.weight}` : "yes";
  if (p.kind !== "commands" || !Array.isArray(p.parts)) return fallback;
  const words = p.parts.map((c) => {
    switch (c.word) {
      case "fix": case "drop": return `${c.word} ${c.text ?? c.part ?? ""}`.trim();
      case "weight": return `weight ${c.weight ?? ""}`.trim();
      case "close": return c.reason?.as ? `close as ${c.reason.as}` : "close";
      case "no-merge": return "don't merge";
      case "ask-author": return `ask author ${c.args ?? ""}`.trim();
      default: return `${c.word}${c.args ? ` ${c.args}` : ""}`;
    }
  });
  for (const entry of ["review", "implement"]) {
    const i = words.indexOf(entry), j = words.indexOf("merge");
    if (i >= 0 && j > i) words.splice(i, j - i + 1, `${entry} and merge`);
  }
  return words.length ? words.join(", ") : fallback;
}

const MERGE: Command[] = [{ word: "merge", fullReview: false }];

/** The review report an old Opus review stands for. Old take-fix fixes were not blocking under the owner's rules of 11-26. */
export function reviewReport(r: { verdict: string | null; reason: string | null; fixes: string | null }): SessionReport {
  const fixes = (() => { try { return (JSON.parse(r.fixes ?? "[]") as { file?: string; change?: string }[]) ?? []; } catch { return []; } })();
  switch (r.verdict) {
    case "take": return { outcome: "replied", summary: r.reason ?? "Take.", findings: [], accepted: true, recommendation: { text: "Merge it.", commands: MERGE } };
    case "take-fix": return { outcome: "replied", summary: r.reason ?? "Take with fixes.", accepted: true, findings: fixes.map((f) => ({ title: f.change ?? "Fix", detail: f.change ?? "", blocking: false, ...(f.file ? { file: f.file } : {}) })), recommendation: { text: "Fix, then merge.", commands: [{ word: "fix", parts: null }, ...MERGE] } };
    case "hold": return { outcome: "replied", summary: r.reason ?? "Hold.", accepted: false, findings: [{ title: r.reason ?? "Blocking problem", detail: r.reason ?? "", blocking: true }], recommendation: { text: "Hold it.", commands: [{ word: "hold" }] } };
    case "close": return { outcome: "replied", summary: r.reason ?? "Close.", accepted: false, findings: [], recommendation: { text: "Close it.", commands: [{ word: "close" }] } };
    default: return { outcome: "failed", summary: r.reason ?? "The review gave no verdict." };
  }
}

/** The report of an old pushing step from its state. */
export function pushReport(kind: TaskKind, row: { state: string; reason: string | null; to_head: string | null }): SessionReport {
  if (row.to_head || /^(pushed|merged|done)$/.test(row.state)) return { outcome: "pushed", summary: row.reason ?? "Pushed." };
  if (/nothing|none|not-pr|unrelated|skip/.test(row.state)) return { outcome: "nothing-to-do", summary: row.reason ?? "Nothing to change.", ...(kind === "ci-fix" ? { notThePrs: true } : {}) };
  return { outcome: "failed", summary: row.reason ?? `The ${kind} step ended ${row.state}.` };
}

/** Event kinds of the old workflow log that are a person's command or answer. */
const COMMAND_KINDS = new Set(["started", "approved", "answered", "stopped", "resumed", "weighted", "closed", "backlog", "taken", "released", "set"]);
const SURFACES = new Set<Surface>(["github", "discord", "agent", "dashboard", "cli"]);

/**
 * Loads the replay of every item a person started from `since` (and before `until`) in `source`, a copy of a production
 * database. Times keep their spacing from the first event; the scenario settles for `settleMs` after the last.
 */
export async function loadReplay(source: Db, o: { since: string; until?: string; limit?: number; settleMs?: number }): Promise<Replay> {
  const q = queryDb(source);
  let wq = q.k.selectFrom("item_workflows").select(["repo", "number", "kind", "started_by", "started_at", "started_via"]).where("started_at", ">=", o.since).orderBy("started_at");
  if (o.until) wq = wq.where("started_at", "<", o.until);
  const flows = await q.all(wq);
  const first = new Map<string, (typeof flows)[number]>();
  for (const f of flows) if (!first.has(itemId(f))) first.set(itemId(f), f);
  const picked = [...first.values()].slice(0, o.limit ?? Infinity);
  if (!picked.length) return { start: o.since, items: [], scenario: { name: "replay", repos: [], maintainers: [], steps: [], settleMs: 0 } };

  const startMs = Date.parse(picked[0]!.started_at) - 10 * 60_000;
  const rel = (at: string | null | undefined): number => Math.max(0, (at ? Date.parse(at) : startMs) - startMs);
  const repos = new Set<string>();
  const people = new Set<string>();
  const items: ReplayItem[] = [];
  const steps: Scenario["steps"] = [];

  for (const f of picked) {
    const k = { repo: f.repo, number: f.number };
    const [owner, row, commits, own, events, reviews, fixups, cifixes, conflicts, impls, merges, checks] = await Promise.all([
      q.get(q.k.selectFrom("repos").select("owner").where("name", "=", k.repo)),
      q.get(q.k.selectFrom("items").select(["kind", "state", "author", "created_at", "merged_at", "merged_by", "closed_at", "head_repo", "is_draft"]).where("repo", "=", k.repo).where("number", "=", k.number)),
      q.all(q.k.selectFrom("pr_commits").select(["oid", "author", "committed_at", "first_seen_at"]).where("repo", "=", k.repo).where("number", "=", k.number)),
      q.all(q.k.selectFrom("own_pushes").select(["to_oid"]).where("repo", "=", k.repo).where("number", "=", k.number)),
      q.all(q.k.selectFrom("workflow_events").select(["login", "via", "kind", "parsed", "line", "at"]).where("repo", "=", k.repo).where("number", "=", k.number).where("at", ">=", o.since).orderBy("id")),
      q.all(q.k.selectFrom("opus_reviews").select(["at", "verdict", "reason", "fixes", "mode"]).where("repo", "=", k.repo).where("number", "=", k.number).orderBy("at")),
      q.all(q.k.selectFrom("fixups").select(["state", "reason", "to_head", "created_at"]).where("repo", "=", k.repo).where("number", "=", k.number).orderBy("created_at")),
      q.all(q.k.selectFrom("ci_fixes").select(["state", "reason", "to_head", "created_at"]).where("repo", "=", k.repo).where("number", "=", k.number).orderBy("created_at")),
      q.all(q.k.selectFrom("conflict_merges").select(["state", "reason", "to_head", "created_at"]).where("repo", "=", k.repo).where("number", "=", k.number).orderBy("created_at")),
      q.all(q.k.selectFrom("implementations").select(["state", "reason", "pr_number", "created_at"]).where("repo", "=", k.repo).where("number", "=", k.number).orderBy("created_at")),
      q.all(q.k.selectFrom("merges").select(["outcome", "at"]).where("repo", "=", k.repo).where("number", "=", k.number).where("outcome", "=", "merged")),
      q.get(q.k.selectFrom("pr_checks").select(["head_oid", "overall"]).where("repo", "=", k.repo).where("number", "=", k.number)),
    ]);
    const missing: string[] = [];
    if (!row) { missing.push("no mirror row"); continue; }
    repos.add(k.repo);
    people.add(f.started_by);
    const kind = row.kind === "issue" ? "issue" : "pr";
    const author = row.author ?? "ghost";
    const ownHeads = new Set(own.map((p) => p.to_oid));
    const seen = (c: { first_seen_at: string | null; committed_at: string }) => c.first_seen_at ?? c.committed_at;
    const authorCommits = commits.filter((c) => !ownHeads.has(c.oid)).sort((a, b) => seen(a).localeCompare(seen(b)));
    const openAt = rel(row.created_at);
    const ciOf = (oid: string): "green" | "red" => {
      if (checks?.head_oid === oid) return checks.overall === "failure" ? "red" : "green";
      missing.push(`CI at ${oid.slice(0, 7)} assumed green`);
      return "green";
    };

    const acts: Act[] = [];
    const later = authorCommits.filter((c) => rel(seen(c)) > openAt);
    const initial = authorCommits.filter((c) => rel(seen(c)) <= openAt).at(-1);
    if (kind === "pr") {
      const ci = initial ? ciOf(initial.oid) : "green";
      if (ci === "red") acts.push({ at: openAt, act: (w, key) => w.github.checks(key, { state: "red", failing: [{ id: `replay ${itemId(k)}`, check: SIM_CHECK }] }) });
      for (const c of later) {
        const ciAt = ciOf(c.oid);
        acts.push({ at: rel(seen(c)), act: async (w, key) => {
          if (sim(w).github.item(key).state !== "open") return;
          await w.github.push(key, c.author ?? author);
          if (ciAt === "red") await w.github.checks(key, { state: "red", failing: [{ id: `replay ${itemId(k)}`, check: SIM_CHECK }] });
        } });
      }
    }

    let commands = 0;
    const questions: ReplayItem["questions"] = [];
    for (const e of events) {
      if (e.kind === "blocked") { questions.push({ at: e.at, line: e.line ?? "" }); continue; }
      if (!COMMAND_KINDS.has(e.kind)) continue;
      const text = commandText(e.parsed ? JSON.parse(e.parsed) : null, e.kind === "stopped" ? "hold" : e.kind === "resumed" ? "resume" : e.kind === "backlog" ? "backlog" : null);
      if (!text) { missing.push(`no command text for a ${e.kind} event at ${e.at}`); continue; }
      commands++;
      people.add(e.login);
      const via = SURFACES.has(e.via as Surface) ? (e.via as Surface) : "dashboard";
      acts.push({ at: rel(e.at), act: async (w, key) => {
        if (sim(w).github.item(key).state !== "open") return;
        if (via === "github") await w.github.comment(key, e.login, `${SIM_MENTION} ${text}`);
        else await sim(w).github.command(key, e.login, text, via);
      } });
    }

    const scripts: [TaskKind, SessionReport[]][] = [
      ["review", reviews.map(reviewReport)],
      ["fix", fixups.map((x) => pushReport("fix", x))],
      ["ci-fix", cifixes.map((x) => pushReport("ci-fix", x))],
      ["conflict", conflicts.map((x) => pushReport("conflict", x))],
      ["implement", impls.map((x) => pushReport("implement", { state: x.state, reason: x.reason, to_head: x.pr_number !== null ? String(x.pr_number) : null }))],
    ];
    const scripted: ReplayItem["scripted"] = {};
    for (const [kindOf, ends] of scripts) if (ends.length) scripted[kindOf] = ends.length;
    const mergedByAutoCraft = merges.length > 0;
    if (mergedByAutoCraft && !reviews.length && kind === "pr") missing.push("merged by AutoCraft with no review record");

    const ended = row.state === "MERGED" ? "merged" : row.state === "CLOSED" ? "closed" : "open";
    if (ended === "merged" && !mergedByAutoCraft) acts.push({ at: rel(row.merged_at), act: (w, key) => sim(w).github.mergeByHand(key, row.merged_by ?? "ghost") });
    if (ended === "closed") acts.push({ at: rel(row.closed_at), act: (w, key) => sim(w).github.close(key, "ghost") });

    let key: ItemKey | null = null;
    const fork = kind === "pr" && row.head_repo !== null && row.head_repo !== k.repo && row.head_repo !== `${owner?.owner ?? ""}/${k.repo}`;
    steps.push({ atMs: openAt, act: async (w) => {
      key = kind === "pr" ? await w.github.openPr({ repo: k.repo, author, draft: row.is_draft === 1, fork }) : await w.github.openIssue({ repo: k.repo, author });
      for (const [kindOf, ends] of scripts) if (ends.length) w.runners.script(key, kindOf, ends);
    } });
    for (const a of acts) steps.push({ atMs: Math.max(a.at, openAt), act: async (w) => { if (key) await a.act(w, key); } });
    items.push({ old: k, kind, startedBy: f.started_by, startedAt: f.started_at, startedVia: f.started_via, ended, mergedByAutoCraft, commands, questions, scripted, missing, key: () => key });
  }

  const people_ = [...people];
  const runnersUp: Scenario["steps"][number] = { atMs: 0, act: async (w) => { for (const p of people_) await w.runners.connect(p, { slots: 4 }); } };
  return {
    start: new Date(startMs).toISOString(),
    items,
    scenario: { name: `replay from ${o.since}`, repos: [...repos], maintainers: people_, steps: [runnersUp, ...steps], settleMs: o.settleMs ?? 6 * 3_600_000 },
  };
}

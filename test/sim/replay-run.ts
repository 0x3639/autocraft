// Runs the production replay (design 10.2): loads the histories from a copy of the production database, drives them
// through the real core steps on a local SQLite database, and writes what every item did to a JSON file.
//
//   node test/sim/replay-run.ts <out.json> [since] [limit]
//
// The source is AUTOCRAFT_DB_URL, read once and opened read-only without a migration; the variable is then pointed at a
// local scratch file, so nothing the core opens by default can reach the source.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const [out, since = "2026-11-22T00:00:00.000Z", limit] = process.argv.slice(2);
if (!out) throw new Error("usage: replay-run.ts <out.json> [since] [limit]");
const source = process.env.AUTOCRAFT_DB_URL;
if (!source) throw new Error("replay-run: AUTOCRAFT_DB_URL names the copy to read");
delete process.env.AUTOCRAFT_DB_URL;
delete process.env.CRAFT_AUTO_DB_URL;

const { SCRATCH } = await import("../scratch.ts");
process.env.AUTOCRAFT_DB = join(SCRATCH, "default.db");
const { connectDb } = await import("../../src/db/open.ts");
const { loadReplay } = await import("./replay.ts");
const { testDatabase } = await import("../test-db.ts");
const { simWorld } = await import("./world.ts");
const { coreSimDeps } = await import("../core-sim.ts");
const { runScenario } = await import("./run.ts");
const { queryDb } = await import("../../src/db/query-db.ts");
const { itemId } = await import("../../src/item/contract.ts");

/** `url` with `-c name=value` startup options added after any it has. */
const pgWithOptions = (url: string, settings: Record<string, string>): string => {
  const u = new URL(url);
  u.searchParams.set("options", [u.searchParams.get("options"), ...Object.entries(settings).map(([k, v]) => `-c ${k}=${v}`)].filter(Boolean).join(" "));
  return u.toString();
};

const wall = () => performance.now();
const t0 = wall();
const src = await connectDb(pgWithOptions(source, { default_transaction_read_only: "on" }), { role: "cli", migrate: false });
const replay = await loadReplay(src, { since, ...(limit ? { limit: Number(limit) } : {}) });
await src.close();
console.log(`loaded ${replay.items.length} items in ${Math.round((wall() - t0) / 1000)} s; start ${replay.start}`);

const t = await testDatabase("", "sqlite");
try {
  const db = await t.open({ app: true });
  const world = simWorld(db, replay.start);
  await coreSimDeps(world);
  // Code that reads the wall clock (permission caches, runner heartbeats) reads the simulated one.
  const Real = Date;
  const clockMs = () => world.clock.ms();
  class SimDate extends Real {
    constructor(...a: unknown[]) { if (a.length) super(...(a as [string])); else super(clockMs()); }
    static override now(): number { return clockMs(); }
  }
  globalThis.Date = SimDate as DateConstructor;
  // Every request and what request() answered, for the report.
  const requests: { at: string; item: string; login: string; text: string; result: string; line: string }[] = [];
  const core = world.state.core;
  world.state.core = { emit: core.emit, request: async (d, req) => {
    const res = await core.request(d, req);
    requests.push({ at: req.at ?? "", item: req.on ? itemId(req.on) : "", login: req.actor.login ?? "", text: req.text, result: res.kind, line: "line" in res ? String(res.line) : "" });
    return res;
  } };
  const r = await runScenario(world, replay.scenario, undefined, { tickMs: 5 * 60_000, maxRounds: 200 });
  console.log(`ran in ${Math.round((wall() - t0) / 1000)} s: ${r.merged} merges, ${r.stuck.length} stuck, ${r.violations.length} violations, ${r.outsideI8.length} outside I8, ${r.sweepCorrections} sweep corrections`);

  const q = queryDb(db);
  const questions = await q.all(q.k.selectFrom("main.questions").select(["repo", "number", "kind", "text", "asked_at", "state", "answered_by", "answer_text", "withdrawn_why"]).orderBy("id"));
  const tasks = await q.all(q.k.selectFrom("main.tasks").select(["repo", "number", "kind", "state"]).orderBy("id"));
  const lines = await q.all(q.k.selectFrom("main.item_events").select(["repo", "number", "at", "kind", "state_after", "line"]).orderBy("id"));
  const byItem = <T extends { repo: string; number: number }>(xs: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of xs) { const id = itemId(x); m.set(id, [...(m.get(id) ?? []), x]); }
    return m;
  };
  const qs = byItem(questions), ts = byItem(tasks), ls = byItem(lines);
  const ends = new Map<string, (typeof r.items)[number]>(r.items.map((i) => [itemId(i.item), i]));
  const sid = (k: { repo: string; number: number } | null) => (k ? itemId(k) : "");
  const items = replay.items.map((it) => {
    const key = it.key();
    const id = sid(key);
    const end = ends.get(id);
    return {
      old: itemId(it.old), sim: id, kind: it.kind, fork: it.fork, startedBy: it.startedBy, startedVia: it.startedVia, startedAt: it.startedAt,
      ended: it.ended, mergedByAutoCraft: it.mergedByAutoCraft, commands: it.commands, scripted: it.scripted, missing: it.missing,
      oldQuestions: it.questions,
      v2: end ? { state: end.state, wait: end.wait, line: end.line } : null,
      v2Questions: (qs.get(id) ?? []).map((x) => ({ kind: x.kind, text: x.text, at: x.asked_at, state: x.state, answeredBy: x.answered_by, answer: x.answer_text, withdrawn: x.withdrawn_why })),
      v2Tasks: (ts.get(id) ?? []).map((x) => `${x.kind}:${x.state}`),
      requests: requests.filter((x) => x.item === id).map((x) => `${x.at.slice(5, 16)} ${x.login}: ${x.text} -> ${x.result} ${x.line}`),
      v2Lines: (ls.get(id) ?? []).map((x) => `${x.at.slice(5, 16)} ${x.kind} -> ${x.state_after}: ${x.line}`),
    };
  });
  const extra = r.items.filter((i) => !replay.items.some((it) => sid(it.key()) === itemId(i.item))).map((i) => ({ sim: itemId(i.item), state: i.state, wait: i.wait, line: i.line, lines: (ls.get(itemId(i.item)) ?? []).map((x) => `${x.at.slice(5, 16)} ${x.kind} -> ${x.state_after}: ${x.line}`) }));
  const simToOld = new Map(items.map((i) => [i.sim, i.old]));
  const named = (k: { repo: string; number: number } | null) => (k ? simToOld.get(itemId(k)) ?? itemId(k) : null);
  writeFileSync(out, JSON.stringify({
    since, start: replay.start, seconds: Math.round((wall() - t0) / 1000),
    summary: { merged: r.merged, stuck: r.stuck.map(named), violations: r.violations.map((v) => ({ ...v, item: named(v.item) })), outsideI8: r.outsideI8.map((w) => ({ ...w, item: named(w.item) })), sweepCorrections: r.sweepCorrections, maxStepMs: Math.round(r.maxStepMs), events: r.events, unapplied: r.unapplied.map(named) },
    writes: r.writes.map((w) => ({ at: w.at, item: named(w.item), kind: w.kind, as: w.as, detail: w.detail })),
    items, extra,
  }, null, 1));
  console.log(`wrote ${out}`);
} finally {
  await t.close();
}

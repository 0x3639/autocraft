// What the simulator reports at the end of a scenario (design 10.2): where each item ended, and invariants I1–I5 and I10
// (design 2.5) checked on the tables. It reads the rows itself, not through the core's loaders, so a loader fault cannot hide
// a state fault; I8 is checked by the fake GitHub when a push or merge is made.
import { itemId, STATES, WAIT_KINDS, type ItemId, type ItemKey, type State, type Wait, type WaitKind } from "../../src/item/contract.ts";
import type { Violation } from "../../src/item/sweep.ts";
import type { SimReport } from "./contract.ts";
import type { SimState, Write } from "./world.ts";

/** The ref form of each wait kind (WaitRefs, src/item/contract.ts). */
const REF_FORMS: Record<WaitKind, RegExp> = {
  ci: /^(head:\S+|batch:\d+|queue:\S+)$/,
  runner: /^(login|repo):\S+$/,
  pod: /^(workspace|build):\S+$/,
  github: /^(item:\S+#\d+|rate-limit|budget:\S+)$/,
  author: /^login:\S+$/,
  item: /^(\S+#\d+|batch:\d+)$/,
  access: /^login:\S+$/,
  paused: /^(switch:\S+|breaker:\S+|surge|limit:\S+)$/,
  backoff: /^task:\d+$/,
  infra: /^(workspace|pod|cluster|runner|call|github|network|database|lint)$/,
};

/** What a row's wait columns say, as a Wait. The columns are the reducer's own write of one. */
function waitOf(r: { wait_kind: string | null; wait_ref: string | null; wait_since: string | null; wait_until: string | null; wait_detail: string | null }): Wait | null {
  if (!r.wait_kind || !r.wait_ref || !r.wait_since) return null;
  const w = { kind: r.wait_kind, ref: r.wait_ref, since: r.wait_since, detail: r.wait_detail ? JSON.parse(r.wait_detail) as unknown : {}, ...(r.wait_until ? { until: r.wait_until } : {}) };
  return w as Wait;
}

export type SimReportFull = SimReport & {
  /** Pushes and merges outside invariant I8, with why. */
  outsideI8: (Write & { why: string })[];
  writes: Write[];
  events: number;
  /** Items that had a command and still have no row: the command never reached the core. */
  unapplied: ItemKey[];
  /** For each item AutoCraft merged: milliseconds from its first command to the merge. */
  mergeMs: { item: ItemKey; ms: number }[];
};

export async function report(state: SimState, o: { maxStepMs: number }): Promise<SimReportFull> {
  const { q } = state;
  const keys = [...state.items.values()].map((it) => it.key);
  const repos = [...new Set(keys.map((k) => k.repo))];
  const rows = repos.length ? await q.all(q.k.selectFrom("main.item_state").selectAll().where("repo", "in", repos)) : [];
  const byId = new Map(rows.map((r) => [itemId({ repo: r.repo, number: r.number }) as ItemId, r]));
  const live = repos.length ? await q.all(q.k.selectFrom("main.tasks").select(["repo", "number", "pushes", "state", "id"]).where("repo", "in", repos).where("state", "in", ["queued", "running"])) : [];
  const runs = live.length ? await q.all(q.k.selectFrom("main.task_runs").select(["task_id"]).where("ended_at", "is", null).where("task_id", "in", live.map((t) => t.id))) : [];
  const running = new Set(runs.map((r) => r.task_id));
  const open = repos.length ? await q.all(q.k.selectFrom("main.questions").select(["repo", "number"]).where("repo", "in", repos).where("state", "=", "open")) : [];
  const lines = repos.length ? await q.all(q.k.selectFrom("main.item_events").select(["repo", "number", "line", "id", "kind", "state_before", "state_after"]).where("repo", "in", repos).orderBy("id")) : [];
  const count = <T extends { repo: string; number: number }>(xs: T[], pred: (x: T) => boolean = () => true) => {
    const m = new Map<ItemId, number>();
    for (const x of xs) if (pred(x)) { const id = itemId(x); m.set(id, (m.get(id) ?? 0) + 1); }
    return m;
  };
  const liveBy = count(live);
  const pushingBy = count(live, (t) => t.pushes === 1);
  const claimedBy = count(live, (t) => running.has(t.id));
  const openBy = count(open);
  const lastLine = new Map<ItemId, string>();
  for (const l of lines) lastLine.set(itemId(l), l.line);

  const items: SimReport["items"] = [];
  const violations: Violation[] = [];
  const stuck: ItemKey[] = [];
  const unapplied: ItemKey[] = [];
  for (const it of state.items.values()) {
    const id = itemId(it.key);
    const r = byId.get(id);
    const v = (invariant: Violation["invariant"], detail: string) => violations.push({ item: it.key, invariant, detail });
    if (!r) {
      if (it.state === "open") v("I1", "an open item of a tracked repo has no row");
      if (state.commanded.has(id)) unapplied.push(it.key);
      const st: State = it.state === "open" ? "idle" : it.state;
      items.push({ item: it.key, state: st, wait: null, line: "" });
      if (it.state === "open" && state.commanded.has(id)) stuck.push(it.key);
      continue;
    }
    const st = (STATES as readonly string[]).includes(r.state) ? (r.state as State) : "idle";
    const wait = waitOf(r);
    items.push({ item: it.key, state: st, wait, line: lastLine.get(id) ?? "" });
    const claimed = claimedBy.get(id) ?? 0;
    const questions = openBy.get(id) ?? 0;
    const isOpen = st !== "merged" && st !== "closed";
    if (isOpen) {
      if ((st === "working") !== (claimed > 0 || r.merge_started_head !== null)) v("I2", st === "working" ? "working with no claimed run and no merge call" : `${st} with a claimed run or a merge call`);
      const waitOk = wait !== null && (WAIT_KINDS as readonly string[]).includes(wait.kind) && REF_FORMS[wait.kind].test(wait.ref);
      if ((st === "waiting") !== waitOk) v("I3", st === "waiting" ? `waiting on ${r.wait_kind ?? "nothing"} ${r.wait_ref ?? ""}`.trim() : `${st} with a wait`);
      if ((st === "asking") !== (questions === 1)) v("I4", `${st} with ${questions} open questions`);
      if ((st === "parked") !== (r.parked_kind !== null && r.parked_by !== null && r.parked_at !== null)) v("I5", `${st} with parked ${r.parked_kind ?? "none"}`);
      if (st === "idle" && (r.goal !== null || (liveBy.get(id) ?? 0) > 0 || questions > 0)) v("I5", "idle with a goal, a live task or an open question");
    }
    if ((pushingBy.get(id) ?? 0) > 1) v("I10", `${pushingBy.get(id)} live pushing tasks`);
    // An item nobody started is idle by design, not stuck.
    const owned = r.goal !== null || state.commanded.has(id);
    const settled = !isOpen || st === "parked" || (st === "waiting" && wait !== null) || (st === "asking" && questions === 1) || (st === "working" && (claimed > 0 || r.merge_started_head !== null));
    if (owned && !settled) stuck.push(it.key);
  }
  const sweepCorrections = lines.filter((l) => l.kind === "sweep" && l.state_before !== l.state_after).length;
  const writes = state.writes.map((w) => ({ ...w }));
  const mergeMs = writes.flatMap((w) => {
    const from = w.kind === "merge" && w.item ? state.commanded.get(itemId(w.item)) : undefined;
    return w.item && from !== undefined ? [{ item: w.item, ms: Date.parse(w.at) - from }] : [];
  });
  return {
    items, merged: writes.filter((w) => w.kind === "merge").length, stuck, violations, sweepCorrections, maxStepMs: o.maxStepMs,
    outsideI8: state.outsideI8.map((w) => ({ ...w })), writes, events: state.emitted, unapplied, mergeMs,
  };
}

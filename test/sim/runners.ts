// Fake Task Runners (design 10.2). A connected runner is a runner token with a ready helper status and the login's
// settings in the kept runner tables; its turns return the reports a scenario scripted, after the scripted latency on the
// clock. A turn on a runner that went offline, or a scripted InfraLayer, throws that layer's InfraError.
import { itemId, refs, type ItemKey, type RecheckKey } from "../../src/item/contract.ts";
import { InfraError } from "../../src/effects/infra.ts";
import { saveUserSettings } from "../../src/data/runners/user-settings.ts";
import { taskChoiceOf } from "../../src/remote/my-tasks.ts";

const CORE_TASK_CHOICES = ["review", "fixup", "fix", "postmerge"];
import type { SessionDeps } from "../../src/task/session.ts";
import type { InfraLayer, SessionReport, TaskKind } from "../../src/task/contract.ts";
import type { FakeRunners } from "./contract.ts";
import type { SimPods } from "./pods.ts";
import { send, type SimState } from "./world.ts";

export type RunnerSim = { login: string; tokenId: number; slots: number; online: boolean; optIn: { repos: string[] | "all"; kinds?: TaskKind[] } | null };

export type SimRunners = FakeRunners & {
  turn: SessionDeps["turn"];
  runner(login: string): RunnerSim | undefined;
  /** Turns taken, by kind. */
  turns(): Partial<Record<TaskKind, number>>;
  /** Replaces what the next turns of `kind` on `item` return. */
  rescript(item: ItemKey, kind: TaskKind, ends: (SessionReport | InfraLayer)[]): void;
};

/** What a turn returns when the scenario scripted nothing for the kind: the work succeeds. */
export function defaultReport(kind: TaskKind, readOnly: boolean): SessionReport {
  if (kind === "review") return { outcome: "replied", summary: "The change does what it says.", findings: [], accepted: true, recommendation: { text: "Merge it.", commands: [{ word: "merge", fullReview: false }] } };
  if (readOnly) return { outcome: "replied", summary: "Answered.", reply: "Answered." };
  return { outcome: "pushed", summary: "Made the change." };
}

export function fakeRunners(state: SimState, pods: SimPods): SimRunners {
  const { q, clock } = state;
  const runners = new Map<string, RunnerSim>();
  const scripts = new Map<string, (SessionReport | InfraLayer)[]>();
  const taken: Partial<Record<TaskKind, number>> = {};
  let latencyMs = 0;
  const scriptKey = (item: ItemKey, kind: TaskKind) => `${itemId(item)}|${kind}`;

  const keysOf = (r: RunnerSim): RecheckKey[] => {
    const repos = r.optIn ? (r.optIn.repos === "all" ? [...state.repos.keys()] : r.optIn.repos) : [];
    return [{ kind: "runner", ref: refs.login(r.login) }, ...repos.map((repo): RecheckKey => ({ kind: "runner", ref: refs.repo(repo) }))];
  };

  const writeHelper = async (r: RunnerSim): Promise<void> => {
    // A connected runner offers every tier and claims all the time (its last empty claim never ages while it is online); its
    // `slots` are its calls at once, and a real runner reports one more for its fast lane.
    const row = {
      token_id: r.tokenId, login: r.login, readiness: r.online ? "ready" : "paused", reason: r.online ? null : "offline", harness: "claude",
      models: JSON.stringify({ top: "claude-opus-4-5", mid: "claude-sonnet-4-5", small: "claude-haiku-4-5" }), reserve: "{}", reported_at: clock.ms(), slots: r.slots + 1, busy: 0,
      idle_claim_at: r.online ? clock.ms() + 365 * 24 * 3_600_000 : null,
    };
    const { token_id: _t, ...set } = row;
    await q.run(q.k.insertInto("main.remote_helpers").values(row).onConflict((oc) => oc.column("token_id").doUpdateSet(set)));
  };

  const sim: SimRunners = {
    async connect(login, o = {}) {
      let r = runners.get(login);
      if (!r) {
        const expires = new Date(clock.ms() + 365 * 24 * 3_600_000).toISOString();
        const tok = await q.get(q.k.insertInto("main.mcp_tokens").values({ login, token_hash: `sim-runner-${login}-${state.seq++}`, label: "sim", created_at: clock.now(), expires_at: expires, kind: "runner", can_run: 1, can_agent: 1 }).returning("id"));
        r = { login, tokenId: Number(tok!.id), slots: o.slots ?? 4, online: true, optIn: o.optIn ?? null };
        runners.set(login, r);
      }
      r.online = true;
      if (o.slots !== undefined) r.slots = o.slots;
      if (o.optIn !== undefined) r.optIn = o.optIn;
      const repos = r.optIn ? (r.optIn.repos === "all" ? [...state.repos.keys()] : r.optIn.repos) : [];
      // An opt-in for some kinds leaves the other kinds' task choices unticked.
      const kinds = r.optIn?.kinds, ticked = new Set(kinds?.map((k) => taskChoiceOf(k, null)) ?? []);
      if (ticked.has("review")) ticked.add("postmerge");
      const skipTasks = kinds ? CORE_TASK_CHOICES.filter((c) => !ticked.has(c)) : [];
      await saveUserSettings(state.db, login, { repos, manualOnly: r.optIn === null, maxCalls: r.slots, skipTasks }, login);
      await writeHelper(r);
      await send(state, { kind: "runner-changed", at: clock.now(), login, keys: keysOf(r) });
    },
    async disconnect(login) {
      const r = runners.get(login);
      if (!r || !r.online) return;
      r.online = false;
      await writeHelper(r);
      await send(state, { kind: "runner-changed", at: clock.now(), login, keys: keysOf(r) });
    },
    script(item, kind, ends) {
      const k = scriptKey(item, kind);
      scripts.set(k, [...(scripts.get(k) ?? []), ...ends]);
    },
    rescript(item, kind, ends) {
      scripts.set(scriptKey(item, kind), [...ends]);
    },
    latency(ms) {
      latencyMs = ms;
    },
    runner: (login) => runners.get(login),
    turns: () => ({ ...taken }),

    async turn({ session, readOnly }) {
      const k = session.item;
      const task = await q.get(q.k.selectFrom("main.tasks").select(["id", "kind"]).where("repo", "=", k.repo).where("number", "=", k.number).where("state", "=", "running").where("pushes", "=", readOnly ? 0 : 1).orderBy("id", "desc"));
      if (!task) throw new Error(`sim: a turn on ${itemId(k)} with no running ${readOnly ? "read-only" : "pushing"} task`);
      const kind = task.kind as TaskKind;
      const run = await q.get(q.k.selectFrom("main.task_runs").select("runner_login").where("task_id", "=", task.id).where("ended_at", "is", null).orderBy("id", "desc"));
      const login = run?.runner_login ?? null;
      await clock.sleep(latencyMs);
      if (login && !runners.get(login)?.online) throw new InfraError("runner", `${login}'s Task Runner went offline`);
      taken[kind] = (taken[kind] ?? 0) + 1;
      const end = scripts.get(scriptKey(k, kind))?.shift();
      if (typeof end === "string") throw new InfraError(end, `simulated ${end} failure`);
      const report = end ?? defaultReport(kind, readOnly);
      if (report.outcome === "pushed") pods.change(k);
      return { callId: `sim-call-${state.seq++}`, report, cost: 0.01 };
    },
  };
  return sim;
}

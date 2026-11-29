// What a simulated world needs beyond test/sim to run the real core steps (src/runner/core-steps.ts): the simulated clock
// for what the steps stamp, the session's inputs from the simulator instead of GitHub, CI freshness without git (every
// head's CI counts as fresh, so merges go direct), a red head's failed log as the simulated check names it, writes made as the person through
// the GitHub App, an enabled environment so pods can start, Task Runners that report their status, and stand-ins for the
// task kinds whose tracks build them.
import { itemId, type ItemId } from "../src/item/contract.ts";
import { saveSettings } from "../src/data/control/settings.ts";
import { TASK_KINDS, type KindModule, type RunEnd, type TaskKind } from "../src/task/contract.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { emit } from "../src/item/events.ts";
import { loadItemRow } from "../src/data/item/index.ts";
import { SIM_CHECK, simRunId, type Sim } from "./sim/world.ts";
import type { HeadRead } from "../src/mainci/no-new.ts";
import type { FreshnessRead } from "../src/merge/fresh.ts";

/**
 * Stand-ins for the task kinds: each seeds at the item's head (an issue at the default branch), and its end is the
 * session's report as it came; a fix's push fixes the parts it was asked to, an implementation names the PR its push
 * opened, and that PR takes the issue's intent (implement and merge: a full review, then merge, approved by the issue's
 * approver), as the implement kind hands it over. What a kind adds beyond that (its prompt, its own reading of the pod) is
 * the kind's own and not what the wiring test checks.
 */
function standIns(opened: ReadonlyMap<ItemId, number>): Record<TaskKind, KindModule> {
  return Object.fromEntries(TASK_KINDS.map((kind): [TaskKind, KindModule] => [kind, {
    kind,
    seed: (task) => ({ at: task.headAtStart ? "head" : "default-head", ref: null }),
    prompt: () => kind,
    scopeSentence: () => null,
    end: (task, r): RunEnd => {
      if (r.outcome === "failed") return { end: "outcome", outcome: "failed", why: r.summary, ...(r.cannot ? { cannot: r.cannot } : {}) };
      const pr = kind === "implement" && r.outcome === "pushed" ? opened.get(itemId(task.item)) : undefined;
      const fixed = kind === "fix" && r.outcome === "pushed" ? task.trigger.parts : undefined;
      return {
        end: "outcome", outcome: r.outcome,
        result: { summary: r.summary, reply: r.reply, findings: r.findings, followUps: r.followUps, question: r.question, recommendation: r.recommendation, accepted: r.accepted, notThePrs: r.notThePrs, ...(pr !== undefined && { openedPr: pr }), ...(fixed && { fixedParts: fixed }) },
      };
    },
  }])) as Record<TaskKind, KindModule>;
}

/**
 * A red head's failed check as GitHub's log would show it: a cargo test summary naming the scenario's failing tests, and a
 * panic line per failing location. A transient failure (a time-out) names nothing. A head the simulator never saw red has
 * no failed check.
 */
function simHeadRead(world: Sim): HeadRead {
  return async (_db, repo, head) => {
    const it = [...world.state.items.values()].find((i) => i.key.repo === repo && i.ci.has(head));
    const ci = it?.ci.get(head);
    if (!ci || ci.state !== "red") return { kind: "failure", failure: { head, checks: [] } };
    const tests = ci.failing.filter((f) => f.id.startsWith("test ")).map((f) => f.id.slice(5));
    const places = ci.failing.flatMap((f) => (f.id.startsWith("test ") ? [] : [f.location ?? f.id]));
    const tail = ci.transient ? "The job has exceeded the maximum execution time." : [
      ...places.map((p) => `thread 'main' panicked at ${p}:1:`),
      ...(tests.length ? ["", "failures:", ...tests.map((t) => `    ${t}`), "", `test result: FAILED. 0 passed; ${tests.length} failed`] : []),
    ].join("\n");
    return { kind: "failure", failure: { head, checks: [{ name: SIM_CHECK, conclusion: ci.transient ? "timed_out" : "failure", runId: simRunId(head), steps: [{ job: "test", step: "test", tail }] }] } };
  };
}

/** `freshness` replaces the rule that counts every head's CI as fresh (the simulated day's stale CI). */
export async function coreSimDeps(world: Sim, o: { freshness?: FreshnessRead } = {}): Promise<void> {
  const { q, clock } = world.state;
  const opened = new Map<ItemId, number>();
  const push = world.deps.gate.push;
  const inputs = {
    prDiff: async () => null, ciLogs: async () => [], ownerStatements: async () => [],
    defaultHead: async (_db: unknown, repo: string) => world.state.repos.get(repo)!.mainHead,
  };
  world.deps = {
    ...world.deps,
    session: { ...world.deps.session, inputs },
    gate: {
      ...world.deps.gate,
      // An implementation's push opens its PR: the stand-in kind names it.
      push: async (input, db) => {
        const r = await push(input, db);
        const issue = input.task.item;
        const pr = [...world.state.items.values()].find((i) => i.closes && itemId(i.closes) === itemId(issue));
        if (!pr || opened.has(itemId(issue))) return r;
        opened.set(itemId(issue), pr.key.number);
        const approver = (await loadItemRow(world.db, issue))?.approved;
        if (approver) {
          const at = clock.now();
          await emit(world.db, { item: pr.key, at, key: `implement-handover:${itemId(issue)}:${pr.key.number}`, kind: "command", by: { login: approver.login, at, via: approver.via }, commands: [{ word: "merge", fullReview: true }], text: `The implementation of ${itemId(issue)} takes its intent` });
        }
        return r;
      },
    },
    now: () => clock.now(),
    kinds: standIns(opened),
  };
  // The simulated commits touch no workflow file: the own-diff reader the fork-run check uses needs no git. Nor does the
  // tested-tree containment: CI at a simulated head tested every default-branch head it is compared with.
  installFactsDeps({
    freshness: o.freshness ?? (async () => ({ fresh: true })), readHead: simHeadRead(world), ownDiffs: async () => ({ ok: true, before: "", after: "" }),
    tested: async (_repo, _n, _head, shas) => new Set(shas), sensitive: async () => [],
  });
  await saveSettings(world.db, [{ key: "github_identity", value: "app" }], "test");
  await q.run(q.k.insertInto("main.build_envs").values({ id: "sim", label: "sim", kind: "kubernetes", enabled: 1, slots: 8, key_hash: "sim", created_at: clock.now() }));
  // A connected Task Runner reports its status every few minutes; the fake writes it only on connect and disconnect.
  const beat = (): void => {
    clock.at(clock.ms() + 4 * 60_000, async () => {
      await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: clock.ms() }).where("readiness", "=", "ready"));
      beat();
    });
  };
  beat();
}

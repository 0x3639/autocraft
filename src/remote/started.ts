// Calls for work a person started or approved (the item core's rows, src/data/control/started.ts loadStartedWork): every item a
// queued call names holds started work whose starter or approver is the person, or is the implementation PR of an issue that
// they started or approved. Their own Task Runners take such a call first, ahead of
// automatic work, in a slot that counts toward their Max calls at once, and not held back by their cool-off. While one of
// their runners is fresh, ready and not cooling off, offers the call's tier and may take it (role rules, write permission, a
// token whose model did not decline it), other users' runners pass the call over, for at most STARTED_HOLD_MS from its
// queueing (calls.ts claimOrder, takers.ts sweepTakers). Then, or when no owner can take it, any runner takes it under all
// its own limits. For the taker rule (takers.ts) an owner's runner counts ready or not while it holds the work (holdsWork: it
// reported within OWNER_GONE_MS, or its usage limit or cool-off has a known end): the work waits for it rather than being reported
// as having no taker. An owner's runner silent for longer holds nothing: the call goes to any runner its settings allow, or the
// no-taker withdrawal ends it, until that runner reports again. Registered as a wait in src/stages/registry.ts.
import type { ItemRef } from "../../web/src/api/types.ts";
import type { Db } from "../db/index.ts";
import type { Goal } from "../item/contract.ts";
import { judges, roleFits } from "./rules.ts";
import { taskOfStep } from "./my-tasks.ts";
import type { Tier } from "./protocol.ts";
import type { RunnerRow, RunnerSnapshot } from "../data/runners/index.ts";
import { scaled } from "./time-scale.ts";
import { canWriteOf, freshReady, loadView, tiersOf, type RemoteView } from "./view.ts";

/** How long other users' runners pass a started call over for its owner, from its queueing. */
export const STARTED_HOLD_MS = scaled(10 * 60_000);

/** How long after its last status an owner's Task Runner still holds their started work for the taker rule (holdsWork). */
export const OWNER_GONE_MS = scaled(10 * 60_000);

/**
 * Whether a runner credential still holds its user's started work for the taker rule: it reported within OWNER_GONE_MS (or, never
 * reported, was made within it: its runner is being set up), or its last report was a usage limit or cool-off with an end still ahead
 * (within a day), or its user cools off until a known time (within a day).
 */
const holdsWork = (s: RunnerSnapshot, r: RunnerRow, now: number): boolean =>
  (r.reportedAt ?? Date.parse(r.createdAt)) >= now - OWNER_GONE_MS
  || ((r.readiness === "quota-held" || r.readiness === "cooled-off") && r.until !== null && endsAhead(Date.parse(r.until), now))
  || endsAhead(Date.parse(s.cooled.get(r.login.toLowerCase())?.until ?? ""), now);

/** A reported end of a hold counts while it is ahead and within HOLD_END_CAP_MS: a later one is read as unknown. */
const HOLD_END_CAP_MS = 24 * 3600_000;
const endsAhead = (until: number, now: number): boolean => until > now && until <= now + HOLD_END_CAP_MS;

/** The My tasks ids (my-tasks.ts) of the steps an item of each goal runs. */
const GOAL_TASKS: Record<Goal, ReadonlySet<string>> = {
  review: new Set(["review"]),
  implement: new Set(["fix", "fixup", "review"]),
  merge: new Set(["review", "fixup", "postmerge"]),
};
/** Item states in which AutoCraft works on the item; in the others it waits for a person or is parked. */
const WORKING = new Set(["working", "waiting"]);

export type StartedCalls = {
  /** The lowercase logins whose call one with these items is: those that started or approved work on every one of them (none without items). */
  owners: (refs: readonly ItemRef[]) => ReadonlySet<string>;
  /** The tiers the lowercase login's fresh, ready Task Runners offer while the login is not cooling off (empty: none). */
  tiersOf: (login: string) => ReadonlySet<Tier>;
  /** Whether one of the login's such runners, of a credential other than `refusedToken`, may take a call on `repos` of `prompt_id`. */
  canTake: (login: string, c: { prompt_id: string; repos: readonly string[]; tier?: Tier; refusedToken?: number | null }) => boolean;
  /** The lowercase logins with such a runner. */
  runnerLogins: readonly string[];
  /**
   * The lowercase logins whose started work a call or job is: with `refs`, owners(refs); without (a job asked about before its
   * items are known), the logins with such a runner that have, in every one of `repos`, started work AutoCraft is working
   * on (working or waiting) whose goal's steps include `step`'s task. No step: none.
   */
  ownersFor: (c: { repos: readonly string[]; refs?: readonly ItemRef[]; step?: string; tier?: Tier }) => ReadonlySet<string>;
  /**
   * The lowercase logins whose started work a call or job is (as ownersFor) and who have a runner token that holds the work (holdsWork),
   * ready or not, that may take it once it claims: the role rules, write permission, and its tier among the models the runner last
   * reported (any tier before its first report). The taker rule counts them, so the work waits for their runner.
   */
  waitersFor: (c: { prompt_id: string; repos: readonly string[]; refs?: readonly ItemRef[]; step?: string; tier?: Tier }) => ReadonlySet<string>;
  /** The part one of a call's people has in its work, to name them to a reader who may not see logins: approver, else starter; none for a call that names no item. */
  roleOf: (login: string, c: { refs: readonly ItemRef[] }) => OwnerRole | undefined;
};

export type OwnerRole = "approver" | "starter";

const NONE: ReadonlySet<never> = new Set();

/** Reads the starters and approvers of started work and the runners that may take their calls. */
export async function readStartedCalls(db: Db, nowMs: number): Promise<StartedCalls> {
  return startedOf(await loadView(db, nowMs));
}

const startedCache = new WeakMap<RemoteView, StartedCalls>();

/** StartedCalls over one reading of the runners (memoised per reading). */
export function startedOf(v: RemoteView): StartedCalls {
  let s = startedCache.get(v);
  if (!s) startedCache.set(v, (s = buildStarted(v)));
  return s;
}

/** The runner credentials whose reported model serves `tier` (an accepted family). */
export const tierTokens = (v: RemoteView, tier: Tier): number[] =>
  v.snapshot.runners.filter((r) => tiersOf(r.models, v.accepted).has(tier)).map((r) => r.tokenId);

function buildStarted(v: RemoteView): StartedCalls {
  const { snapshot, accepted, now: nowMs } = v;
  const { live, prs } = snapshot.started;
  const byItem = new Map<string, Set<string>>(), approvers = new Map<string, Set<string>>();
  const add = (to: Map<string, Set<string>>, repo: string, number: number, logins: (string | null)[]) => {
    const key = `${repo}#${number}`;
    let s = to.get(key);
    if (!s) to.set(key, (s = new Set()));
    for (const l of logins) if (l) s.add(l.toLowerCase());
  };
  for (const { repo, number, w } of [...live.map((w) => ({ repo: w.repo, number: w.number, w })), ...prs.map((w) => ({ repo: w.repo, number: w.prNumber, w }))]) {
    add(byItem, repo, number, [w.started_by, w.approved_by]);
    add(approvers, repo, number, [w.approved_by]);
  }
  const runnersOf = new Map<string, { role: string; tokens: Map<number, Set<Tier>> }>();
  for (const r of snapshot.runners) {
    if (r.role === null || !freshReady(snapshot, r, nowMs)) continue;
    const login = r.login.toLowerCase();
    const u = runnersOf.get(login) ?? { role: r.role, tokens: new Map<number, Set<Tier>>() };
    u.tokens.set(r.tokenId, tiersOf(r.models, accepted));
    runnersOf.set(login, u);
  }
  const runnerLogins = [...runnersOf.keys()];
  // Every runner token that holds its user's started work, by login: its tiers as last reported, null before its first report.
  const tokensOf = new Map<string, { role: string; tiers: (Set<Tier> | null)[] }>();
  for (const r of snapshot.runners) {
    if (!holdsWork(snapshot, r, nowMs)) continue;
    const login = r.login.toLowerCase();
    const u = tokensOf.get(login) ?? { role: r.role ?? "", tiers: [] };
    u.tiers.push(r.reportedAt === null ? null : tiersOf(r.models, accepted));
    tokensOf.set(login, u);
  }
  const tokenLogins = [...tokensOf.keys()];
  // The room's write rule: only a non-write permission confirmed within the cache's lifetime leaves a login out.
  const canWrite = canWriteOf(snapshot);
  const owners = (refs: readonly ItemRef[]): ReadonlySet<string> => {
    if (!refs.length || !byItem.size) return NONE;
    const [first, ...rest] = refs.map((r) => byItem.get(`${r.repo}#${r.number}`));
    if (!first || rest.some((s) => !s)) return NONE;
    return new Set([...first].filter((l) => rest.every((s) => s!.has(l))));
  };
  /** owners(refs) with `refs`; without, those of `logins` with a working live workflow in every repo whose steps include the step's task. */
  const startedBy = (logins: readonly string[], c: { repos: readonly string[]; refs?: readonly ItemRef[]; step?: string }): ReadonlySet<string> => {
    if (c.refs) return owners(c.refs);
    if (c.step === undefined || !c.repos.length) return NONE;
    const task = taskOfStep(c.step);
    const working = live.filter((w) => WORKING.has(w.state) && GOAL_TASKS[w.goal as Goal]?.has(task));
    return new Set(logins.filter((l) => c.repos.every((x) => working.some((w) => w.repo === x && [w.started_by, w.approved_by].some((b) => b?.toLowerCase() === l)))));
  };
  const deniedOn = (login: string, repos: readonly string[]): boolean => repos.some((x) => !canWrite(login, x));
  return {
    owners, runnerLogins,
    roleOf: (login, c) => {
      const key = login.toLowerCase();
      if (c.refs.some((r) => approvers.get(`${r.repo}#${r.number}`)?.has(key))) return "approver";
      return c.refs.some((r) => byItem.get(`${r.repo}#${r.number}`)?.has(key)) ? "starter" : undefined;
    },
    tiersOf: (login) => new Set([...runnersOf.get(login.toLowerCase())?.tokens.values() ?? []].flatMap((t) => [...t])),
    canTake: (login, c) => {
      const u = runnersOf.get(login.toLowerCase());
      if (!u || !roleFits(u.role, c) || deniedOn(login, c.repos)) return false;
      return [...u.tokens].some(([id, tiers]) => id !== c.refusedToken && (c.tier === undefined ? tiers.size > 0 : tiers.has(c.tier)));
    },
    ownersFor: (c) => startedBy(runnerLogins, c),
    waitersFor: (c) => new Set([...startedBy(tokenLogins, c)].filter((l) => {
      const u = tokensOf.get(l);
      return !!u && roleFits(u.role, c) && !deniedOn(l, c.repos) && u.tiers.some((t) => t === null || (c.tier === undefined ? t.size > 0 : t.has(c.tier)));
    })),
  };
}

/**
 * Whether a queued call is held for an owner other than `login` (null: anyone): within STARTED_HOLD_MS of its queueing, an
 * owner who may take it (canTake: a fresh, ready runner not cooling off that offers its tier, the role rules, write permission,
 * a credential other than the one whose model declined it; not a judging call on an item they authored). A call bound to a
 * user is never one of these. A runner's harness, effort and time limit are known only at its claim: a call none of the
 * owner's runners will lease for those is free once the hold ends.
 */
export function heldForOwner(s: StartedCalls, c: HeldCall, login: string | null, nowMs: number): boolean {
  return heldFor(s, c, login, nowMs) !== null;
}

type HeldCall = { forLogin: string | null; refs: readonly ItemRef[]; repos: readonly string[]; prompt_id: string; step: string; tier: Tier; authors: ReadonlySet<string>; refusedToken: number | null; since: number };

/** The owner (lowercase login) a queued call is held for, as heldForOwner decides it; null when it is held for none. */
export function heldFor(s: StartedCalls, c: HeldCall, login: string | null, nowMs: number): string | null {
  if (c.forLogin !== null || c.since < nowMs - STARTED_HOLD_MS) return null;
  const self = login?.toLowerCase() ?? null;
  const judging = judges(c.prompt_id);
  for (const o of s.owners(c.refs)) if (o !== self && !(judging && c.authors.has(o)) && s.canTake(o, c)) return o;
  return null;
}

// The reads of the idle-while-waiting check (src/sched/idle.ts), made by the runner leader with each `scale` reading: the
// Task Runners and the model queue as the room reads them (src/remote/room.ts), the build environments, the rows of
// src/data/sched, the wait-park grace, and only when a request waits on them the claim's workspace count and the GitHub write
// budgets. Task admission is the runner's own start pass's (src/runner/admission.ts admissionIdle). A part that fails is named
// in `errors`; the others are still read.
import type { Db } from "../db/index.ts";
import type { Requires } from "../../web/src/api/types.ts";
import { loadEnvs, WARM_STEP, type EnvRecord } from "../data/build/index.ts";
import { loadPaceRooms, readConfig, SETTINGS } from "../data/control/index.ts";
import { loadIdleRows, type IdleRows } from "../data/sched/index.ts";
import { satisfies } from "../build/choose.ts";
import { envSettings } from "../build/envs.ts";
import { gib } from "../build/sizing.ts";
import { pacedResultOf } from "../effects/paced.ts";
import { workspacePool } from "../item/facts.ts";
import { CALLER_STALE_MS, roomState } from "../remote/room.ts";
import { freeTakerTestIn, takerTestIn } from "../remote/takers.ts";
import { freeSlotsOf, isActive, takersIn } from "../remote/view.ts";
import {
  entryOf, heldOf, heldWorkspaces, HELD_POD_MS, HELD_ROUTE_MS, IDLE_WAIT_MS, withSince, workspaceEntry,
  type IdleReading, type IdleRequest, type Resource, type WorkspaceEnv,
} from "./idle.ts";

/** The queued build tasks read in claim order, for their rules; more wait uncounted. */
const BUILD_HEAD = 200;

/** Task admission's part, from the runner's last start pass. */
export type AdmissionIdle = { free: number; requests: IdleRequest[] };

export async function readIdle(db: Db, o: { nowMs: number; prev: IdleReading | null; admission?: AdmissionIdle | null }): Promise<IdleReading> {
  const nowMs = o.nowMs, at = new Date(nowMs).toISOString();
  const out: IdleReading = { idle: {}, held: {} };
  const fail = (k: Resource, e: unknown): void => { (out.errors ??= {})[k] = ((e as Error)?.message ?? String(e)).slice(0, 200); };
  const [rows, envs, cfg, room] = await Promise.allSettled([
    loadIdleRows(db, { waitedBefore: new Date(nowMs - IDLE_WAIT_MS).toISOString(), pendingBefore: new Date(nowMs - HELD_POD_MS).toISOString(), head: BUILD_HEAD }),
    loadEnvs(db, { nowMs }),
    readConfig(db, [SETTINGS.workspaceWaitParkGraceSec.name]),
    roomState(db, nowMs),
  ]);
  const r = rows.status === "fulfilled" ? rows.value : null;
  const e = envs.status === "fulfilled" ? envs.value : null;
  if (!r || !e) {
    const why = rows.status === "rejected" ? rows.reason : envs.status === "rejected" ? envs.reason : null;
    for (const k of ["workspace", "build", "github"] as const) fail(k, why);
  }
  const claims = (r?.podWaits ?? []).filter((w) => w.ref.startsWith("workspace:") && !waitsOnWorkspace(w.detail));
  const session = e ? sessionEnv(e) : null;
  const claimRoom = session ? envSettings(session).workspaceSlots - (r?.workspaces ?? []).filter((w) => w.envId === session.id && w.state !== "parked").length : 0;

  // Task Runner slots: the queued calls whose caller still waits, but a conversation's own slot and the interactive lane's.
  if (room.status === "fulfilled") {
    const st = room.value, v = st.v, free = takersIn(v).filter((x) => isActive(x.row, v.now)).reduce((n, x) => n + freeSlotsOf(x.row), 0);
    const freeTaker = freeTakerTestIn(v), anyTaker = takerTestIn(v);
    const requests: IdleRequest[] = [], bound: number[] = [];
    for (const c of st.queue.all) {
      if (c.seen_at < nowMs - CALLER_STALE_MS || c.boundSlot || c.lane === "interactive") continue;
      const waitedMs = nowMs - (c.queuedSince ?? c.since);
      const picked = c.pickedBy !== null && c.pickUntil !== null && c.pickUntil > nowMs ? c.pickedBy : null;
      const call = { prompt_id: c.prompt_id, repos: c.repos, step: c.step, refs: c.refs, tier: c.tier, forLogin: picked ?? c.forLogin, refusedToken: c.refusedToken, fallbackLogin: c.fallbackLogin };
      if (c.forLogin) bound.push(waitedMs);
      if (free <= 0 || waitedMs <= IDLE_WAIT_MS) continue;
      const what = `${c.step} calls on ${c.repos.join(", ") || "no repo"}`;
      requests.push({
        waitedMs,
        rule: freeTaker(call) ? "a free Task Runner takes it and has not claimed it"
          : call.forLogin ? "bound to one person's Task Runner, which has no free slot"
          : anyTaker(call) ? `no free Task Runner takes ${what}` : `no Task Runner takes ${what}`,
      });
    }
    out.idle.inference = entryOf(free, requests);
    const h = heldOf(bound, HELD_ROUTE_MS, "calls bound to one person's Task Runner and not leased");
    if (h) out.held.inference = h;
    // Claims that wait for a workspace slot while runner slots are free: the acquire order, not an idle pool.
    const waited = claims.map((c) => nowMs - Date.parse(c.since)).filter((ms) => ms > IDLE_WAIT_MS);
    if (free > 0 && claimRoom <= 0 && waited.length) out.order = { waiting: waited.length, oldestMs: Math.max(...waited), rule: `claims wait for a workspace slot while ${free} Task Runner slots are free` };
  } else fail("inference", room.reason);

  if (r && e) {
    try {
      const wsEnvs: WorkspaceEnv[] = e.filter((x) => x.kind === "kubernetes" && !envSettings(x).warmWriter && envSettings(x).workspaceSlots > 0)
        .map((x) => ({ id: x.id, enabled: x.enabled, slots: envSettings(x).workspaceSlots, health: x.health?.state === "fail" ? x.health.text : null }));
      const claimActive = session && claimRoom > 0 && claims.length ? (await workspacePool(db, e.filter((x) => x.enabled))).active : null;
      out.idle.workspace = workspaceEntry({ nowMs, envs: wsEnvs, rows: r.workspaces, session: session?.id ?? null, claims, claimActive });
      const grace = cfg.status === "fulfilled" ? cfg.value.workspaceWaitParkGraceSec * 1000 : 60_000;
      const h = heldWorkspaces(r.workspaces, nowMs, grace);
      if (h) out.held.workspace = h;
    } catch (err) { fail("workspace", err); }
    try {
      out.idle.build = buildEntry(nowMs, e, r.build);
      const h = heldOf(r.pendingPods.map((p) => nowMs - Date.parse(p.createdAt)), HELD_POD_MS, "build pods with no container started");
      if (h) out.held.build = h;
    } catch (err) { fail("build", err); }
    try {
      out.idle.github = await githubEntry(db, nowMs, r.paced);
    } catch (err) { fail("github", err); }
  }
  if (o.admission) out.idle.admission = entryOf(o.admission.free, o.admission.requests);
  return withSince(out, o.prev, at);
}

/** A pod wait whose workspace exists (it waits for it to get ready) or whose environment is unhealthy: not a wait for a slot. */
function waitsOnWorkspace(detail: string | null): boolean {
  try {
    const d = JSON.parse(detail ?? "{}") as { workspaceId?: unknown; unhealthy?: unknown };
    return d.workspaceId != null || d.unhealthy != null;
  } catch { return false; }
}

/** The one environment item sessions run in (src/item/facts.ts sessionEnvs), or null when not exactly one. */
function sessionEnv(envs: readonly EnvRecord[]): EnvRecord | null {
  const s = envs.filter((x) => x.enabled && x.kind === "kubernetes" && !x.confidential && !envSettings(x).warmWriter);
  return s.length === 1 ? s[0]! : null;
}

/**
 * Build pods: each environment's free slots (its slots, under cluster capacity the ones that fit, less its claimed and running
 * tasks), and where the head of the queue did not fit, the default-size pods that would (the launcher's EnvHeadWait). A queued
 * task counts against the environments that may run it (requirements, warm producer or not); the confidential and switch rules
 * of the claim (src/build/choose.ts) are not applied.
 */
function buildEntry(nowMs: number, envs: readonly EnvRecord[], queue: IdleRows["build"]): ReturnType<typeof entryOf> {
  const usable = envs.filter((x) => x.enabled && x.online && !x.pausedReason && x.capabilities).map((x) => ({
    x, room: x.slots - x.running, warm: x.kind === "kubernetes" && envSettings(x).warmWriter, head: x.health?.headWait ?? null,
  }));
  const free = usable.reduce((n, u) => n + Math.max(0, u.room) + (u.room <= 0 && u.head ? u.head.fits : 0), 0);
  const requests = queue.head.map((t, i): IdleRequest => {
    let req: Requires = {};
    try { req = JSON.parse(t.requires) as Requires; } catch { /* runs anywhere */ }
    const fit = usable.filter((u) => satisfies(u.x.capabilities!, req) && u.warm === (t.step === WARM_STEP));
    const open = fit.find((u) => u.room > 0);
    const behind = fit.find((u) => u.room <= 0 && u.head && u.head.fits > 0);
    return {
      waitedMs: nowMs - Date.parse(t.queuedAt),
      rule: open ? (open.x.health?.state === "fail" ? `pod launcher: ${open.x.health.text.slice(0, 100)}` : "queued and not claimed by the launcher")
        : behind && i > 0 ? `the head of the build queue does not fit (needs ${Math.round(behind.head!.cpuM / 100) / 10} CPU, ${gib(behind.head!.memBytes)}) while ${behind.head!.fits} default-size pods would`
        : !fit.length ? "no build environment meets its requirements" : "no build environment with a free slot meets its requirements",
    };
  });
  return entryOf(free, requests);
}

/**
 * The GitHub write budget: pending effects a budget held back (src/effects/paced.ts), each against its key's room now. A held
 * write's wait counts from when it was due again (its next try), so only a write past its retry time while the budget has room
 * counts. GitHub's own rate limit has no room to read and is left out.
 */
async function githubEntry(db: Db, nowMs: number, paced: IdleRows["paced"]): Promise<ReturnType<typeof entryOf>> {
  const held = paced.flatMap((p) => {
    let ref: string | undefined;
    try { ref = pacedResultOf(JSON.parse(p.result ?? "null"))?.ref; } catch { /* not a paced result */ }
    const m = ref ? /^budget:(.+?) on (.+)$/.exec(ref) : null;
    if (!m) return [];
    return [{ key: { identity: m[1]!, owner: m[2] === "all owners" ? "" : m[2]! }, text: ref!.slice("budget:".length), waitedMs: nowMs - Math.max(Date.parse(p.createdAt), Date.parse(p.nextAt)) }];
  });
  const due = held.filter((h) => h.waitedMs > IDLE_WAIT_MS);
  if (!due.length) return entryOf(0, []);
  const rooms = await loadPaceRooms(db, due.map((h) => h.key), nowMs);
  const room = (h: (typeof held)[number]): number => rooms.get(`${h.key.identity}\t${h.key.owner}`) ?? 0;
  const free = [...new Set(due.map((h) => `${h.key.identity}\t${h.key.owner}`))].reduce((n, k) => n + (rooms.get(k) ?? 0), 0);
  return entryOf(free, due.map((h) => ({ waitedMs: h.waitedMs, rule: room(h) > 0 ? `due and not sent while the budget for ${h.text} has room` : null })));
}

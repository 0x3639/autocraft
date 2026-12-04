// A session's heavy shell commands (workspace-cpu.ts isHeavyCommand) run in build pods of their own, so the workspace pod keeps
// its idle size for its whole life. The build pod (workspace-pods.ts workspaceBuildPodSpec) mounts the workspace's volume at
// the workspace's paths, on the workspace's node (the volume is local-path), and runs the command through the helper as
// `ws run <n> ... --build-pod`: the call's files (start, log, exit) are on the volume, so the workspace pod's helper reads the
// command's status and output exactly as for a command of its own, and the session's tool result is the same. The pod
// requests the repository's build size (buildSize) and ends when the command does.
//
// A command waits for its pod while the node has no room: the scheduler places it when room frees, and the wait is named in
// the call's progress and in its result ("waiting for build room on <node>"); no limit of the job's fails it. One workspace
// runs one build pod at a time: a heavy command waits for the workspace's other one to end. A command that starts an app or a
// server (`cargo run`) stays in the workspace pod, raised in place as before (workspace-cpu.ts), since the session reaches what
// it starts from the workspace: windows on its display, ports on its localhost. So does every heavy command while the setting
// workspace_build_pods is off.
//
// Placement on another node from a snapshot of the tree (a temporary commit checked out over that node's warm cache) is not
// here: startBuildPod is where it would choose the node.
import type { Db } from "../db/index.ts";
import { envVar } from "../env.ts";
import { loadEnvs } from "../data/build/index.ts";
import type { RepoSizing } from "../data/build/index.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";
import { effect } from "../db/effects.ts";
import { envSettings } from "./envs.ts";
import { KubeError, type KPod, type KubeApi } from "./kube-api.ts";
import { PULL_LIMIT_MS, PULL_REASONS, quantity, stepMemory, type KubeSettings } from "./pods.ts";
import { repoSizing } from "./sizing.ts";
import { WS_POD_PATH } from "./workspace.ts";
import { heavyCpuM, isHeavyCommand } from "./workspace-cpu.ts";
import { ciLayoutOf, workspaceImages } from "./workspace-launch.ts";
import { BUILD_CALL_LABEL, BUILD_CONTAINER, buildPodName, buildSelector, workspaceBuildPodSpec, type BuildPodSize } from "./workspace-pods.ts";
import { cleanOutput, execHelper, getWorkspace, splitHeader, type WsRaw } from "./workspaces.ts";

const POLL_MS = 2000;

const STARTS_APP = /\bcargo(?:\s+(?:\+\S+|-\S+))*\s+(?:run|r)\b/;

/** Whether a shell command runs in a build pod: a heavy one that does not start an app or a server the session reaches from the workspace. */
export const runsInBuildPod = (command: string): boolean => isHeavyCommand(command) && !STARTS_APP.test(command);

/** Whether heavy commands run in build pods now (the setting workspace_build_pods). */
export async function buildPodsOn(db: Db): Promise<boolean> {
  return (await readConfig(db, [SETTINGS.workspaceBuildPods.name])).workspaceBuildPods;
}

/**
 * A build pod's size from the repository's measured builds: the CPU request is heavyCpuM (its largest measured step, at least
 * the environment's step cpuRequest), the limit twice that, at most the environment's cpuLimit; the memory request is the
 * repository's step memory and the limit the larger of its step limit and the workspace's memory limit, so a command has at
 * least the room it had in the workspace. Jobs and test threads: the request's cores.
 */
export function buildSize(s: KubeSettings, sizing: Pick<RepoSizing, "cpu" | "memory">): BuildPodSize {
  const cpuM = heavyCpuM(s, sizing.cpu);
  const cpuLimitM = Math.max(cpuM, Math.min(2 * cpuM, Math.ceil(quantity(s.cpuLimit) * 1000)));
  const mem = stepMemory(s, sizing.memory ?? { requestBytes: quantity(s.memoryRequest), limitBytes: quantity(s.memoryLimit) });
  const limit = Math.max(quantity(mem.limit), quantity(s.workspaceMemoryLimit), quantity(mem.request));
  return { cpuM, cpuLimitM, memoryRequest: mem.request, memoryLimit: String(Math.ceil(limit)), threads: Math.max(1, Math.ceil(cpuM / 1000)) };
}

export type BuildIo = { db: Db; api: KubeApi; workspaceId: number };
/** Called with what a command waits for, each time the job looks; the caller records it (the call's progress). */
export type OnWait = (why: string) => Promise<void>;
/** A failure before the command ran: `infra` when AutoCraft's systems failed, not the session's command. */
export type BuildFailure = { text: string; isError: true; infra?: true };

const failed = (text: string, infra = true): BuildFailure => ({ text: `failed: ${text}`, isError: true, ...(infra && { infra: true as const }) });
const errText = (e: unknown): string => cleanOutput(Buffer.from(e instanceof Error ? e.message : String(e))).slice(0, 300);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const live = (p: KPod): boolean => !p.metadata.deletionTimestamp && p.status?.phase !== "Succeeded" && p.status?.phase !== "Failed";

/** The namespace of workspace `id`'s environment, its row, and the build pod of call `n`, or null. */
async function where(io: BuildIo) {
  const w = await getWorkspace(io.db, io.workspaceId);
  if (!w) return null;
  const s = envSettings((await loadEnvs(io.db, { ids: [w.env_id] }))[0] ?? { settings: null });
  return { w, s, ns: s.namespace };
}

/** The build pod of call `n` of the workspace, or null (none, or one being deleted). */
export async function buildPodOf(io: BuildIo, n: number): Promise<{ ns: string; pod: KPod; node: string | null } | null> {
  const at = await where(io);
  if (!at) return null;
  const pod = (await io.api.listPods(at.ns, buildSelector(io.workspaceId, n))).find((p) => !p.metadata.deletionTimestamp);
  return pod ? { ns: at.ns, pod, node: pod.spec?.nodeName ?? at.w.node } : null;
}

/** What a build pod that has not started its command waits for, or null once its main container runs or it ended. */
export function buildWait(p: KPod, node: string | null): string | null {
  if (p.status?.phase !== "Pending") return null;
  const sched = p.status.conditions?.find((c) => c.type === "PodScheduled");
  if (!p.spec?.nodeName && sched?.status !== "True") {
    const why = sched?.message ? ` (${cleanOutput(Buffer.from(sched.message)).slice(0, 200)})` : "";
    return `waiting for build room on ${node ?? "the workspace's node"}${why}`;
  }
  return `the build pod is starting on ${p.spec?.nodeName ?? node ?? "the workspace's node"}`;
}

// One heavy command of a workspace at a time in this process; the cluster check in startBuildPod covers other processes.
const lanes = new Map<number, Promise<unknown>>();
async function inLane<T>(id: number, f: () => Promise<T>): Promise<T> {
  const prev = lanes.get(id) ?? Promise.resolve();
  const mine = prev.catch(() => {}).then(f);
  lanes.set(id, mine);
  try {
    return await mine;
  } finally {
    if (lanes.get(id) === mine) lanes.delete(id);
  }
}

/** A heavy shell command: call number, limit, working directory, command text and stdin, as the shell tool got them. */
export type BuildCommand = { n: number; limitSec: number; cwd: string; command: string; stdin?: string };

/** A wait handed back at its bound: what it waits for, and for a busy workspace the call numbers of the build commands it waits behind. */
export type Bounded = { bound: string; behind?: number[] };

/**
 * Starts the build pod of command `c` (or finds the one a job that restarted made). Waits first, naming the wait, while
 * another build pod of the workspace has not ended; at `until` (ms) that wait ends without a pod (Bounded). Returns once the
 * pod exists; awaitBuildStart waits for it to run.
 */
export async function startBuildPod(io: BuildIo, c: BuildCommand, onWait: OnWait, until = Infinity): Promise<{ ns: string; name: string } | BuildFailure | Bounded> {
  const at = await where(io);
  if (!at) return failed(`there is no workspace ${io.workspaceId}`);
  const { w, s, ns } = at;
  if (w.state !== "ready" || !w.pod || !w.pvc) return failed(`the workspace is ${w.state}`);
  const images = workspaceImages(s, envVar("IMAGE") ?? null, w.toolchain);
  if (typeof images === "string") return failed(images);
  const name = buildPodName(w.pod, c.n);
  const size = buildSize(s, await repoSizing(io.db, w.repo));
  return await inLane(w.id, async () => {
    for (;;) {
      const pods = await io.api.listPods(ns, buildSelector(w.id));
      if (pods.some((p) => p.metadata.name === name && !p.metadata.deletionTimestamp)) return { ns, name };
      const others = pods.filter((p) => live(p) && p.metadata.name !== name);
      if (!others.length) break;
      const why = "waiting for the workspace's other build command to end";
      if (Date.now() >= until) return { bound: why, behind: others.map((p) => Number(p.metadata.labels?.[BUILD_CALL_LABEL])).filter((x) => x > 0) };
      await onWait(why);
      const cur = await getWorkspace(io.db, w.id);
      if (cur?.state !== "ready" || cur.pod !== w.pod) return failed(`the workspace was ${cur?.state ?? "removed"} while the command waited`);
      await pause(POLL_MS);
    }
    let stdinFile: string | null = null;
    if (c.stdin !== undefined) {
      stdinFile = `/work/.ws/tmp/build-${c.n}.in`;
      const put = await execHelper(io.db, io.api, w.id, ["put", stdinFile], { stdin: Buffer.from(c.stdin), maxOut: 64 * 1024, timeoutMs: 60_000 });
      if (put.header?.kind !== "ok") return failed(`the command's stdin could not be written for its build pod: ${put.header?.kind === "error" ? put.header.message : put.error ?? "no answer"}`);
    }
    const ci = ciLayoutOf(w) ?? undefined;
    effect("build-launch");
    try {
      await io.api.createPod(ns, workspaceBuildPodSpec({ s, envId: w.env_id, id: w.id, ...images, toolchain: w.toolchain, name, pvc: w.pvc!, ...(ci ? { ci } : {}), ...c, stdinFile, size }));
    } catch (e) {
      if (!(e instanceof KubeError && e.status === 409)) return failed(`the build pod could not be started: ${errText(e)}`);
    }
    return { ns, name };
  });
}

/**
 * Waits until build pod `name` runs its command (or ended), naming each wait through `onWait`. No limit of its own: a pod the
 * node has no room for waits until the scheduler places it. Fails when the pod is gone, its image cannot be pulled, or the
 * workspace left the pod the build pod was made for. `waitedMs`: how long it waited, 0 when it was already running. At `until`
 * (ms) a pod still waiting is left to start on its own and the wait is handed back (Bounded).
 */
export async function awaitBuildStart(io: BuildIo, n: number, onWait: OnWait, until = Infinity, now: () => number = Date.now): Promise<{ waitedMs: number; lastWait: string | null } | BuildFailure | Bounded> {
  const from = now();
  let lastWait: string | null = null;
  let readFailing: number | null = null;
  for (;;) {
    let found: Awaited<ReturnType<typeof buildPodOf>>;
    try {
      found = await buildPodOf(io, n);
      readFailing = null;
    } catch (e) {
      // A failed read (the API server busy or restarting) is read again; ten minutes of failures end the wait.
      readFailing ??= now();
      if (now() - readFailing > 10 * 60_000) return failed(`the build pod could not be read: ${errText(e)}`);
      await pause(POLL_MS);
      continue;
    }
    if (!found) return failed("the build pod is gone before the command started (the workspace was parked or ended, or the pod was deleted)");
    const why = buildWait(found.pod, found.node);
    if (why === null) return { waitedMs: lastWait === null ? 0 : now() - from, lastWait };
    const pull = [...(found.pod.status?.initContainerStatuses ?? []), ...(found.pod.status?.containerStatuses ?? [])].find((x) => PULL_REASONS.has(x.state?.waiting?.reason ?? ""));
    const startedAt = Date.parse(found.pod.status?.startTime ?? "");
    if (pull && Number.isFinite(startedAt) && now() - startedAt > PULL_LIMIT_MS) {
      await io.api.deletePod(found.ns, found.pod.metadata.name).catch(() => {});
      return failed(`the build pod's container ${pull.name} could not start: ${pull.state!.waiting!.reason}`);
    }
    lastWait = why;
    if (now() >= until) return { bound: why };
    await onWait(why);
    const w = await getWorkspace(io.db, io.workspaceId);
    if (w?.state !== "ready" || !w.pod || !found.pod.metadata.name.startsWith(`${w.pod}-build-`)) {
      await io.api.deletePod(found.ns, found.pod.metadata.name).catch(() => {});
      return failed(`the workspace was ${w?.state ?? "removed"} while the command waited for its build pod`);
    }
    await pause(POLL_MS);
  }
}

/** Why build pod `p` ended or is ending, for a command it did not finish. */
export const buildEnd = (p: KPod | undefined): string =>
  !p ? "the build pod is gone" : p.status?.reason === "DeadlineExceeded" ? "the build pod passed its deadline"
    : p.status?.reason === "Evicted" ? `the build pod was evicted${p.status.message ? ` (${cleanOutput(Buffer.from(p.status.message)).slice(0, 200)})` : ""}`
      : [...(p.status?.containerStatuses ?? [])].some((s) => s.state?.terminated?.reason === "OOMKilled") ? "the build pod ran out of memory (OOMKilled)"
        : p.metadata.deletionTimestamp ? "the build pod was deleted" : `the build pod ended (${p.status?.phase ?? "unknown"})`;

/**
 * Stops the command of call `n` in its build pod: `ws kill` there when the pod runs, the pod deleted while it waits (the
 * command never started: a killed status with no output). Null when the call has no live build pod; the caller kills in the
 * workspace pod, whose helper marks a call of a gone build pod ended without signalling anything.
 */
export async function killInBuildPod(io: BuildIo, n: number): Promise<WsRaw | null> {
  const found = await buildPodOf(io, n);
  if (!found || !live(found.pod)) return null;
  if (found.pod.status?.phase === "Pending") {
    await io.api.deletePod(found.ns, found.pod.metadata.name);
    return { header: { kind: "status", state: "killed", exit: null, ms: 0, bytes: 0 }, body: Buffer.from("[killed while it waited for its build pod; it never started]\n"), stderr: "", truncated: false };
  }
  try {
    const r = await io.api.exec(found.ns, found.pod.metadata.name, BUILD_CONTAINER, [WS_POD_PATH, "kill", String(n)], { maxOut: 64 * 1024, timeoutMs: 30_000 });
    return { ...splitHeader(r.stdout), stderr: cleanOutput(r.stderr).slice(0, 8192), truncated: r.truncated, ...(r.error !== undefined ? { error: r.error } : {}) };
  } catch {
    // A pod that ended between the read and the exec: the command ended with it.
    await io.api.deletePod(found.ns, found.pod.metadata.name).catch(() => {});
    return null;
  }
}

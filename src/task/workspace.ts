// The workspace of an item session (design 3.1): a restricted pod (src/build) at the seed, the inputs as files below /work,
// and the change read back by the harness as a diff and made into a commit in AutoCraft's own clone. The pod holds no token
// and no network but the crate mirror; nothing in it is trusted, so every path of the diff is checked again by the gate.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../db/index.ts";
import { assertFence } from "../db/fence.ts";
import { addWorkspaceCalls, loadEnvs, markCalls } from "../data/build/index.ts";
import type { WorkspaceRow } from "../data/build/index.ts";
import { updateSession } from "../data/task/sessions.ts";
import { envSettings, listEnvs } from "../build/envs.ts";
import { guardedApi, inClusterApi, type KubeApi } from "../build/kube-api.ts";
import { FETCH_CALL_MS, fetchDependencies } from "../build/workspace-fetch.ts";
import { cargoLocksDiffer, READY_LIMIT_MS, SEED_LIMIT_MS, sourceArchive } from "../build/workspace-launch.ts";
import {
  CALL_GRACE_MS, createWorkspace, describeHeader, endWorkspace, execWs, getWorkspace, LIVE_STATES, MAX_CALL_OUTPUT, reseedWorkspace, RESUME_TRIES, resumeWorkspace,
  type WorkspaceStateName,
} from "../build/workspaces.ts";
import { InfraError } from "../effects/infra.ts";
import { exec, fixupDir, Git } from "../fixup/git.ts";
import { commitIdentity } from "../github/identity.ts";
import { pipelineAccount } from "../github/pipeline-account.ts";
import { workspaceDiff } from "../implement/diff.ts";
import { ownerOf } from "../owners.ts";
import type { GateInput, ItemSession, SessionInput } from "./contract.ts";

export type Seed = { at: "head" | "merge-commit" | "default-head"; ref: string | null };
/** A ready workspace: its id (workspaces.id as text), its repo, and the commit its tree was seeded at. */
export type WorkspaceRef = { id: string; repo: string; head: string };
/** A file the harness writes into the pod for the session (a CI log, the PR diff). */
export type InputFile = { path: string; text: string };
/** The dependency fetch at seed: none needed, needed but no crate mirror, or its outcome. */
export type DependencyFetch = { state: "unchanged" } | { state: "no-mirror" } | { state: "fetched" | "failed"; text: string };
/** What the workspace calls need: the cluster, a log, and a clock for the ready wait. */
export type WorkspaceEnv = { db: Db; api: KubeApi; log: (line: string) => void; now?: () => number; pollMs?: number };

/** workspaces.owner of an item session's workspaces. */
export const ITEM_SESSION_WORKSPACE_OWNER = "item session";
/** A session's pod lives this long from its start; the sweep ends sessions of closed items sooner. */
export const SESSION_WORKSPACE_DEADLINE_SEC = 24 * 3600;
/** Where the harness places the session's inputs: below /work, outside /work/src, so they are never part of the diff. */
export const INPUT_DIR = "/work/inputs";
const SRC = "/work/src";
const SHA = /^[0-9a-f]{40}$/;
const short = (s: string) => s.slice(0, 8);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The cluster API, guarded by the database fence; a box that is not in the cluster has none (infra, layer cluster). */
export function clusterApi(db: Db): KubeApi {
  const api = inClusterApi();
  if (!api) throw new InfraError("cluster", "this process is not in the cluster, so it cannot reach a workspace");
  return guardedApi(api, () => assertFence(db));
}

/**
 * The environment item sessions run in: the one enabled kubernetes environment that is neither a warm producer nor confidential
 * (contributor code never runs where private security fixes do). None, or more than one: infra, layer workspace.
 */
export async function sessionEnv(db: Db): Promise<string> {
  const k = (await listEnvs(db)).filter((e) => e.kind === "kubernetes" && e.enabled && !e.confidential && !e.settings?.warmWriter);
  if (k.length !== 1) throw new InfraError("workspace", k.length ? `${k.length} kubernetes environments are enabled; item sessions need exactly one` : "no kubernetes environment is enabled");
  return k[0]!.id;
}

/**
 * A workspace ready at `seed.ref` for the session, recorded on the session as its workspace and head. The session's live one is
 * resumed when parked and reseeded at the seed, so every task starts from a clean tree (follow-up turns of a task keep theirs,
 * as they call this once); a lost one, or one whose reseed failed, is ended and made again once. A workspace that does not get
 * ready within the ready limit, or fails, is an infra failure of layer workspace.
 */
export async function workspaceFor(db: Db, session: ItemSession, seed: Seed, env?: WorkspaceEnv): Promise<WorkspaceRef> {
  const at = seed.ref;
  if (!at || !SHA.test(at)) throw new Error(`item session ${session.id}: the seed is not a commit (${seed.at} ${at ?? "none"})`);
  const e = env ?? { db, api: clusterApi(db), log: () => {} };
  const now = e.now ?? Date.now;
  const repo = session.item.repo;
  let made = false;
  const make = async (why: string | null): Promise<number> => {
    if (session.workspaceId !== null) await endWorkspace(db, Number(session.workspaceId), now());
    const envId = await sessionEnv(db);
    const id = await db.write(async () => {
      const w = await createWorkspace(db, { repo, baseSha: at, envId, limits: { deadlineSec: SESSION_WORKSPACE_DEADLINE_SEC }, owner: `${ITEM_SESSION_WORKSPACE_OWNER} ${session.id}` }, now());
      if (await updateSession(db, session.id, { workspaceId: String(w), head: at })) return w;
      await endWorkspace(db, w, now());
      throw new Error(`item session ${session.id} ended meanwhile`);
    });
    session.workspaceId = String(id);
    session.head = at;
    made = true;
    e.log(`item session ${session.id}: workspace ${id} requested on ${envId} at ${short(at)}${why ? ` (${why})` : ""}`);
    return id;
  };

  const cur = session.workspaceId !== null ? await getWorkspace(db, Number(session.workspaceId)) : undefined;
  const usable = !!cur && cur.repo === repo && LIVE_STATES.includes(cur.state as WorkspaceStateName) && !(cur.state === "parked" && cur.resume_tries >= RESUME_TRIES);
  let id = usable ? cur!.id : await make(cur ? `workspace ${cur.id} was ${cur.state}` : null);
  for (;;) {
    const ready = await readyRow(e, id);
    if ("lost" in ready) {
      if (made) throw new InfraError("workspace", ready.lost);
      id = await make(ready.lost);
      continue;
    }
    if (made) {
      await fetchIfNeeded(e, ready, at);
      break;
    }
    let r: Awaited<ReturnType<typeof reseedWorkspace>>;
    try {
      r = await reseedWorkspace(db, e.api, id, at, await sourceArchive(repo, at), SEED_LIMIT_MS, now);
    } catch (err) {
      r = { ok: false, outdated: false, reason: `ws reseed: ${(err as Error).message}` };
    }
    if (!r.ok) {
      id = await make(r.outdated ? `workspace ${id}'s helper cannot reseed (an older image)` : r.reason);
      continue;
    }
    if (!await updateSession(db, session.id, { workspaceId: String(id), head: at })) throw new Error(`item session ${session.id} ended meanwhile`);
    session.head = at;
    e.log(`item session ${session.id}: workspace ${id} reseeded at ${short(at)}`);
    await fetchIfNeeded(e, { ...ready, base_sha: at }, at);
    break;
  }
  return { id: String(id), repo, head: at };
}

/** The ready row of workspace `id`, resuming it when parked; `lost` when it will not be ready in time. */
async function readyRow(e: WorkspaceEnv, id: number): Promise<WorkspaceRow | { lost: string }> {
  const now = e.now ?? Date.now;
  const until = now() + READY_LIMIT_MS;
  for (;;) {
    const w = await getWorkspace(e.db, id);
    if (!w) return { lost: `workspace ${id} is gone` };
    if (w.state === "ready") return w;
    if (w.state === "parked" && !await resumeWorkspace(e.db, id, now())) return { lost: `workspace ${id} is parked and could not be resumed${w.error ? `: ${w.error}` : ""}` };
    if (!LIVE_STATES.includes(w.state as WorkspaceStateName)) return { lost: `workspace ${id} is ${w.state}${w.error ? `: ${w.error}` : ""}` };
    if (now() > until) return { lost: `workspace ${id} was not ready within ${Math.round(READY_LIMIT_MS / 60_000)} min (still ${w.state})` };
    await sleep(e.pollMs ?? 3000);
  }
}

/**
 * Fetches the dependencies of a tree that changed when its Cargo.lock files differ from those of the warm version the target came
 * from (with no warm version, whenever it has any), through the environment's crate mirror. A fetch that fails does not fail the
 * task: the session is told, and the gate's lint task, which can fetch, stays the check.
 */
export async function fetchIfNeeded(env: WorkspaceEnv, w: WorkspaceRow, at: string): Promise<DependencyFetch> {
  const db = env.db;
  const now = env.now ?? Date.now;
  if (!await cargoLocksDiffer(w.repo, w.warm_commit, at)) return { state: "unchanged" };
  const s = envSettings((await loadEnvs(db, { ids: [w.env_id] }))[0] ?? { settings: null });
  if (!s.crateMirror) return { state: "no-mirror" };
  const iso = () => new Date(now()).toISOString();
  const row = (await addWorkspaceCalls(db, [{
    workspace_id: w.id, n: null, tool: "seed", args: JSON.stringify({ fetch: SRC }), state: "running", result: null, created_at: iso(), started_at: iso(),
    deadline_at: new Date(now() + FETCH_CALL_MS + CALL_GRACE_MS).toISOString(), finished_at: null, run_id: null,
  }]))[0]!;
  const r = await fetchDependencies(db, env.api, w.id, row, SRC, { now });
  await markCalls(db, [{ id: row, set: { state: r.isError ? "failed" : "done", result: JSON.stringify({ output: r.text.slice(0, MAX_CALL_OUTPUT) }), finished_at: iso() } }]);
  env.log(`workspace ${w.id}: dependencies ${r.isError ? "not fetched" : "fetched"} at ${short(at)}`);
  return { state: r.isError ? "failed" : "fetched", text: r.text };
}

/** The pod path of the n-th CI log of a task: one file per failing check, so the session reads the whole log with its tools. */
export const ciLogPath = (n: number, check: string): string => `${INPUT_DIR}/ci/${n}-${check.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80)}.log`;
export const PR_DIFF_PATH = `${INPUT_DIR}/pr.diff`;

/**
 * Writes the inputs into the pod: the files `files` names (CI logs, the PR diff), below INPUT_DIR. A transport failure is infra
 * (layer pod); a refused write is infra too (layer workspace): the session cannot work without its inputs.
 */
export async function placeInputs(db: Db, ws: WorkspaceRef, input: SessionInput, files: InputFile[] = [], api?: KubeApi): Promise<void> {
  if (!files.length) return;
  const a = api ?? clusterApi(db);
  for (const f of files) {
    if (!f.path.startsWith(`${INPUT_DIR}/`)) throw new Error(`input ${f.path} is outside ${INPUT_DIR}`);
    const body = Buffer.from(f.text);
    const r = await execWs(db, a, Number(ws.id), ["put", f.path], { tool: "seed", args: { input: f.path, task: input.task.id, bytes: body.length }, stdin: body, timeoutMs: 120_000, touch: true });
    if (r.header?.kind !== "ok") throw new InfraError(r.transport ? "pod" : "workspace", `input ${f.path} could not be written: ${r.error ?? describeHeader(r.header)}`);
  }
}

type DiffEntry = GateInput["diff"][number];

/**
 * A git diff (`--binary`, renames off) split per file: each file's path, status, the mode the change gives it (none when it
 * keeps its mode or is deleted), whether it is binary or a symlink, and its section of the patch. Pure.
 */
export function splitDiff(diff: string): DiffEntry[] {
  const out: DiffEntry[] = [];
  const sections = diff.split(/^(?=diff --git )/m).filter((s) => s.startsWith("diff --git "));
  for (const patch of sections) {
    const head = patch.slice(0, patch.indexOf("\n") === -1 ? patch.length : patch.indexOf("\n"));
    const m = /^diff --git a\/(.+) b\/(.+)$/.exec(head);
    const path = m ? m[2]! : head.slice("diff --git ".length);
    const meta = patch.split("\n").slice(1, 8);
    const mode = (re: RegExp) => meta.map((l) => re.exec(l)?.[1]).find((x) => x !== undefined);
    const added = mode(/^new file mode (\d+)$/), deleted = mode(/^deleted file mode (\d+)$/), changed = mode(/^new mode (\d+)$/);
    // Only a mode the change gives the file: an added file's, or a changed one's (the gate refuses any but a new plain file).
    const fileMode = added ?? changed;
    const symlink = (added ?? changed ?? (deleted ? undefined : mode(/^index [0-9a-f]+\.\.[0-9a-f]+ (\d+)$/))) === "120000";
    const entry: DiffEntry = {
      path, status: added ? "added" : deleted ? "deleted" : "modified", patch,
      ...(fileMode && { mode: fileMode }),
      ...((/^GIT binary patch$/m.test(patch) || /^Binary files .* differ$/m.test(patch)) && { binary: true }),
      ...(symlink && { symlink: true }),
    };
    out.push(entry);
  }
  return out;
}

/**
 * The session's change, read from the pod by the harness (the session's claims about it count for nothing): the tree's diff
 * against the commit it was seeded at, untracked files included, made into a commit on `base` in AutoCraft's own clone with
 * `message` and AutoCraft's commit identity. Null when the tree holds no change. A diff that cannot be read is infra (layer pod
 * on a transport failure, else workspace); one that does not apply on `base` is an error of the change.
 */
export async function readChange(db: Db, ws: WorkspaceRef, base: string, message = "AutoCraft change", api?: KubeApi): Promise<{ commit: string; diff: GateInput["diff"] } | null> {
  const r = await workspaceDiff(db, api ?? clusterApi(db), Number(ws.id), Date.now, "item-session");
  if (!r.ok) throw r.infra ? new InfraError("pod", r.reason) : new InfraError("workspace", r.reason);
  if (!r.diff.trim()) return null;
  const commit = await commitOf(ws.repo, base, r.diff, message, await commitIdentity(db, ws.repo, () => pipelineAccount()));
  return { commit, diff: splitDiff(r.diff) };
}

/** Applies `diff` on `base` in a scratch index of AutoCraft's clone and commits the tree; the clone fetches `base` when it lacks it. */
async function commitOf(repo: string, base: string, diff: string, message: string, who: { name: string; email: string }): Promise<string> {
  const g = new Git(exec, fixupDir(), repo);
  await g.init();
  if ((await g.git(["cat-file", "-e", `${base}^{commit}`])).code !== 0) {
    try {
      await g.must(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", `https://github.com/${ownerOf(repo)}/${repo}.git`, `+${base}:refs/item-session/base`]);
    } catch (e) {
      throw new InfraError("github", (e as Error).message);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "item-session-"));
  try {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    await g.must(["read-tree", base], { env });
    await g.must(["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], { input: diff, env });
    const tree = (await g.must(["write-tree"], { env })).trim();
    return await g.commit(tree, base, message, who);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Ends the workspace; the launcher deletes its pod and volume. */
export async function releaseWorkspace(db: Db, ws: WorkspaceRef): Promise<void> {
  await endWorkspace(db, Number(ws.id));
}

/** The workspace pod seam: the real pods by default; a fake in the simulator and the session test. */
export type WorkspaceDeps = {
  workspaceFor(db: Db, session: ItemSession, seed: Seed): Promise<WorkspaceRef>;
  placeInputs(db: Db, ws: WorkspaceRef, input: SessionInput, files: InputFile[]): Promise<void>;
  readChange(db: Db, ws: WorkspaceRef, base: string, message: string): Promise<{ commit: string; diff: GateInput["diff"] } | null>;
  releaseWorkspace(db: Db, ws: WorkspaceRef): Promise<void>;
};
export const workspaceDeps: WorkspaceDeps = {
  workspaceFor: (db, s, seed) => workspaceFor(db, s, seed),
  placeInputs: (db, ws, input, files) => placeInputs(db, ws, input, files),
  readChange: (db, ws, base, message) => readChange(db, ws, base, message),
  releaseWorkspace,
};

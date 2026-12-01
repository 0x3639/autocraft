// What the builds and workspaces operators and maintainers run from their own agents read and write (src/build/mcp-builds.ts,
// src/build/agent-workspaces.ts): `build_tasks.started_by`, and the `workspace_calls` rows marked with `agent_login`.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { lastLogSteps } from "./rows.ts";
import { LIVE_STATES } from "./types.ts";
import type { TaskState, WorkspaceCallRow } from "./types.ts";

const OPEN_TASKS: TaskState[] = ["queued", "claimed", "running"];

/** The queued, claimed and running tasks of `step`. 1 statement. */
export async function countOpenStepTasks(db: Db, step: string): Promise<number> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("build_tasks").select((eb) => eb.fn.countAll<number>().as("n")).where("step", "=", step).where("state", "in", OPEN_TASKS));
  return Number(r!.n);
}

/** Records who started task `id`. Joins the caller's transaction. */
export async function saveTaskStartedBy(db: Db, id: number, by: string): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => await q.run(q.k.updateTable("build_tasks").set({ started_by: by }).where("id", "=", id)));
}

/** Who started task `id`; null for the pipeline's own tasks. 1 statement. */
export async function loadTaskStartedBy(db: Db, id: number): Promise<string | null> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("build_tasks").select("started_by").where("id", "=", id)))?.started_by ?? null;
}

/** The plan step the task's newest log chunk belongs to, or null. 1 statement. */
export async function loadLogStep(db: Db, id: number): Promise<string | null> {
  return (await lastLogSteps(db, [id])).get(id) ?? null;
}

/** 1 plus the queued tasks ahead of this one: those of a higher priority, or of its priority and a lower id. 1 statement. */
export async function loadQueuePosition(db: Db, t: { id: number; priority: number }): Promise<number> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("build_tasks").select((eb) => eb.fn.countAll<number>().as("n")).where("state", "=", "queued")
    .where((eb) => eb.or([eb("priority", ">", t.priority), eb.and([eb("priority", "=", t.priority), eb("id", "<", t.id)])])));
  return Number(r!.n) + 1;
}

/** Ids of `step`'s tasks in `repos`, newest first: only the queued and running ones with `open`, only one starter's with `startedBy`. 1 statement. */
export async function loadStartedTaskIds(db: Db, f: { step: string; repos: string[]; open: boolean; startedBy?: string; limit: number }): Promise<number[]> {
  if (!f.repos.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("build_tasks").select("id").where("step", "=", f.step).where(kx.inList(db, "repo", f.repos))
    .$if(f.open, (b) => b.where("state", "in", OPEN_TASKS)).$if(!!f.startedBy, (b) => b.where("started_by", "=", f.startedBy!))
    .orderBy("id", "desc").limit(f.limit));
  return rows.map((r) => Number(r.id));
}

/** Ids of the workspaces whose owner starts with `ownerPrefix`, newest first; `owner`, `envId`, `repos` and `live` narrow them. 1 statement. */
export async function loadOwnedWorkspaceIds(db: Db, f: { ownerPrefix: string; owner?: string; envId?: string; repos?: string[]; live?: boolean; limit?: number }): Promise<number[]> {
  if (f.repos && !f.repos.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspaces").select("id").where((eb) => kx.like(db, "owner", eb.val(`${kx.likeEscape(f.ownerPrefix)}%`), "\\"))
    .$if(f.owner !== undefined, (b) => b.where("owner", "=", f.owner!)).$if(f.envId !== undefined, (b) => b.where("env_id", "=", f.envId!))
    .$if(!!f.repos, (b) => b.where(kx.inList(db, "repo", f.repos!))).$if(!!f.live, (b) => b.where("state", "in", LIVE_STATES))
    .orderBy("id", "desc").$if(f.limit !== undefined, (b) => b.limit(f.limit!)));
  return rows.map((r) => Number(r.id));
}

/** The workspace's newest `limit` agent calls, newest first. 1 statement. */
export async function loadAgentCalls(db: Db, workspaceId: number, limit: number): Promise<Pick<WorkspaceCallRow, "id" | "tool" | "state" | "created_at" | "finished_at" | "result">[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls").select(["id", "tool", "state", "created_at", "finished_at", "result"])
    .where("workspace_id", "=", workspaceId).where("agent_login", "is not", null).orderBy("id", "desc").limit(limit));
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}

/** The queued agent calls of workspaces whose owner starts with `ownerPrefix`, oldest first. 1 statement. */
export async function loadQueuedAgentCalls(db: Db, ownerPrefix: string): Promise<Pick<WorkspaceCallRow, "id" | "workspace_id" | "tool" | "args">[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls as c").innerJoin("main.workspaces as w", "w.id", "c.workspace_id")
    // The state is a literal, not a parameter, so every plan can use the partial index of queued agent calls (src/db.ts).
    .select(["c.id", "c.workspace_id", "c.tool", "c.args"]).where("c.state", "=", kx.literal("queued")).where("c.agent_login", "is not", null)
    .where((eb) => kx.like(db, "w.owner", eb.val(`${kx.likeEscape(ownerPrefix)}%`), "\\")).orderBy("c.id"));
  return rows.map((r) => ({ ...r, id: Number(r.id), workspace_id: Number(r.workspace_id) }));
}

/** The agent calls still marked running, oldest first. 1 statement. */
export async function loadRunningAgentCalls(db: Db): Promise<Pick<WorkspaceCallRow, "id" | "workspace_id" | "tool" | "args" | "n">[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls").select(["id", "workspace_id", "tool", "args", "n"])
    .where("state", "=", "running").where("agent_login", "is not", null).orderBy("id"));
  return rows.map((r) => ({ ...r, id: Number(r.id), workspace_id: Number(r.workspace_id) }));
}

/** The calls of `tool` in the workspaces, oldest first. 1 statement. */
export async function loadCallsOfTool(db: Db, workspaceIds: number[], tool: string): Promise<Pick<WorkspaceCallRow, "workspace_id" | "state" | "result">[]> {
  if (!workspaceIds.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls").select(["workspace_id", "state", "result"]).where("tool", "=", tool)
    .where(kx.inList(db, "workspace_id", workspaceIds, "bigint")).orderBy("id"));
  return rows.map((r) => ({ ...r, workspace_id: Number(r.workspace_id) }));
}

/** Fails the workspace's queued agent calls with `result`; returns their ids. */
export async function refuseAgentCalls(db: Db, workspaceId: number, result: string): Promise<number[]> {
  const q = queryDb(db);
  const rows = await db.write(async () => await q.all(q.k.updateTable("main.workspace_calls").set({ state: "failed", result, finished_at: new Date().toISOString() })
    .where("workspace_id", "=", workspaceId).where("state", "=", "queued").where("agent_login", "is not", null).returning("id")));
  return rows.map((r) => Number(r.id));
}

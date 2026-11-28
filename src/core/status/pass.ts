// The planner pass's part of the item state machine: the executors and questions it reads beside the plan, the derived rows, and
// what they change in `item_status`. The pass writes the diff in the transaction of the plan cache.
import { askedLogins } from "../../workflow/asked.ts";
import { listWorkflows } from "../../data/workflow/index.ts";
import { diffItemStatus, loadItemStatus, type ItemStatusRow, type StatusDiff } from "../../data/planner/status.ts";
import type { Db } from "../../db/index.ts";
import { stepMaxMin } from "../../stages/registry.ts";
import { deriveAll, type Executors, type JobRef, type LaneMark, type StateInput } from "./derive.ts";

export type StatusPassInput = {
  inputs: readonly StateInput[];
  jobs: readonly JobRef[];
  kindsOfStep: Executors["kindsOfStep"]; stepsOfKind: Executors["stepsOfKind"];
  lanes?: ReadonlyMap<string, readonly LaneMark[]>;
  notes?: Readonly<Record<string, string>>;
  /** The stored rows, when the pass read them in its wave. */
  stored?: Map<string, ItemStatusRow>;
  nowMs: number;
};

const ref = (repo: string, number: number): string => `${repo}#${number}`;

/** Who each open question is asked of, and who held each held item, from the workflow rows; an implement workflow's also under its PR. 2 statements in one wave. */
export async function loadAskedHeld(db: Db, held: readonly { repo: string; number: number }[]): Promise<{ questions: Map<string, string[]>; holds: Map<string, { by: string | null; at: string | null }> }> {
  const [asking, stopped] = await db.together(() => Promise.all([
    listWorkflows(db, { states: ["recommending", "blocked"] }),
    held.length ? listWorkflows(db, { refs: [...held], states: ["stopped"] }) : Promise.resolve([]),
  ]));
  const questions = new Map<string, string[]>();
  for (const w of asking) {
    const to = askedLogins(w);
    questions.set(ref(w.repo, w.number), to);
    if (w.kind === "issue" && w.prNumber !== null) questions.set(ref(w.repo, w.prNumber), to);
  }
  const holds = new Map<string, { by: string | null; at: string | null }>();
  for (const w of stopped) holds.set(ref(w.repo, w.number), { by: w.stoppedBy, at: w.stoppedAt });
  return { questions, holds };
}

/** The pass's rows and what they change in the stored ones. */
export async function statusDiffOf(db: Db, p: StatusPassInput): Promise<{ rows: ItemStatusRow[]; diff: StatusDiff }> {
  const held = p.inputs.filter((i) => i.ended === "stopped").map((i) => ({ repo: i.repo, number: i.number }));
  const [stored, { questions, holds }] = await db.together(() => Promise.all([p.stored ? Promise.resolve(p.stored) : loadItemStatus(db), loadAskedHeld(db, held)]));
  const rows = deriveAll(p.inputs, {
    jobs: p.jobs, kindsOfStep: p.kindsOfStep, stepsOfKind: p.stepsOfKind, stepMaxMs: (s) => stepMaxMin(s) * 60_000,
    ...(p.lanes ? { lanes: p.lanes } : {}), ...(p.notes ? { notes: p.notes } : {}), questions, holds,
  }, stored, p.nowMs);
  return { rows, diff: diffItemStatus(rows, stored) };
}

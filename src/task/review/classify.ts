// Classes the blocking findings a post-merge review reported without a class, so the merged PR's follow-ups get the right
// treatment (src/effects/followups.ts, src/item/merge-breaker.ts): Jev reads the finding's text first; where Jev is unsure or
// unavailable, Haiku does, on the Task Runner of the person who approved the merged PR, else any runner. Runs at the end of
// the review's run, before the reducer reads its result. A finding neither could class stays without one: it pauses the
// repo's merges like a security finding, and the pause says that a person who has read it resumes them.
import { NoTakerError, WaitLimitError } from "../../agents/call.ts";
import { runModelStep, type ClaudeStep, type JevStep } from "../../agents/step.ts";
import { loadItems, refKey } from "../../data/mirror/index.ts";
import { loadItemRow } from "../../data/item/index.ts";
import type { Db } from "../../db/index.ts";
import { AUTO_RULE } from "../../item/contract.ts";
import { jevRequestOf } from "../../prompts/index.ts";
import type { Finding, FindingClass, RunEnd, Task } from "../contract.ts";
import { blockingState, jevBlocking, parseBlockingReply, type BlockingAsk, type BlockingRead } from "./blocking-ask.ts";

/** How long the Haiku call waits for a Task Runner to take it. */
const TAKE_WAIT_MS = 15_000;

/** The two readings; tests replace them. Each gives undefined when it could not decide. */
export type BlockingJudge = {
  jev: (db: Db, a: BlockingAsk) => Promise<FindingClass | null | undefined>;
  haiku: (db: Db, a: BlockingAsk, forLogin: string | null) => Promise<BlockingRead | undefined>;
};

const JEV_STEP: JevStep<BlockingAsk, FindingClass | null> = {
  provider: "jev", id: "postmerge.blocking.jev",
  request: (a) => ({ item: { ref: `${a.repo}#${a.number}` }, body: JSON.stringify({ ...jevRequestOf("postmerge.blocking.jev"), state: blockingState(a) }) }),
  parse: (answers, _a, ctx) => {
    const c = ctx.code === 0 ? jevBlocking(answers) : undefined;
    return c === undefined ? null : { value: c };
  },
};
const HAIKU_STEP: ClaudeStep<BlockingAsk, BlockingRead> = {
  provider: "claude", id: "postmerge.blocking.haiku",
  toPrompt: (a) => [a],
  parse: async (text) => {
    const b = parseBlockingReply(text);
    return b ? { value: b } : null;
  },
};

export const modelBlockingJudge: BlockingJudge = {
  jev: async (db, a) => {
    const r = await runModelStep(db, JEV_STEP, a);
    return r.ok ? r.value : undefined;
  },
  haiku: async (db, a, forLogin) => {
    if (forLogin) {
      // The approver's own Task Runner first; none that takes it in time leaves the call to any runner.
      const own = await runModelStep(db, HAIKU_STEP, a, { maxWaitMs: TAKE_WAIT_MS, forLogin }).catch((e: unknown) => {
        if (e instanceof NoTakerError || e instanceof WaitLimitError) return null;
        throw e;
      });
      if (own?.ok) return own.value;
    }
    const r = await runModelStep(db, HAIKU_STEP, a, { maxWaitMs: TAKE_WAIT_MS });
    return r.ok ? r.value : undefined;
  },
};

const errorText = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 200);

/** The finding with the class read (null: it does not block after all), or as it was when neither reading decided. */
async function classed(db: Db, f: Finding, ask: BlockingAsk, forLogin: string | null, judge: BlockingJudge): Promise<Finding> {
  try {
    const c = await judge.jev(db, ask);
    const read: BlockingRead | undefined = c !== undefined ? { class: c, why: "Classed by Jev from the review's text." } : await judge.haiku(db, ask, forLogin);
    if (!read) return f;
    if (read.class === null) return { ...f, blocking: false };
    return { ...f, class: read.class, ...(read.why && { why: read.why }) };
  } catch (e) {
    console.error(`post-merge: classing a finding of ${ask.repo}#${ask.number} failed: ${errorText(e)}`);
    return f;
  }
}

/**
 * A post-merge review's end with every blocking finding that has no class classed where Jev or Haiku could. Any other end,
 * and one with nothing to class, is returned as it is.
 */
export async function classifyPostMerge(db: Db, task: Task, end: RunEnd, judge: BlockingJudge = modelBlockingJudge): Promise<RunEnd> {
  if (task.scope !== "post-merge" || end.end !== "outcome" || end.outcome !== "replied") return end;
  const findings = end.result.findings ?? [];
  if (!findings.some((f) => f.blocking && !f.class)) return end;
  const item = task.item;
  const [pr, row] = await Promise.all([loadItems(db, [item], "card").then((m) => m.get(refKey(item.repo, item.number))), loadItemRow(db, item)]);
  const approver = row?.approved && row.approved.login !== AUTO_RULE ? row.approved.login : null;
  const out = await Promise.all(findings.map((f) => (f.blocking && !f.class
    ? classed(db, f, { repo: item.repo, number: item.number, pr_title: pr?.title ?? "", title: f.title, body: f.detail, file: f.file ?? null }, approver, judge)
    : Promise.resolve(f))));
  return { ...end, result: { ...end.result, findings: out } };
}

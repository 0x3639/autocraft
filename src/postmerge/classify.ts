// Classes the stored post-merge defects that have no class (reviews stored before the classes, or a reply that gave none), so the
// merge breaker can apply its rule to them (src/postmerge/breaker.ts). Jev reads the defect's text first; where Jev is unsure or
// unavailable, Haiku does, on a Task Runner (the post-merge step's calls go to whoever approved the merged PR, else any runner). A
// defect neither could class keeps its review's pause and is tried again on the next main-CI poll.
import { jevAvailable } from "../agents/jev.ts";
import { runModelStep, type ClaudeStep, type JevStep } from "../agents/step.ts";
import { loadItems } from "../data/mirror/index.ts";
import { saveFindingClasses, type PostmergeRow } from "../data/review/index.ts";
import type { Db } from "../db/index.ts";
import { jevRequestOf } from "../prompts/index.ts";
import { blockingOf, type Blocking, type BlockingClass } from "../premerge/types.ts";
import { blockingState, jevBlocking, parseBlockingReply, type BlockingAsk } from "./blocking-ask.ts";
import type { Finding } from "./parse.ts";

/** How long the Haiku call waits for a Task Runner to take it, so the main-CI poll is not held up. */
const TAKE_WAIT_MS = 15_000;

/** The two readings; tests replace them. `jev` gives undefined when unsure or unanswered, `haiku` undefined without a valid reply. */
export type BlockingJudge = {
  jev: (db: Db, a: BlockingAsk) => Promise<BlockingClass | null | undefined>;
  haiku: (db: Db, a: BlockingAsk) => Promise<Blocking | undefined>;
};

const JEV_STEP: JevStep<BlockingAsk, BlockingClass | null> = {
  provider: "jev", id: "postmerge.blocking.jev",
  request: (a) => ({ item: { ref: `${a.repo}#${a.number}` }, body: JSON.stringify({ ...jevRequestOf("postmerge.blocking.jev"), state: blockingState(a) }) }),
  parse: (answers, _a, ctx) => {
    const c = ctx.code === 0 ? jevBlocking(answers) : undefined;
    return c === undefined ? null : { value: c };
  },
};
const HAIKU_STEP: ClaudeStep<BlockingAsk, Blocking> = {
  provider: "claude", id: "postmerge.blocking.haiku",
  toPrompt: (a) => [a],
  parse: async (text) => {
    const b = parseBlockingReply(text);
    return b ? { value: b } : null;
  },
};

export const modelBlockingJudge: BlockingJudge = {
  jev: async (db, a) => {
    if (!await jevAvailable(db)) return undefined;
    const r = await runModelStep(db, JEV_STEP, a);
    return r.ok ? r.value : undefined;
  },
  haiku: async (db, a) => {
    const r = await runModelStep(db, HAIKU_STEP, a, { maxWaitMs: TAKE_WAIT_MS });
    return r.ok ? r.value : undefined;
  },
};

/** A defect the review stored without a valid class. */
export const unclassed = (f: { severity?: unknown; blocking?: unknown }): boolean => f.severity === "defect" && !blockingOf(f.blocking);

/**
 * Classes the defects without a class of `reviews` and stores the classes on them (each review only while it is still the stored one).
 * Returns the reviews with the classes read, by `repo#number`; a review with nothing to class, or whose defects no reading classed, is
 * left out. A failed reading is logged and leaves its defect as it was.
 */
export async function classifyStored(db: Db, reviews: readonly PostmergeRow[], judge: BlockingJudge = modelBlockingJudge, log: (line: string) => void = () => {}): Promise<Map<string, PostmergeRow>> {
  const due = reviews.filter((r) => r.findings.some(unclassed));
  const out = new Map<string, PostmergeRow>();
  if (!due.length) return out;
  const prs = await loadItems(db, due.map((r) => ({ repo: r.repo, number: r.number })), "card");
  const saves: { repo: string; number: number; at: string; findings: Finding[] }[] = [];
  for (const r of due) {
    const ref = `${r.repo}#${r.number}`;
    const prTitle = [...prs.values()].find((i) => i.repo === r.repo && Number(i.number) === r.number)?.title ?? "";
    let changed = false;
    const findings = await Promise.all((r.findings as unknown as Finding[]).map(async (f) => {
      if (!unclassed(f)) return f;
      const a: BlockingAsk = { repo: r.repo, number: r.number, pr_title: prTitle, title: f.title, body: f.body, file: f.file };
      try {
        const c = await judge.jev(db, a);
        const b = c !== undefined ? { class: c, why: "Classed by Jev from the stored review text." } : await judge.haiku(db, a);
        if (!b) return f;
        changed = true;
        return { ...f, blocking: b };
      } catch (e) {
        log(`post-merge: classing a defect of ${ref} failed: ${String((e as Error).message ?? e).slice(0, 200)}`);
        return f;
      }
    }));
    if (!changed) continue;
    saves.push({ repo: r.repo, number: r.number, at: r.at, findings });
    out.set(ref, { ...r, findings: findings as never });
  }
  await saveFindingClasses(db, saves as never);
  for (const s of saves) log(`post-merge: classed the defects of ${s.repo}#${s.number}: ${s.findings.filter((f) => f.severity === "defect").map((f) => f.blocking?.class ?? "none").join(", ")}`);
  return out;
}

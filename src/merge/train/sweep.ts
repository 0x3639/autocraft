// Ended cars leave nothing behind: integration PRs still open are closed, and branches of merged, superseded and failed cars are
// deleted through the write wrapper (branch_gone records it). Cars from before the train are swept the same way.
import { loadCars, loadEndedCarBranches, markCarBranchesGone } from "../../data/merge/train.ts";
import { guardRepo } from "../../github/guard.ts";
import { refreshChecks } from "../../github/pr-checks.ts";
import { ghDeleteOwnBranch, type Writer } from "../../github/write.ts";
import type { PassCtx, Train } from "./types.ts";

/** Most integration branches one pass deletes; the rest go in the next passes. */
export const BRANCH_SWEEP = 10;

/**
 * Closes the PR of each ended car that is still open (a close that failed when the car ended is tried again here; a merged car's PR
 * GitHub marks merged once its tip is on the default branch, so it is left to that), then deletes the integration branches of ended
 * cars whose PR is merged or closed, or that never opened one. A delete that fails is tried again in the next pass. Cleanup of
 * AutoCraft's own branches passes whatever the switches say (close-own).
 */
export async function sweep(ctx: PassCtx, train: Train): Promise<void> {
  if (ctx.dryRun) return;
  const repo = ctx.repo;
  const active = new Set(train.cars.map((c) => c.id));
  const ended = (await loadEndedCarBranches(ctx.db, repo, BRANCH_SWEEP * 5)).filter((b) => !active.has(b.id));
  if (!ended.length) return;
  const prs = [...new Set(ended.flatMap((b) => (b.prNumber === null ? [] : [b.prNumber])))];
  const live = new Map((prs.length ? await refreshChecks(ctx.db, ctx.deps.querier, repo, prs) : []).map((c) => [c.number, c.state]));
  const stillOpen = ended.filter((b) => b.prNumber !== null && b.state !== "merged" && (live.get(b.prNumber) ?? "OPEN") === "OPEN");
  if (stillOpen.length) {
    const cars = await loadCars(ctx.db, stillOpen.map((b) => b.id));
    for (const b of stillOpen) {
      const car = cars.get(b.id);
      if (!car) continue;
      try {
        await ctx.ci.close(car, `this car ended (${b.state}); its pull requests went back to the queue`);
      } catch (e) {
        ctx.log(`  ${b.branch}: could not close its PR: ${String((e as Error).message ?? e).slice(0, 160)}; tried again next pass`);
      }
    }
  }
  const due = ended.filter((b) => b.prNumber === null || (live.get(b.prNumber) ?? "OPEN") !== "OPEN").slice(0, BRANCH_SWEEP);
  if (!due.length) return;
  const g = await guardRepo(ctx.db, repo, "close-own", "pipeline");
  if ("refused" in g) { ctx.log(`  ${g.refused}`); return; }
  const w: Writer = { db: ctx.db, login: "merge", ...ctx.deps.writer };
  const gone: number[] = [];
  for (const b of due) {
    const r = await ghDeleteOwnBranch(w, g, ctx.deps.exec, { repo, remote: b.fork, branch: b.branch }, { car: b.id });
    if (r.code === 0) gone.push(b.id);
    else ctx.log(`  ${b.branch}: could not delete the branch: ${(r.stderr || r.stdout).replace(/\s+/g, " ").slice(0, 120)}; tried again next pass`);
  }
  await markCarBranchesGone(ctx.db, gone);
  if (gone.length) ctx.log(`  deleted ${gone.length} integration branch${gone.length === 1 ? "" : "es"} of ended cars`);
}

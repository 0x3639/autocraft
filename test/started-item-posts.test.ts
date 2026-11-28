// A repo's switch decides every write and model call there. Off: the review post a started item has queued and its status comment are
// refused, the item's state says why, nothing it would run may run (so no model call is planned), and a job for the repo is refused
// with the reason; on: the same item's review post is due and its status comment goes out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { writePlanCache } from "../src/core/plan-cache.ts";
import { setRepoSwitches } from "../src/data/control/index.ts";
import type { Exec } from "../src/fixup/git.ts";
import type { Querier } from "../src/mirror.ts";
import { runPrStatus } from "../src/prstatus/index.ts";
import { checkRequest } from "../src/runner/jobs.ts";
import { postCandidates } from "../src/review/post.ts";
import { world } from "./world-db.ts";

test("a repo that is off posts nothing and says why; switched on, the same item's comments go out", async () => {
  const w = await (await (await (await world()).repo()).pr(1)).review(1);
  await w.acting("mira");
  const db = w.db;
  try {
    await db.run(db.k.updateTable("opus_reviews").set({ public_review: JSON.stringify({ summary: "Fine.", points: [] }) }).where("repo", "=", "app"));
    await db.prepare("UPDATE items SET url = 'https://github.com/o/app/pull/' || number WHERE repo = 'app'").run();
    await w.workflow(1, { by: "mira", approved: false });
    const posted: string[] = [];
    const exec: Exec = async (_cmd, args) => { posted.push(args[2]!); return { code: 0, stdout: `https://github.com/o/app/pull/${args[2]}#issuecomment-1${args[2]}\n`, stderr: "" }; };
    const querier: Querier = { spent: 0, remaining: 5000, query: async () => ({ repository: { pullRequest: { comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] } } } }) as never };
    const status = () => runPrStatus(db, { repo: "app", by: "pipeline", runId: "t", limit: 10, exec, querier, base: null, mint: async () => "installation-token" });

    await setRepoSwitches(db, [{ repo: "app", on: false }], "mira");
    const off = await w.plan();
    await writePlanCache(db, off);
    const plan = off.prs.find((p) => p.facts.number === 1)!.plan;
    assert.ok(plan.actions.every((a) => a.permission?.ok === false), "nothing the item would run may run");
    assert.deepEqual([plan.waitCode, plan.waitKind], ["repo-off", "person"], "the item waits for its switch");
    assert.deepEqual(await postCandidates(db, "app"), [], "the queued review post is not due");
    await assert.rejects(checkRequest(db, "pr-status", { repo: "app" }), /AutoCraft is off for app/);
    assert.deepEqual((await status()).posted, []);
    assert.deepEqual(posted, []);

    await setRepoSwitches(db, [{ repo: "app", on: true }], "mira");
    await writePlanCache(db, await w.plan());
    assert.deepEqual((await postCandidates(db, "app")).map((c) => c.number), [1]);
    await checkRequest(db, "pr-status", { repo: "app" });
    assert.deepEqual([(await status()).posted, posted], [["app#1"], ["1"]]);
  } finally {
    w.close();
  }
});

// A gate build task asked for again with the same input (a run that starts again after a runner restart) is the task queued
// before: while it is open, and after it ended with a result the gate reads the same way. A new input, or a cancelled task,
// gets a new task.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { createTaskOnce } from "../src/build/tasks.ts";
import { cancelTasks } from "../src/data/build/index.ts";
import type { NewTask } from "../src/data/build/index.ts";
import { LINT_STEP, reusableResult } from "../src/task/build-check.ts";

const HEAD = "a".repeat(40);
const PATCH = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n";

const input = (patch: string): NewTask => ({
  step: LINT_STEP, repo: "open-app", number: 7, headSha: HEAD, baseSha: HEAD, requires: { os: "linux", toolchains: ["rust-stable"] },
  plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }], patch,
});

test("a gate build task asked for again with the same input is the earlier task; a new patch or a cancel queues a new one", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "open-app", visibility: "public" });
  const once = async (patch: string) => await createTaskOnce(db, input(patch), reusableResult);

  const [a, b] = await Promise.all([once(PATCH), once(PATCH)]);
  assert.equal(a.id, b.id, "two runs asking at once share one task");
  assert.notEqual((await once(`${PATCH}+c\n`)).id, a.id, "another patch is a new task");

  await db.run(db.k.updateTable("build_tasks").set({ state: "done", ended_at: new Date().toISOString(), results: JSON.stringify([{ step: "t", exitCode: 0 }]) }).where("id", "=", a.id));
  assert.equal((await once(PATCH)).id, a.id, "a finished task is read again");

  const other = await once(`${PATCH}+d\n`);
  await cancelTasks(db, { ids: [other.id] }, "test");
  assert.notEqual((await once(`${PATCH}+d\n`)).id, other.id, "a cancelled task is not reused");
  await db.close();
});

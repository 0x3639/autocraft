import assert from "node:assert/strict";
import { test } from "node:test";
import { conflictBucketOf, conflictStopOf } from "../src/data/changes/index.ts";
import type { ConflictRow } from "../src/data/changes/types.ts";
import { pushFailure } from "../src/fixup/push-error.ts";

const HEAD = "a".repeat(40);
const T0 = Date.parse("2026-11-28T21:20:00Z");
let id = 0;
const row = (state: string, reason: string, atMs: number): ConflictRow =>
  ({ id: ++id, repo: "app", number: 1, createdAt: new Date(atMs).toISOString(), fromHead: HEAD, toHead: null, baseSha: null, state, reason, attempt: 1, lintTask: null, ownDiff: null });
/** Buckets where the merge step does nothing more at the head: the contributor or a person settles it. */
const STUCK = ["ask", "ask-retry", "asked", "held"];
const bucket = (rows: ConflictRow[], now: number) => conflictBucketOf(rows, { head: HEAD, pushable: true, uncapped: true }, { push: true, comment: true }, now);

test("a conflict merge stops for a person only after two failures of the merge itself; failures of AutoCraft's own or GitHub's wait out a backoff", () => {
  // Two rejected pushes a minute apart (craft-libs#3410) are no tries: the merge waits, then runs again, however often it happens.
  const pushes = [row("retry", "GitHub rejected the push: the branch on GitHub moved since it was read", T0), row("retry", "GitHub rejected the push: the branch on GitHub moved since it was read", T0 + 60_000)];
  assert.equal(bucket(pushes, T0 + 90_000), "retry");
  assert.match(conflictStopOf(pushes, { head: HEAD, pushable: true }, T0 + 90_000) ?? "", /branch on GitHub moved/);
  assert.equal(bucket(pushes, T0 + 2 * 3600_000), "merge");
  const many = Array.from({ length: 8 }, (_, k) => row("retry", "the model gave no answer for docs/a.md", T0 + k * 3600_000));
  assert.ok(!STUCK.includes(bucket(many, T0 + 20 * 3600_000)));

  // One real failure among them is one try; a second one ends the step, and the stop names both causes.
  const real = [row("rejected", "Opus rejected the resolution of src/a.rs: drops a field", T0), row("retry", "the patch check of src/a.rs gave no answer", T0 + 60_000)];
  assert.equal(bucket(real, T0 + 4 * 3600_000), "merge");
  const twice = [...real, row("refused", "the resolution of src/a.rs adds lines that are neither side, or declares code, imports or dependencies", T0 + 5 * 3600_000)];
  assert.ok(STUCK.includes(bucket(twice, T0 + 6 * 3600_000)));
  const stop = conflictStopOf(twice, { head: HEAD, pushable: true }, T0 + 6 * 3600_000) ?? "";
  assert.match(stop, /Opus rejected/);
  assert.match(stop, /neither side/);
});

test("a push GitHub refuses for its workflow files is held with that cause, and a moved branch is tried again", () => {
  const workflows = pushFailure("To https://github.com/someone/repo.git\n ! [remote rejected] 027e8e0 -> fix/x (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)\nerror: failed to push some refs", "the branch cannot be pushed to");
  assert.equal(workflows.kind, "workflows");
  assert.match(workflows.reason, /workflow/i);
  assert.equal(pushFailure(" ! [rejected] HEAD -> fix/x (fetch first)\nerror: failed to push some refs", "x").kind, "retry");
  assert.equal(pushFailure(" ! [rejected] HEAD -> fix/x (stale info)", "x").kind, "superseded");
  assert.equal(pushFailure("remote: Permission to someone/repo.git denied to app.\nfatal: unable to access: The requested URL returned error: 403", "x").kind, "denied");
});

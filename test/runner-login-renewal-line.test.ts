// A core task's call bound to one person's Task Runner, while that runner waits for its Claude login to renew (its claims leave
// the call for want of the login's room, or it reports login-refresh): the model queue says the call waits for the renewal, which
// the item line shows instead of naming the runner as running the task.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { claimCall, enqueueCall } from "../src/remote/calls.ts";
import { parseStatus, storeStatus } from "../src/remote/helpers.ts";
import { PROTOCOL_VERSION } from "../src/remote/protocol.ts";
import { queueView } from "../src/remote/queue-view.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });

test("a bound call whose runner waits for its login's renewal says so, until the runner takes calls again", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "runner-login-renewal-")), "t.db"));
  await db.run(db.k.insertInto("access").values({ login: "olga", role: "operator" }));
  const tokenId = (await createToken(db, "olga", "helper", { kind: "runner" })).row.id;
  const status = async (extra: Record<string, unknown>) => await storeStatus(db, tokenId, "olga", parseStatus({ slots: 2, busy: 0, harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 }, ...extra }));
  await status({ readiness: "ready" });
  const id = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 1 }], level: 0, maxAttempts: 1, forLogin: "olga", boundSlot: true,
    bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 3600, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } });
  const why = async () => (await queueView(db, Date.now(), true)).calls.find((c) => c.id === id)?.why.text ?? "";

  assert.doesNotMatch(await why(), /login renews/, "a ready runner with room: no renewal named");
  const left = await claimCall(db, { tokenId, login: "olga", role: "operator" },
    { requestId: "renewal-claim", protocol: PROTOCOL_VERSION, helperVersion: "1.4.2", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" }, maxTimeoutSeconds: 600 }, async () => true);
  assert.equal(left.lease, null, "the hour-long call does not fit the login's room");
  assert.match(await why(), /olga's Task Runner \(login renews at \d\d:\d\d/, "the claim that left it for the login's room");

  await status({ readiness: "login-refresh", until: new Date(Date.now() + 15 * 60_000).toISOString() });
  assert.match(await why(), /olga's Task Runner \(login renews at \d\d:\d\d/, "a runner that reports login-refresh");

  await status({ readiness: "ready" });
  const renewed = await claimCall(db, { tokenId, login: "olga", role: "operator" },
    { requestId: "renewed-claim", protocol: PROTOCOL_VERSION, helperVersion: "1.4.2", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }, async () => true);
  assert.equal(renewed.lease?.id, id, "after the renewal the runner takes the call");
  await db.close();
});

// The security deep scan with a fake model: areas and findings, verify dropping a disproved finding, the spend cap,
// and who may see or act on the findings over the JSON API.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { scopeToTracked } from "../src/repos.ts";
import { insertRun } from "../src/agents/runs.ts";
import { linkRepeatedFindings, runScan, type Ask, type ScanDeps } from "../src/security/scan.ts";
import { securityRepo } from "../src/security/rules.ts";
import { autoFixConfirmed } from "../src/security/actions.ts";
import { checkoutHeld } from "../src/sandbox/checkout.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import * as kx from "../src/db/kx.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "security-test-"));
const dbFile = join(dir, "dash.db");
const tree = join(dir, "tree");
mkdirSync(join(tree, "crates/psd/src"), { recursive: true });
mkdirSync(join(tree, "crates/net/src"), { recursive: true });
writeFileSync(join(tree, "crates/psd/src/layer.rs"), Array.from({ length: 200 }, (_, i) => `// line ${i + 1}`).join("\n"));
writeFileSync(join(tree, "crates/net/src/update.rs"), Array.from({ length: 80 }, (_, i) => `// line ${i + 1}`).join("\n"));

const db = await connectDb(dbFile);
before(async () => {
  await putRepos(db, [
    { name: "photocraft", visibility: "public", default_branch: "main", open_prs: 0, open_issues: 0 },
    { name: "secret", visibility: "private", default_branch: "main", open_prs: 0, open_issues: 0 },
  ]);
  await db.run(db.k.insertInto("main.tracked_repos").values([{ name: "photocraft", added_by: "cli", added_at: "x" }, { name: "secret", added_by: "cli", added_at: "x" }]).onConflict((oc) => oc.doNothing()));
  await scopeToTracked(db);
});
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

const ref = (path: string, line: number) => ({ path, line, claim: "shows it" });
const found = (title: string, refs: unknown[], extra: object = {}) => ({ title, severity: "high", urgent: false, confidence: 0.9, category: "path_traversal", refs, reach: "open file -> layer.rs:10", impact: "writes outside the folder", ...extra });

/** A model that plans two real areas and one that does not exist, finds three things in the first area (one real, one that verify disproves, one with a line past the end of its file) and nothing in the second. */
function fakeModel(costs = { model: 1, area: 2, verify: 0.5 }, calls: string[] = []): ScanDeps {
  const ask = (async (id: string, input: { finding?: { title: string } }) => {
    calls.push(id);
    if (id === "security.model") {
      return { cost: costs.model, text: `Plan:\n${JSON.stringify({
        summary: "An editor.", entry_points: [{ name: "Open PSD", kind: "file-open", where: "crates/psd/src/layer.rs:10" }],
        areas: [
          { name: "Updates", paths: ["crates/net"], entry_points: [], risk: 2, why: "network" },
          { name: "PSD reader", paths: ["crates/psd/src"], entry_points: ["Open PSD"], risk: 5, why: "parses files" },
          { name: "Ghost", paths: ["crates/none"], entry_points: [], risk: 4, why: "not in the tree" },
        ],
      })}` };
    }
    if (id === "security.area") {
      const psd = JSON.stringify(input).includes("PSD reader");
      return { cost: costs.area, text: JSON.stringify({ findings: psd ? [
        found("Layer length trusted", [ref("crates/psd/src/layer.rs", 118)]),
        found("Name read unchecked", [ref("crates/psd/src/layer.rs", 40)]),
        found("Beyond the file", [ref("crates/psd/src/layer.rs", 900)]),
        found("Low confidence", [ref("crates/psd/src/layer.rs", 50)], { confidence: 0.4 }),
      ] : [] }) };
    }
    const disproved = input.finding?.title === "Name read unchecked";
    return { cost: costs.verify, text: JSON.stringify({ verdict: disproved ? "disproved" : "confirmed", score: disproved ? 2 : 9, result: "Followed the path in layer.rs:118.", notes: "", proposed_test: disproved ? undefined : "parse a layer with len = u32::MAX" }) };
  }) as Ask;
  return { ask, checkout: async () => ({ dir: tree, sha: "a".repeat(40) }), cancelled: async () => false, log: () => {} };
}

const newScan = async (cap: number | null): Promise<number> => (await db.get(db.k.insertInto("security_scans").values({ repo: "photocraft", state: "modeling", cap_usd: cap, started_by: "boss", started_at: new Date().toISOString() }).returning("id")))!.id;
const scanOf = async (id: number) => (await db.get(db.k.selectFrom("security_scans").select(kx.cols("security_scans")).where("id", "=", id)))!;

describe("security deep scan", () => {
  test("areas become findings and verify drops the disproved one; a confirmed finding's fix starts once", async () => {
    const calls: string[] = [];
    const id = await newScan(null);
    await runScan(db, id, { ...fakeModel(undefined, calls), confirmed: (n) => autoFixConfirmed(db, "photocraft", n) });
    const s = await scanOf(id);
    assert.equal(s.state, "done");
    assert.equal(s.areas_total, 2, "the area that is not in the checkout is dropped");
    assert.equal(s.areas_done, 2);
    assert.equal(s.commit_sha, "a".repeat(40));
    assert.deepEqual(calls, ["security.model", "security.area", "security.verify", "security.verify", "security.area"], "riskiest area first; one verify per finding");
    assert.equal(s.cost_usd, 1 + 2 + 0.5 * 2 + 2);
    const rows = await db.all(db.k.selectFrom("security_findings").select(["title", "state", "verification"]).where("scan_id", "=", id).orderBy("number"));
    assert.deepEqual(rows.map((r) => [r.title, r.state]), [["Layer length trusted", "fixing"], ["Name read unchecked", "disproved"]]);
    assert.equal(JSON.parse(rows[0]!.verification!).proposedTest, "parse a layer with len = u32::MAX");
    const fixes = async () => await db.all(db.k.selectFrom("jobs").select(["requested_by", kx.jsonNum(db, "params", "$.number").as("n")]).where("step", "=", "security-fix"));
    const confirmed = (await db.get(db.k.selectFrom("security_findings").select("number").where("scan_id", "=", id).where("title", "=", "Layer length trusted")))!.number;
    assert.deepEqual((await fixes()).map((j) => [j.requested_by, j.n]), [["pipeline", confirmed]]);
    // Back to new as after a failed fix: the finding is left for the operator, not started again.
    await db.run(db.k.updateTable("security_findings").set({ state: "new" }).where("scan_id", "=", id));
    assert.equal(await autoFixConfirmed(db), 0);
    // A fix the pipeline switch cancelled does not count: once the finding is back to new, the fix is queued again.
    await db.run(db.k.updateTable("jobs").set({ state: "cancelled" }).where("step", "=", "security-fix"));
    await db.run(db.k.updateTable("security_findings").set({ state: "fixing", updated_at: "2026-01-01T00:00:00Z" }).where("scan_id", "=", id).where("title", "=", "Layer length trusted"));
    assert.equal(await autoFixConfirmed(db), 1);
    await db.run(db.k.updateTable("security_findings").set({ state: "new" }).where("scan_id", "=", id));
    await db.run(db.k.deleteFrom("jobs").where("step", "=", "security-fix"));
    await db.prepare("DELETE FROM audit WHERE action = 'security-finding-fix'").run();
    // A second scan does not raise the same findings again, nor ask to verify them.
    const again = await newScan(null);
    const calls2: string[] = [];
    await runScan(db, again, fakeModel(undefined, calls2));
    assert.deepEqual(calls2.filter((c) => c === "security.verify"), []);
  });

  test("a cap stops the scan before the call that would pass it", async () => {
    const none: string[] = [];
    const low = await newScan(0.5);
    await runScan(db, low, fakeModel(undefined, none));
    assert.equal((await scanOf(low)).state, "capped");
    assert.deepEqual(none, [], "no call starts when even the first would pass the cap");

    // $1 threat model, $2 area scan, then a verify (about $0.6) would pass $3.5.
    await db.run(db.k.deleteFrom("security_findings"));
    const mid = await newScan(3.5);
    await runScan(db, mid, fakeModel());
    const s = await scanOf(mid);
    assert.equal(s.state, "capped");
    assert.equal(s.cost_usd, 3);
    const left = await db.all(db.k.selectFrom("security_findings").select(["state", "verification"]).where("scan_id", "=", mid));
    assert.ok(left.length > 0 && left.every((f) => f.state === "new" && JSON.parse(f.verification!).score === null), "findings found before the cap are kept and marked as not verified");
  });

  test("a call that fails after spending still counts against the cap", async () => {
    await db.run(db.k.deleteFrom("security_findings"));
    const model = fakeModel();
    const ask: Ask = (async (id: string, input: object) => (id === "security.area" ? { text: null, cost: 2 } : (model.ask as (i: string, x: object) => Promise<unknown>)(id, input))) as Ask;
    const id = await newScan(3.5);
    await runScan(db, id, { ...model, ask });
    const s = await scanOf(id);
    assert.equal(s.state, "capped", "the failed area call used $2, so the retry would pass the cap");
    assert.equal(s.cost_usd, 3);
  });

  test("the scan's checkout is held against pruning while it runs and released after", async () => {
    const calls: string[] = [];
    const deps = fakeModel(undefined, calls);
    const heldDuring: boolean[] = [];
    const ask = (async (id: string, input: unknown) => { heldDuring.push(checkoutHeld(tree)); return await (deps.ask as (a: string, b: unknown) => ReturnType<Ask>)(id, input); }) as Ask;
    await runScan(db, await newScan(null), { ...deps, ask });
    assert.ok(heldDuring.length > 0 && heldDuring.every(Boolean));
    assert.equal(checkoutHeld(tree), false);
  });
});

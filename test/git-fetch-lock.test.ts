import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Git, HARDENING, type Exec } from "../src/github/git.ts";

test("fetches into one clone run one at a time, and a fetch the one before it already made is not repeated", async () => {
  const root = mkdtempSync(join(tmpdir(), "fetch-lock-"));
  const remote = new Map([["refs/pull/7/head", "a".repeat(40)], ["refs/heads/main", "b".repeat(40)]]);
  const refs = new Map<string, string>();
  let running = 0, most = 0, fetches = 0;
  let started!: () => void;
  const firstStarted = new Promise<void>((ok) => (started = ok));
  // Separate Git objects on one clone directory, as separate job processes would have.
  const exec: Exec = async (_cmd, all) => {
    const args = all.slice(HARDENING.length);
    if (args[0] === "fetch") {
      fetches++;
      most = Math.max(most, ++running);
      started();
      await new Promise((ok) => setTimeout(ok, 60));
      const [src, dst] = args.at(-1)!.replace(/^\+/, "").split(":");
      refs.set(dst!, remote.get(src!)!);
      running--;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "rev-parse" && args[1] !== "--git-dir") {
      const sha = refs.get(args[1]!);
      return sha ? { code: 0, stdout: `${sha}\n`, stderr: "" } : { code: 128, stdout: "", stderr: "unknown revision" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const clone = () => new Git(exec, root, "app");

  const pr = clone().fetchPr("org", "app", 7);
  await firstStarted;
  // Both ask for main while the PR fetch runs: one fetch of main serves both.
  const [head, main1, main2] = await Promise.all([pr, clone().fetchBase("org", "app", "main"), clone().fetchBase("org", "app", "main")]);

  assert.equal(most, 1, "no two fetches into the clone overlap");
  assert.equal(head, remote.get("refs/pull/7/head"));
  assert.equal(main1, remote.get("refs/heads/main"));
  assert.equal(main2, remote.get("refs/heads/main"));
  assert.equal(fetches, 2, "the second request for main joins the first");
});

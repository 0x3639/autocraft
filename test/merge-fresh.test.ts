// A PR's green CI holds for a direct merge only while the default branch has not changed what the PR touches since the base the CI ran on:
// its crates and every crate they depend on or that depends on them, or the shared build files (dependency versions only for PRs that
// change a manifest).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { exec, Git } from "../src/github/git.ts";
import { freshness, freshnessAt } from "../src/merge/fresh.ts";
import { tmpdir } from "./world-db.ts";

const sh = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

const write = (root: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); }
};

test("CI is stale when the default branch changed the PR's crate, a crate it depends on or a shared build file; other crates leave it fresh", async () => {
  const root = tmpdir("fresh");
  const work = join(root, "work");
  mkdirSync(work);
  sh(work, "init", "-q", "-b", "main");
  write(work, {
    "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n[workspace.dependencies]\ncore = { path = "crates/core" }\nserde = "1.0"\n',
    "crates/core/Cargo.toml": '[package]\nname = "core"\n', "crates/core/src/lib.rs": "",
    "crates/pdf/Cargo.toml": '[package]\nname = "pdf"\n[dependencies]\ncore = { workspace = true }\n', "crates/pdf/src/lib.rs": "",
    "crates/font/Cargo.toml": '[package]\nname = "font"\n', "crates/font/src/lib.rs": "",
    "docs/guide.md": "",
  });
  sh(work, "add", "-A");
  sh(work, "commit", "-q", "-m", "base");
  const base = sh(work, "rev-parse", "HEAD");
  const commit = (from: string, files: Record<string, string>): string => {
    sh(work, "checkout", "-q", "--detach", from);
    write(work, files);
    sh(work, "add", "-A");
    sh(work, "commit", "-q", "-m", "change");
    return sh(work, "rev-parse", "HEAD");
  };
  const pdfPr = commit(base, { "crates/pdf/src/lib.rs": "// pr\n" });
  const fontPr = commit(base, { "crates/font/src/lib.rs": "// pr\n" });
  const lockPr = commit(base, { "Cargo.lock": "# pr\n" });
  const mainFont = commit(base, { "crates/font/tests/t.rs": "// main\n" });
  const mainPdfTest = commit(base, { "crates/pdf/tests/helper.rs": "// main\n" });
  const mainCore = commit(base, { "crates/core/src/lib.rs": "// main\n" });
  const mainToolchain = commit(base, { "rust-toolchain.toml": "[toolchain]\n" });
  const mainDocs = commit(base, { "docs/guide.md": "more\n" });
  const mainLock = commit(base, { "Cargo.lock": "# main\n" });
  const mainVersions = commit(base, { "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n[workspace.dependencies]\ncore = { path = "crates/core" }\nserde = "1.1"\n', "Cargo.lock": "# main\n" });
  const manifestPr = commit(base, { "crates/pdf/Cargo.toml": '[package]\nname = "pdf"\n[dependencies]\ncore = { workspace = true }\nserde = { workspace = true }\n' });
  // A head that already holds the default branch's tip ran on it.
  const updatedPr = commit(mainCore, { "crates/pdf/src/lib.rs": "// pr\n" });
  sh(root, "clone", "-q", "--bare", work, join(root, "app"));
  const git = new Git(exec, root, "app");

  const fresh = async (head: string, main: string) => (await freshnessAt(git, head, main)).fresh;
  assert.equal(await fresh(pdfPr, mainFont), true, "another crate");
  assert.equal(await fresh(pdfPr, mainDocs), true, "a top-level directory the PR does not touch");
  assert.equal(await fresh(pdfPr, base), true, "nothing new on the default branch");
  assert.equal(await fresh(pdfPr, mainPdfTest), false, "the PR's own crate");
  assert.equal(await fresh(pdfPr, mainCore), false, "a crate the PR's crate depends on");
  assert.equal(await fresh(fontPr, mainCore), true, "a crate the PR's crate does not use");
  assert.equal(await fresh(fontPr, mainToolchain), false, "a shared build file");
  assert.equal(await fresh(lockPr, mainFont), false, "a PR that changes a shared build file, on a default branch that moved");
  assert.equal(await fresh(updatedPr, mainCore), true, "a head updated from the default branch");
  assert.equal(await fresh(pdfPr, mainLock), true, "dependency versions, for a PR that changes no manifest");
  assert.equal(await fresh(pdfPr, mainVersions), true, "workspace dependency versions in the root manifest");
  assert.equal(await fresh(manifestPr, mainVersions), false, "dependency versions, for a PR that changes a manifest");
});

test("a change anywhere in the PR's crates' dependency chain, either way, makes CI stale; a crate that only shares a dependency does not", () => {
  // app → ui → core; cli → core.
  const ws = { dirs: ["app", "ui", "core", "cli"], deps: new Map([["app", new Set(["ui"])], ["ui", new Set(["core"])], ["cli", new Set(["core"])]]) };
  const fresh = (pr: string, main: string) => freshness([`${pr}/src/lib.rs`], [`${main}/src/lib.rs`], ws).fresh;
  assert.equal(fresh("app", "core"), false, "a crate the PR's crate depends on through another");
  assert.equal(fresh("core", "app"), false, "a crate that depends on the PR's crate through another");
  assert.equal(fresh("app", "cli"), true, "a crate that only shares a dependency with the PR's crate");
});

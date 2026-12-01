// Which toolchain a repo builds in: read from its default branch's root files, overridden per repo, and used by its build
// tasks and workspace pods.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseToolchain, detectToolchain, repoToolchain, setRepoToolchain } from "../src/build/toolchain-choice.ts";
import { refreshMirrorSources } from "../src/build/mirror-sources.ts";
import { createEnv } from "../src/build/envs.ts";
import { envSettings } from "../src/build/envs.ts";
import { workspaceImages } from "../src/build/workspace-launch.ts";
import { queueBuildCheck } from "../src/task/build-check.ts";
import { loadTasks } from "../src/data/build/index.ts";
import { saveMainHeads } from "../src/data/mirror/mainci.ts";
import type { Querier } from "../src/mirror.ts";
import { connectDb } from "./helpers/raw-db.ts";

const files = (o: Record<string, string>) => new Map(Object.entries(o));
const pkg = (o: object) => JSON.stringify(o);

test("toolchain detection: Rust channels, Cargo.toml over package.json, and the Node major", () => {
  const cases: [Record<string, string>, string | null][] = [
    [{ "Cargo.toml": "[workspace]\n" }, "rust-stable"],
    [{ "rust-toolchain.toml": "[toolchain]\nchannel = \"nightly-2026-10-01\"\n", "Cargo.toml": "" }, "rust-nightly"],
    [{ "rust-toolchain": "1.100.0\n", "Cargo.toml": "" }, "rust-stable"],
    [{ "Cargo.toml": "", "package.json": pkg({ engines: { node: ">=22" } }) }, "rust-stable"],
    [{ "package.json": pkg({ engines: { node: ">=24" } }) }, "node-24"],
    [{ "package.json": pkg({ engines: { node: "^22.11" } }) }, "node-22"],
    [{ "package.json": pkg({}), ".nvmrc": "v20.18.0\n" }, "node-20"],
    [{ "package.json": pkg({}), ".nvmrc": "lts/*\n" }, "node-24"],
    [{ "package.json": "not json" }, "node-24"],
    [{ "README.md": "" }, null],
  ];
  for (const [f, want] of cases) assert.equal(detectToolchain(files(f)).toolchain, want, JSON.stringify(f));
  assert.deepEqual(detectToolchain(files({ "package.json": pkg({ scripts: { test: "x", check: "y", dev: "z" } }) })).scripts, ["check", "test"]);
});

test("toolchain choice: the override wins; a detected toolchain without an image falls back to the default", () => {
  const node = { toolchain: "node-24", why: "package.json at the root" };
  assert.equal(chooseToolchain(node, null, new Set(["rust-stable"])).toolchain, "rust-stable");
  assert.match(chooseToolchain(node, null, new Set(["rust-stable"])).why, /no enabled build environment has a node-24 image/);
  assert.equal(chooseToolchain(node, null, new Set(["node-24"])).toolchain, "node-24");
  assert.equal(chooseToolchain(node, "rust-stable", new Set(["node-24"])).source, "setting");
  assert.equal(chooseToolchain(null, null, new Set()).toolchain, "rust-stable");
});

test("a Node repo read at its default branch builds and works in node-24; a Rust repo keeps rust-stable", async () => {
  const db = await connectDb(":memory:");
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('web', 1), ('app', 1);
    INSERT INTO repos (name, owner, visibility) VALUES ('web', 'acme', 'public'), ('app', 'acme', 'public')`);
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust:test", "node-24": "node:test" } } }, "op");
  const trees: Record<string, Record<string, string>> = {
    web: { "package.json": pkg({ engines: { node: ">=24" }, scripts: { check: "tsc --noEmit", test: "node --test" } }) },
    app: { "Cargo.toml": "[workspace]\n" },
  };
  // Answers each alias with the blobs its `<sha>:<path>` expressions name.
  const client: Querier = {
    spent: 0, remaining: null,
    query: async (_q, vars) => {
      const v = vars as Record<string, string>;
      const js = Object.keys(v).filter((k) => k.startsWith("n")).map((k) => k.slice(1));
      return Object.fromEntries(js.map((j) => {
        const tree = trees[v[`n${j}`]!] ?? {};
        const blob = (expr: string | undefined) => { const p = expr?.split(":")[1]; return p && p in tree ? { __typename: "Blob", text: tree[p], isTruncated: false } : null; };
        const node: Record<string, unknown> = { object: blob(v[`e${j}`]) };
        for (let f = 0; v[`x${String.fromCharCode(97 + f)}${j}`] !== undefined; f++) node[`f${f}`] = blob(v[`x${String.fromCharCode(97 + f)}${j}`]);
        return [`a${j}`, node];
      })) as never;
    },
  };
  const sha = (c: string) => c.repeat(40);
  const head = (repo: string, s: string) => ({ repo, branch: "main", sha: s, committedAt: null, headline: null, checks: [] });
  await refreshMirrorSources(db, client, [head("web", sha("a")), head("app", sha("b"))]);

  const web = await repoToolchain(db, "web");
  assert.equal(web.toolchain, "node-24");
  assert.equal((await repoToolchain(db, "app")).toolchain, "rust-stable");

  await saveMainHeads(db, [{ repo: "web", sha: sha("a"), branch: "main", state: "success", failing: "[]", checks: "[]", committed_at: null, headline: null }], new Date().toISOString());
  const id = await queueBuildCheck(db, { repo: "web", number: 7 }, sha("c"));
  const task = (await loadTasks(db, [id])).get(id)!;
  assert.deepEqual(task.requires.toolchains, ["node-24"]);
  assert.deepEqual(task.plan.map((s) => s.name), ["fetch deps", "check", "test"]);

  const settings = envSettings({ settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust:test", "node-24": "node:test" } } } as never);
  const images = workspaceImages(settings, null, web.toolchain);
  assert.equal(typeof images === "string" ? images : images.toolchainImage, "node:test");

  await setRepoToolchain(db, "web", "rust-stable", "op");
  assert.equal((await repoToolchain(db, "web")).source, "setting");
  await setRepoToolchain(db, "web", "auto", "op");
  assert.equal((await repoToolchain(db, "web")).toolchain, "node-24");
});

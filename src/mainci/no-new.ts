// No new failures (design 4.3): while the default branch is red, a PR's (or batch PR's) CI counts as passing when every failing test
// or location it names is in the stored set of the default branch at the CI's base or at its current head. The logs are read whole
// (up to COMPARE_CAP per check, never shown to a model) with the CI fix's reader and parsed with the shared parser
// (src/core/failure-locations.ts); main's are read once per red head and kept (main_ci_failures), a PR head's once per head
// (pr_head_failures). Read-only on GitHub.
import type { Gh } from "../merge/safe-merge.ts";
import { gh as ghRead } from "../task/review/diff.ts";
import { readFailure, type CiFailure, type FailedCheck, type Reading } from "../task/ci-logs.ts";
import { crashed, failedTargets, summaryTests, testLocations } from "../core/failure-locations.ts";
import { optionalChecks } from "../optional-checks.ts";
import { failureIds, failureKey, loadMainFailures, loadPrHeadFailures, saveMainFailures, savePrHeadFailures, type CheckFailures } from "../data/merge/index.ts";
import { loadLatestMainHeads, loadMainCiAt } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";
import type { FailingTest } from "../item/contract.ts";

/**
 * A red default-branch head a PR's failures are compared with: its sha, the checks that failed there, when it stops counting as red
 * with nothing new read (null: only a new result ends it), and when it was seen red (null: no check of the runs' creation).
 */
export type RedMain = { sha: string; failing: string[]; until: number | null; redAt: string | null };

/** Failures per check of one head. */
export type HeadFailures = Record<string, CheckFailures>;

/** Characters of failed-step text a comparison reads per check; a check with more counts as new. */
export const COMPARE_CAP = 2_000_000;

/** The identity of a failure: each panicking test by name (its line moves with edits), a failure of no named test by file and line. */
const keyOf = (l: { file: string; line: number; test: string | null }): string => (l.test ? `test ${l.test}` : `${l.file}:${l.line}`);

/**
 * One failed check as a comparison reads it: per failed step its keys, the test targets cargo reports failed and whether a test binary
 * died; its failing tests (summary and panics), and why it cannot be compared.
 */
function checkFailures(c: FailedCheck): CheckFailures {
  const steps = c.steps.map((s) => ({ step: s.step, keys: [...new Set(testLocations(s.tail, Infinity, true).places.map(keyOf))], targets: failedTargets(s.tail), crash: crashed(s.tail) }));
  const summary = summaryTests(c.steps.map((s) => s.tail).join("\n"));
  const tests = [...new Set([...(summary ?? []), ...steps.flatMap((s) => s.keys.filter((k) => k.startsWith("test ")).map((k) => k.slice(5)))])];
  const bad = c.cut ? "its log is over the comparison's limit" : c.duplicate ? "more than one check run carries its name" : null;
  return { steps, tests, summary, bad, runId: c.runId };
}

export function headFailures(f: CiFailure): HeadFailures {
  return Object.fromEntries(f.checks.map((c) => [c.name, checkFailures(c)]));
}

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, 300);

/** Main's failures at its red head `sha`, read once and kept; `why` while a log cannot be read, `permanent` when GitHub no longer serves one. */
async function mainFailures(db: Db, gh: Gh, repo: string, sha: string, optional: string[], at: string): Promise<{ keys: HeadFailures } | { why: string; permanent: boolean }> {
  const stored = await loadMainFailures(db, repo, sha);
  if (stored?.state === "read") return { keys: stored.keys };
  if (stored?.state === "gone") return { why: `main's failure log: ${stored.reason ?? "gone"}`, permanent: true };
  const reading = await readFailure(gh, repo, sha, optional, { cap: COMPARE_CAP });
  if (reading.kind === "unread") {
    const why = oneLine(reading.why);
    await saveMainFailures(db, { repo, headSha: sha, state: reading.permanent ? "gone" : "unread", keys: {}, reason: why, readAt: at });
    return { why: `main's failure log: ${why}`, permanent: reading.permanent };
  }
  const keys = reading.kind === "failure" ? headFailures(reading.failure) : {};
  await saveMainFailures(db, { repo, headSha: sha, state: "read", keys, reason: null, readAt: at });
  return { keys };
}

/** Stored failures of a head that stays unread this long count as new (design 4.3). */
export const UNREAD_BOUND_MS = 24 * 3600_000;

/**
 * Core v2 (design 4.3): reads the failing tests and locations of the default-branch head `sha` once and stores them (keyed by test id
 * or location, whatever check reported them). The emitter calls it when a head settles red; a log that cannot be read is stored
 * unread and read again when this runs again.
 */
export async function recordMainFailures(db: Db, gh: Gh, repo: string, sha: string, now: Date = new Date()): Promise<"read" | "unread" | "gone"> {
  const r = await mainFailures(db, gh, repo, sha, await optionalChecks(db, repo), now.toISOString());
  if ("keys" in r) return "read";
  return r.permanent ? "gone" : "unread";
}

/** What one default-branch head contributes: its failing set, nothing when it is green or its log is gone, `unknown` while unread. */
async function setAt(db: Db, repo: string, sha: string, now: number): Promise<Set<string> | "unknown" | "late"> {
  const head = (await loadMainCiAt(db, [{ repo, sha }])).get(`${repo}@${sha}`);
  if (head && head.state !== "red" && head.settled_state !== "red") return new Set();
  const stored = await loadMainFailures(db, repo, sha);
  if (stored?.state === "read") return failureIds(stored.keys);
  if (stored?.state === "gone") return new Set();
  const since = Date.parse(head?.state_changed_at ?? stored?.readAt ?? "");
  return Number.isFinite(since) && now - since >= UNREAD_BOUND_MS ? "late" : "unknown";
}

/** Reads a PR head's failed checks (src/task/ci-logs.ts readFailure with the comparison's cap). */
export type HeadRead = (db: Db, repo: string, head: string) => Promise<Reading>;

const readHeadLive: HeadRead = async (db, repo, head) => {
  const ghText: Gh = async (args) => {
    const r = await ghRead(args);
    if (r.code !== 0) throw new Error(r.err.trim().split("\n")[0] || `gh exited ${r.code}`);
    return r.out;
  };
  try { return await readFailure(ghText, repo, head, await optionalChecks(db, repo), { cap: COMPARE_CAP }); }
  catch (e) { return { kind: "unread", why: oneLine(String((e as Error).message ?? e)), failure: { head, checks: [] }, permanent: false }; }
};
export const readHead: HeadRead = readHeadLive;

/**
 * How noNewFailures reads a PR head's logs inside a transaction. With `missed`, it never reads GitHub there: it takes the
 * reading `given` holds for the head (read before the transaction, by `headReadKey`), or calls `missed` and answers unknown.
 * Without it, the logs are read in place.
 */
export type HeadReadsInTx = { given?: ReadonlyMap<string, Reading>; missed?: () => void };

export const headReadKey = (repo: string, head: string): string => `${repo}@${head}`;

/** Parsed failures of PR heads already read, by `<repo>@<head>`; a head's logs do not change once its CI is red. Unread ones are not kept. */
const headReads = new Map<string, HeadFailures>();
const HEAD_READS_MAX = 500;

const bare = (k: string): string => (k.startsWith("test ") ? k.slice(5) : k);

/** The tests and locations one failed check of a PR head names, as failing entries; null when the check cannot be compared. */
function entriesOf(c: CheckFailures | undefined): FailingTest[] | null {
  if (!c || c.bad) return null;
  const keys = new Set<string>(c.tests);
  for (const s of c.steps) for (const k of s.keys) keys.add(bare(k));
  return keys.size ? [...keys].map((id) => ({ id })) : null;
}

/**
 * Core v2 (design 4.3, T1.11): whether every failing test or location of a PR's (or batch's) CI is in the stored set for the
 * default branch at the CI's base, or at its current head; `unknown` while a log is unread (read again when the run settles), and
 * new once it has stayed unread past UNREAD_BOUND_MS. Check names play no part in the comparison: a failing entry the mirror
 * names by check alone (`check:<name>`, src/item/facts.ts ciSummary) is turned into the tests and locations the head's failed
 * log names (`read`, stored per head in pr_head_failures and kept in process). A check whose log cannot be read yet makes the answer unknown, and new once the
 * head's logs have stayed unread past UNREAD_BOUND_MS since the first unread read (stored in pr_head_failures); one GitHub no
 * longer serves, one that names nothing or one over the comparison's limit makes it new. `targets` are a red-main PR's target
 * failures (design 4.4): they count as red, never as not new.
 */
export async function noNewFailures(db: Db, repo: string, at: { head: string; base: string | null }, failingIn: FailingTest[], targets: FailingTest[] | null = null, now: number = Date.now(), read: HeadRead = readHead, o: HeadReadsInTx = {}): Promise<boolean | "unknown"> {
  if (!failingIn.length) return true;
  const isCheck = (f: FailingTest): boolean => f.id.startsWith("check:") && f.check !== undefined;
  let failing = failingIn;
  if (failingIn.some(isCheck)) {
    const key = headReadKey(repo, at.head);
    const remember = (keys: HeadFailures): HeadFailures => {
      if (headReads.size >= HEAD_READS_MAX) headReads.delete(headReads.keys().next().value!);
      headReads.set(key, keys);
      return keys;
    };
    let pr = headReads.get(key);
    // Every core job is its own process, so the stored read of the head stands in for the logs across processes.
    const stored = pr ? null : await loadPrHeadFailures(db, repo, at.head);
    if (!pr && stored?.state === "read") pr = remember(stored.keys);
    if (!pr) {
      const given = o.missed && db.inTransaction() ? o.given?.get(key) : undefined;
      if (o.missed && db.inTransaction() && !given) {
        // GitHub is not read under the transaction's locks: the caller reads the head after its commit.
        o.missed();
        return stored?.state === "unread" && now - Date.parse(stored.readAt) >= UNREAD_BOUND_MS ? false : "unknown";
      }
      const r = given ?? (await read(db, repo, at.head));
      const stamp = new Date(now).toISOString();
      if (r.kind === "failure") {
        pr = remember(headFailures(r.failure));
        await savePrHeadFailures(db, { repo, headSha: at.head, state: "read", keys: pr, reason: null, readAt: stamp });
      } else if (r.kind === "unread" && !r.permanent) {
        // The first unread read of the head is stored, so the bound holds across restarts; a read in between starts it again.
        if (stored?.state !== "unread") await savePrHeadFailures(db, { repo, headSha: at.head, state: "unread", keys: {}, reason: oneLine(r.why), readAt: stamp });
        else if (now - Date.parse(stored.readAt) >= UNREAD_BOUND_MS) return false;
        return "unknown";
      } else return false;
    }
    const out: FailingTest[] = [];
    for (const f of failingIn) {
      if (!isCheck(f)) { out.push(f); continue; }
      const e = entriesOf(pr[f.check!]);
      if (!e) return false;
      out.push(...e.map((x) => ({ ...x, check: f.check })));
    }
    failing = out;
  }
  const norm = (f: FailingTest): string[] => failureKey(f).map(bare);
  const target = new Set((targets ?? []).flatMap(norm));
  if (failing.some((f) => norm(f).some((k) => target.has(k)))) return false;
  const shas = new Set<string>();
  if (at.base) shas.add(at.base);
  const current = (await loadLatestMainHeads(db, [repo])).get(repo);
  if (current) shas.add(current.head_sha);
  const sets = await Promise.all([...shas].map((s) => setAt(db, repo, s, now)));
  const known = new Set<string>();
  let unread = false;
  for (const s of sets) { if (s === "unknown") unread = true; else if (s !== "late") for (const k of s) known.add(bare(k)); }
  const outside = failing.some((f) => !norm(f).some((k) => known.has(k)));
  if (!outside) return true;
  return unread ? "unknown" : false;
}

/**
 * The failing required checks of a PR (or batch PR) head that its merge may accept, by the core's no-new-failures reading (the item
 * facts' `noNewFailures`): every one when noNewFailures finds all their tests and locations in the default branch's stored set at
 * `at.base` or at its current head, none when one is new, `unknown` while a log is unread. For a red-main PR (`targets`, design 4.4
 * step 3) none while a target check fails or no target is known.
 */
export async function excusedChecks(db: Db, repo: string, at: { head: string; base: string | null }, failing: readonly string[], targets: readonly FailingTest[] | null, now: number = Date.now(), read: HeadRead = readHead): Promise<string[] | "unknown"> {
  if (!failing.length) return [];
  if (targets) {
    if (!targets.length) return [];
    const targetChecks = new Set(targets.flatMap((t) => (t.check ? [t.check] : [])));
    if (failing.some((c) => targetChecks.has(c))) return [];
  }
  const r = await noNewFailures(db, repo, at, failing.map((c) => ({ id: `check:${c}`, check: c })), null, now, read);
  return r === "unknown" ? "unknown" : r ? [...failing] : [];
}

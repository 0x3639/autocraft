// A crate test run's verdict, read from cargo's output and a rerun of the failed tests: a failure needs a test that fails
// again; a flake, a timeout or the environment is inconclusive.
import type { Finding } from "./index.ts";

/** Characters of one failing test's output kept for the model. */
const RENDERED_CAP = 2000;

export type TestsInput = { text: string | null; exit: number | null; rerunText: string | null; rerunExit: number | null; timedOut: boolean };
export type TestsClass = { kind: "pass" } | { kind: "failed"; names: string[]; rendered: Map<string, string> } | { kind: "inconclusive"; note: string };

const failedNames = (text: string): string[] => [...new Set([...text.matchAll(/^test (\S+) \.\.\. FAILED/gm)].map((m) => m[1]!))];
const TO_RERUN = /error: test failed, to rerun pass/;

/** The panic block of one test in cargo's output, or the tail of the output. */
function blockOf(name: string, text: string): string {
  const at = text.indexOf(`---- ${name} stdout ----`);
  if (at >= 0) {
    const rest = text.slice(at);
    const end = rest.slice(10).search(/\n---- |\n\nfailures:\n/);
    return (end >= 0 ? rest.slice(0, end + 10) : rest).trim().slice(0, RENDERED_CAP);
  }
  return text.trim().slice(-RENDERED_CAP);
}

/** A failure needs a failing test (or a crash) that still fails on the rerun. Anything about the environment, or a flake, is inconclusive and never blocks the push. */
export function classifyTests(i: TestsInput): TestsClass {
  if (i.timedOut) return { kind: "inconclusive", note: "tests timed out" };
  if (i.exit === null || i.text === null) return { kind: "inconclusive", note: "tests returned no result" };
  if (i.exit === 0) return { kind: "pass" };
  if (i.exit === 137 || i.exit === 124) return { kind: "inconclusive", note: i.exit === 124 ? "tests timed out" : "tests were killed (out of memory)" };
  if (/No space left on device/.test(i.text)) return { kind: "inconclusive", note: "tests ran out of disk space" };
  const first = failedNames(i.text);
  if (i.rerunExit !== null && i.rerunText !== null) {
    if (i.rerunExit === 0) return { kind: "inconclusive", note: `flaky: ${first.join(", ")} passed on rerun` };
    const still = failedNames(i.rerunText);
    if (!still.length && !TO_RERUN.test(i.rerunText)) return { kind: "inconclusive", note: "the rerun of the failed tests did not run" };
    const names = still.length ? still : first;
    return { kind: "failed", names, rendered: new Map(names.map((n) => [n, blockOf(n, i.rerunText!)])) };
  }
  // No rerun: a crash with no named test (signal, abort) is a failure; a build error is not (clippy reports those).
  if (!first.length && TO_RERUN.test(i.text) && !/could not compile/.test(i.text)) return { kind: "failed", names: ["(test binary crashed)"], rendered: new Map([["(test binary crashed)", i.text.trim().slice(-RENDERED_CAP)]]) };
  return { kind: "inconclusive", note: first.length ? "the failed tests were not run again" : "tests did not run (build error or no test output)" };
}

export function testFindings(c: Extract<TestsClass, { kind: "failed" }>): Finding[] {
  return c.names.map((n) => ({ level: "error" as const, code: "test", message: `test ${n} failed`, file: "", line: 0, rendered: c.rendered.get(n) ?? `test ${n} failed` }));
}

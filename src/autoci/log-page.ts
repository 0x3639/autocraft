// The full log of an AutoCraft CI run as plain text, at /ci/<run id>/log, the "AutoCraft CI" check's link. Served without sign-in,
// and only for a public repo, whose CI output is as public as its code; a private repo's run answers 404 here and its check links
// to the item page, which needs sign-in. The run id alone names the page: every run of a public repo is meant to be readable.
import type { Db } from "../db/index.ts";
import { loadCiRun, loadTaskLog, MAX_LOG_BYTES } from "../data/build/index.ts";
import { loadRepos } from "../data/mirror/index.ts";

export const CI_LOG_PATH = /^\/ci\/(\d{1,12})\/log$/;

export type CiLogPage = { status: number; text: string };

/** The page at `pathname` (CI_LOG_PATH): the run's head, its state and its latest task's whole log, or a 404. */
export async function ciLogPage(db: Db, pathname: string): Promise<CiLogPage> {
  const id = Number(CI_LOG_PATH.exec(pathname)?.[1]);
  const run = Number.isSafeInteger(id) ? await loadCiRun(db, id) : null;
  const repo = run ? (await loadRepos(db, { names: [run.repo] })).get(run.repo) : undefined;
  if (!run || repo?.visibility !== "public") return { status: 404, text: "No such log.\n" };
  const where = run.number > 0 ? `${run.repo}#${run.number}` : `${run.repo} default branch`;
  const state = run.state === "active" ? "running" : run.conclusion ?? "ended";
  const head = `AutoCraft CI run ${run.id}: ${where} at ${run.head}, ${state}${run.summary ? `\n${run.summary}` : ""}\n\n`;
  if (run.taskId === null) return { status: 200, text: `${head}No build has started yet.\n` };
  const log = await loadTaskLog(db, run.taskId, MAX_LOG_BYTES);
  return { status: 200, text: `${head}${log.truncated ? "[the start of the log is cut]\n" : ""}${log.text || "No output yet.\n"}` };
}

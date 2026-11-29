// Runs text the way every surface of the workflow core does: through runCommand, with a model reading (read.ts) of text the parser
// could not read. The reading's context comes from the items' workflows; `ask <question>` goes to the surface's own route.
import { createHash } from "node:crypto";
import { mergesFor } from "../core/may.ts";
import { loadTrackedRepos } from "../data/control/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import { listWorkflows, loadLinks, loadWorkflowHistory, recordEvents } from "../data/workflow/index.ts";
import type { Db } from "../db/index.ts";
import { actRefusal } from "../github/identity.ts";
import { t } from "../i18n/index.ts";
import { ownedBy } from "../owners.ts";
import { runCommand, type Actor, type CommandInput, type CommandResult } from "../workflow/apply.ts";
import { recommendationText } from "../workflow/status.ts";
import { openRecommendation, shownWorkflow, type Surface } from "../workflow/types.ts";
import { askedQuestion } from "./parse.ts";
import type { ItemRef, Parsed } from "./parsed.ts";
import { askProposal, READ_WAIT_MS, readCommandWith, readingRuns, within, type Reading, type ReadText } from "./read.ts";
import { READ_ITEMS_MAX, READ_TEXT_CHARS, type ReadAsk, type ReadItem } from "./read-ask.ts";
import type { Candidate, ChoiceItem } from "./read-choice.ts";
import { isLive, optionNamed, resolve, type ItemState } from "./resolve.ts";

/** A reading on a surface of the workflow core: what the command needs before it runs, and the surface's route for questions. */
export type RunRead = ReadText & {
  /** Settles what the command needs before it runs (GitHub: the comment unchanged, the PR head at it), or a line saying why it cannot run; may throw to end the command. */
  pin?: (p: Parsed) => Promise<Partial<CommandInput> | string>;
  /** Puts the text to Opus as `ask <text>` (the surface's own route); absent where a surface answers no questions. */
  ask?: (question: string) => Promise<CommandResult>;
};

/** The sender may send commands on every item: a tracked repo, and the act rule (actRefusal) lets them. */
async function mayRead(db: Db, actor: Actor, own: readonly ItemRef[]): Promise<boolean> {
  if (!own.length || !actor.login) return false;
  const tracked = await loadTrackedRepos(db);
  for (const i of own) {
    const [owner, name] = i.repo.includes("/") ? i.repo.split("/", 2) as [string, string] : [null, i.repo];
    if (!tracked.has(name) || (owner !== null && !ownedBy(name, owner))) return false;
    if (await actRefusal(db, actor, name)) return false;
  }
  return true;
}

/** The call's input: the text, and each item's kind, AutoCraft's work on it and an open question with its plan parts (left out on a quiet item). */
async function askOf(db: Db, read: RunRead): Promise<{ ask: ReadAsk; quiet: boolean; choice: ChoiceItem[]; states: ItemState[] }> {
  const refs = read.own.slice(0, READ_ITEMS_MAX).map((i) => ({ repo: i.repo.split("/").pop()!, number: i.number }));
  const keys = refs.map((r) => `${r.repo}#${r.number}`);
  // Quiet over every item of the message, not only those the call describes: one quiet item keeps the text on the sender's own Task Runner.
  const [items, history, quiet] = await Promise.all([loadItems(db, refs, "pr"), loadWorkflowHistory(db, refs), loadQuiet(db, read.own.map((i) => `${i.repo.split("/").pop()!}#${i.number}`))]);
  const out: ReadItem[] = [];
  const choice: ChoiceItem[] = [];
  const states: ItemState[] = [];
  for (const key of keys) {
    const it = items.get(key as never);
    if (!it) continue;
    const all = history.get(key) ?? [];
    const wf = all.findLast((w) => isLive(w)) ?? shownWorkflow(all);
    const rec = isLive(wf) ? openRecommendation(wf) : null;
    const veiled = quiet.has(key);
    const live = isLive(wf);
    states.push({ kind: it.kind === "pr" ? "pr" : "issue", workflow: live ? wf : null, held: wf?.state === "stopped" ? wf : null });
    choice.push({
      kind: it.kind === "pr" ? "pr" : "issue", live, held: wf?.state === "stopped", approved: live && mergesFor(wf) !== null,
      rec: rec ? { text: veiled ? null : recommendationText(rec), merges: rec.merges } : null,
      parts: rec && !veiled ? wf!.plan.filter((p) => p.state === "planned").map((p) => ({ n: p.n, title: p.title })) : [],
    });
    out.push({
      ref: key, kind: it.kind === "pr" ? "pull request" : "issue", work: wf ? wf.state : "not started",
      ...(rec && !veiled ? { question: recommendationText(rec), parts: wf!.plan.filter((p) => p.state !== "dropped").map((p) => ({ n: p.n, title: p.title })) } : {}),
    });
  }
  return { ask: { ...(keys[0] ? { ref: keys[0] } : {}), message: read.text.slice(0, READ_TEXT_CHARS), items: out }, quiet: quiet.size > 0, choice, states };
}

/**
 * What each choice would run on the items, as a key: choices with the same key are one effect (yes and the commands that spell out the
 * open recommendation). A choice that runs nothing on some item, or names no command, has no key.
 */
function effectsOf(cands: readonly Candidate[], states: readonly ItemState[]): Map<string, string> {
  const out = new Map<string, string>();
  if (!states.length) return out;
  for (const c of cands) {
    if (!c.parsed) continue;
    const runs = states.map((st) => resolve(c.parsed!, st));
    if (runs.some((r) => r.kind !== "run")) continue;
    out.set(c.label, JSON.stringify(runs.map((r) => {
      const { how: _h, answers: _a, ...what } = (r as Extract<typeof r, { kind: "run" }>).run;
      return what;
    })));
  }
  return out;
}

/**
 * The command a model reads in the text: Jev's choice when it runs; otherwise Haiku's translation, checked by the parser and scored,
 * when that runs; otherwise Jev's choice to propose (or Haiku's, when Jev gave no answer). Null when there is none or Jev chose none.
 */
export async function readCommand(db: Db, login: string, read: RunRead): Promise<Reading | null> {
  const { ask, quiet, choice, states } = await askOf(db, read);
  return await readCommandWith(db, login, read, { ask, quiet, choice, effects: (cands) => effectsOf(cands, states), asks: !!read.ask });
}

/** Adds the note to every item's line and to the reply. */
function noted(res: CommandResult, note: string): CommandResult {
  const items = res.items.map((o) => ({ ...o, line: `${o.line} ${note}` }));
  return { items, lines: items.length === 1 ? [items[0]!.line] : [...res.lines, note] };
}

/** The text names an option of the open implementation question of the one item, or of the issue whose implementation the PR is, on its own. */
export async function namesOption(db: Db, items: readonly ItemRef[], parsed: Parsed): Promise<boolean> {
  if (parsed.kind !== "ambiguous" || parsed.understood || items.length !== 1) return false;
  const ref = { repo: items[0]!.repo.split("/").pop()!, number: items[0]!.number };
  const [own] = await listWorkflows(db, { live: true, refs: [ref] });
  const issue = own ? null : (await loadLinks(db, { prs: [ref] }))[0];
  const wf = own ?? (issue ? (await listWorkflows(db, { live: true, refs: [{ repo: issue.repo, number: issue.issue }] }))[0] : undefined);
  return !!wf && optionNamed(wf, parsed.rest) !== null;
}

/**
 * Runs text the way every surface does: through runCommand. `ask <question>` goes to `read.ask` where the surface has one. Text the
 * parser could not read, from a sender who may send commands on `read.own`, is read by a model first (see the file comment). `read`
 * null: no reading on this path.
 */
export async function runText(db: Db, actor: Actor, via: Surface, given: CommandInput, read: RunRead | null): Promise<CommandResult> {
  // `ask <question>` is a question on a surface that answers them; `ask author` stays the command.
  const question = read?.ask ? askedQuestion(read.text) : null;
  if (question !== null) return await read!.ask!(question);
  // An ambiguous parse carries no items: on a surface with none of its own, the parser's reply goes on the items the text names.
  const input = given.parsed.kind === "ambiguous" && !given.items.length && read?.named ? { ...given, items: [...read.own] } : given;
  if (input.parsed.kind !== "ambiguous" || !read || !actor.login || !await mayRead(db, actor, read.own)) return await runCommand(db, actor, via, input);
  // An option of the open question named on its own ("2", "go with one archive") answers it as the parser reads it: no model reading.
  if (await namesOption(db, input.items.length ? input.items : read.own, input.parsed)) return await runCommand(db, actor, via, input.items.length ? input : { ...input, items: [...read.own] });
  const reading = await within(read.waitMs ?? READ_WAIT_MS, readCommand(db, actor.login, read));
  // A question on a surface that answers none (the agent, `/autocraft do`) is no reading: nothing to propose there.
  if (!reading || (reading.asks && !read.ask)) return await runCommand(db, actor, via, input);
  const runs = readingRuns(reading, read);
  const hash = createHash("sha256").update(read.text).digest("hex").slice(0, 16);
  const line = t("Read “{command}” from a message ({hash}): {source} {score}, {outcome}.", { command: reading.command, hash, source: reading.source === "jev" ? "Jev" : "Haiku", score: reading.score.toFixed(2), outcome: runs ? t("run") : t("proposed") });
  const at = input.at ?? new Date().toISOString();
  // Logged before the command's own event, which stays the item's latest.
  await recordEvents(db, read.own.map((i) => ({ workflowId: null, repo: i.repo.split("/").pop()!, number: i.number, login: actor.login!, via, kind: "read" as const, parsed: reading.parsed, line, at })));
  const items = input.items.length ? input.items : [...read.own];
  const first = reading.asks ? askProposal(read.text) : reading.command;
  const proposed = reading.also && reading.also !== first ? [first, reading.also] : first;
  if (!runs) return await runCommand(db, actor, via, { ...input, items, proposed });
  if (reading.asks) return noted(await read.ask!(read.text.trim()), t("Read from your words as a question."));
  const note = t("Read from your words as `{command}`.", { command: reading.command });
  const pinned = read.pin ? await read.pin(reading.parsed) : {};
  if (typeof pinned === "string") {
    return noted({ items: items.map((x) => ({ repo: x.repo, number: x.number, outcome: "refused", line: pinned, workflowId: null })), lines: [pinned] }, note);
  }
  const parsed = read.named || reading.parsed.kind === "ambiguous" ? reading.parsed : { ...reading.parsed, items: [] };
  return noted(await runCommand(db, actor, via, { ...input, ...pinned, items, parsed }), note);
}

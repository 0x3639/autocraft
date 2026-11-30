// request(): the one function every surface calls (design 7.3): identify and authorise the actor, read the text into
// commands, apply them as events, return the confirmation line and the item view. Refuses with core-off while core_v2 is off.
//
// Reading (design 6.3): `ask <question>` and `do <instructions>` first, then the parser for plain commands; text it cannot read
// in full goes to Jev's choice, and Haiku reads what Jev is unsure of (read.ts readCommandWith). A reading runs only when Jev
// scores it as exactly what the text asks; anything else runs nothing and the reply says what was understood. A command for
// several items is applied to each separately. On an item with an open question the commands are its answer, unless they only
// set the weight, park the item, take it over or ask about it.
import type { Db } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { canActMany, permKey, PERM_READ_TTL } from "../data/access/index.ts";
import { loadTrackedRepos, setting, SETTINGS } from "../data/control/index.ts";
import { questionsOf, loadQuestion } from "../data/item/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import { actRefusal } from "../github/identity.ts";
import { ownedBy } from "../owners.ts";
import { loadFacts } from "../item/facts.ts";
import { reduceItem } from "../item/reduce.ts";
import { loadRouteView, ownRunner } from "../runner/core-route.ts";
import { view } from "../item/view.ts";
import { itemId, type By, type Facts, type ItemEvent, type ItemKey, type Part, type Question, type Reduced, type RunnerFacts, type RunnerWhy, type View } from "../item/contract.ts";
import type { CommandPart, ItemRef, Parsed } from "./parsed.ts";
import { answersQuestion, applicable, applyCommands } from "./apply.ts";
import type { Command, ItemResult, Reader, Reading, RefusedCode, Request, RequestResult } from "./contract.ts";
import { askedQuestion, parse, withoutMention } from "./parse.ts";
import { readCommandWith, readingRuns, READ_BACKGROUND_WAIT_MS, READ_WAIT_MS, within, type ReadContext, type ReadDeps, type ReadText } from "./read.ts";
import type { ChoiceItem } from "./read-choice.ts";
import type { ReadItem } from "./read-ask.ts";
import { partsMatching } from "./parts.ts";

/** The data request() reads and the reducer it hands events to; tests replace them. */
export type RequestStore = {
  enabled(db: Db): Promise<boolean>;
  tracked(db: Db): Promise<ReadonlySet<string>>;
  facts(db: Db, item: ItemKey, now: string): Promise<Facts | null>;
  question(db: Db, id: number): Promise<Question | null>;
  questions(db: Db, item: ItemKey): Promise<Question[]>;
  quiet(db: Db, items: ItemKey[]): Promise<ReadonlySet<string>>;
  /** Why the actor may not send commands on the repo, or null. */
  refusal(db: Db, login: string, repo: string, canWrite: ((repo: string) => Promise<boolean>) | undefined): Promise<{ code: RefusedCode; line: string } | null>;
  reduce(db: Db, event: ItemEvent): Promise<Reduced>;
  view(db: Db, item: ItemKey): Promise<View | null>;
  /** Whether the sender's own Task Runner can take their `do` of this form on the repo now (core-route.ts ownRunner), and why not. */
  ownRunner(db: Db, login: string, repo: string, form: "push" | "read-only"): Promise<RunnerFacts>;
};

export type RequestOptions = {
  /** The surface's live write check of the sender (a GitHub comment's permission, the dashboard user's); else the cached permission. */
  canWrite?: (repo: string) => Promise<boolean>;
  /** The app's mention names: a leading `@<slug>` is not part of the command. */
  slug?: string | readonly string[];
  /** The model readers; false reads with the parser only. */
  readers?: ReadDeps | false;
  now?: () => string;
  store?: Partial<RequestStore>;
};

const refusalLines: Record<string, (login: string, repo: string) => string> = {
  "no-login": (login) => t("{login} has no AutoCraft login. Sign in to AutoCraft to send commands.", { login }),
  "no-role": () => t("Only maintainers and operators send commands to AutoCraft."),
  "no-write": (login, repo) => t("{login} has no write access to {repo}.", { login, repo }),
  "box-identity": () => t("Commands wait until AutoCraft acts on GitHub as the person, through the GitHub App."),
};

const STORE: RequestStore = {
  enabled: async (db) => SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name)),
  tracked: async (db) => new Set((await loadTrackedRepos(db)).keys()),
  facts: loadFacts,
  question: loadQuestion,
  questions: questionsOf,
  quiet: async (db, items) => loadQuiet(db, items.map((i) => itemId(i))),
  refusal: async (db, login, repo, canWrite) => {
    const cached = async (r: string): Promise<boolean> =>
      (await canActMany(db, [{ login, repo: r }], { identity: "app", mode: "cached", maxAgeMs: PERM_READ_TTL })).get(permKey(login, r))?.ok === true;
    const why = await actRefusal(db, { login, canWrite: canWrite ?? cached }, repo);
    if (!why) return null;
    return { code: why === "no-login" ? "not-signed-in" : "no-write-access", line: refusalLines[why]!(login, repo) };
  },
  reduce: reduceItem,
  view,
  ownRunner: async (db, login, repo, form) => ownRunner(await loadRouteView(db, Date.now()), login, repo, "do", form),
};

/** Why a sender's `do` cannot run: it runs only on their own Task Runner (a conversation turn, design 7.2). */
const NO_RUNNER_LINES: Partial<Record<RunnerWhy, () => string>> = {
  offline: () => t("Nothing runs: questions and `do` requests run on your own Task Runner, and none of yours is connected. Connect a Task Runner to talk to the model."),
  "quota-held": () => t("Nothing runs: questions and `do` requests run on your own Task Runner, and yours is at its usage limit."),
  "login-refresh": () => t("Nothing runs: questions and `do` requests run on your own Task Runner, and yours is renewing its model login. Send it again in a few minutes."),
  "no-model": () => t("Nothing runs: questions and `do` requests run on your own Task Runner, and yours offers no model they need."),
};
const noRunnerLine = (why: RunnerWhy | undefined): string =>
  (why && NO_RUNNER_LINES[why]?.()) ?? t("Nothing runs: questions and `do` requests run on your own Task Runner, and yours is not ready.");

/**
 * Surfaces where the sender waits for the reply: a `do` their own Task Runner cannot take is refused at once. A GitHub comment's
 * `do` waits on the item for their runner instead, and the CLI is the operator's.
 */
const LIVE_SURFACES: ReadonlySet<Request["via"]> = new Set(["dashboard", "discord", "agent"]);

const refOf = (k: ItemKey): string => `${k.repo}#${k.number}`;
const sameItem = (a: ItemKey, b: ItemKey): boolean => a.repo === b.repo && a.number === b.number;

/** The tracked repo a written name (`name` or `owner/name`) is, or null. */
function trackedRepo(tracked: ReadonlySet<string>, written: string): string | null {
  const [owner, name] = written.includes("/") ? written.split("/", 2) as [string, string] : [null, written];
  if (!tracked.has(name)) return null;
  return owner === null || ownedBy(name, owner) ? name : null;
}

/** `do <instructions>` (also `do: …`): free-form work that may push (design 7.2). */
const DO_RE = /^do\b\s*:?\s*(\S[\s\S]*)$/i;

/** What the text says without a model: a question, free-form work, the parser's commands, or what it could not read. */
type Plain =
  | { kind: "parsed"; parsed: Exclude<Parsed, { kind: "ambiguous" }>; items: ItemRef[] }
  | { kind: "do"; instructions: string; form: "push" | "read-only" }
  | { kind: "ambiguous"; parsed: Extract<Parsed, { kind: "ambiguous" }> };

function readPlain(text: string, o: { slug?: string | readonly string[]; repo?: string; chat: boolean }): Plain {
  const said = (o.slug ? withoutMention(text, o.slug) : text).trim();
  const question = askedQuestion(said);
  if (question !== null) return { kind: "do", instructions: question, form: "read-only" };
  const free = DO_RE.exec(said);
  if (free) return { kind: "do", instructions: free[1]!.trim(), form: "push" };
  const parsed = parse(said, { ...(o.repo ? { repo: o.repo } : {}) });
  if (parsed.kind !== "ambiguous") return { kind: "parsed", parsed, items: parsed.items ?? [] };
  // In an item's chat, text the parser reads as nothing that holds a question mark is a question to the model.
  if (o.chat && !parsed.understood && said.includes("?")) return { kind: "do", instructions: said, form: "read-only" };
  return { kind: "ambiguous", parsed };
}

/**
 * The parser's reading as commands. A fix's words that name one open part of the item fix that part; other words are
 * instructions, run as a `do` task. `review` beside `merge` is `review and merge`; `implement` beside it is `implement and merge`.
 */
export function commandsOf(p: Exclude<Parsed, { kind: "ambiguous" }>, o: { repo: string; parts: readonly Part[] | null }): Command[] {
  if (p.kind === "yes") return [{ word: "yes" }, ...(p.weight === undefined ? [] : [{ word: "weight", weight: p.weight } as const])];
  const words = new Set(p.parts.map((x) => x.word));
  const out: Command[] = p.yes ? [{ word: "yes" }] : [];
  let fix: Extract<Command, { word: "fix" }> | null = null;
  const fixPart = (n: number): void => {
    if (!fix) out.push(fix = { word: "fix", parts: [] });
    if (fix.parts && !fix.parts.includes(n)) fix.parts.push(n);
  };
  for (const x of p.parts as CommandPart[]) {
    switch (x.word) {
      case "review": if (!words.has("merge")) out.push({ word: "review" }); break;
      case "no-merge": if (!words.has("review")) out.push({ word: "review" }); break;
      case "merge": if (!words.has("implement")) out.push({ word: "merge", fullReview: words.has("review") }); break;
      case "implement": out.push({ word: "implement", thenMerge: words.has("merge"), ...(x.args ? { instructions: x.args } : {}) }); break;
      case "fix-up": out.push({ word: "fix", parts: null }); break;
      case "fix": {
        if (typeof x.part === "number") { fixPart(x.part); break; }
        const found = o.parts ? partsMatching(o.parts, x.part, ["planned", "listed"]) : [];
        if (found.length === 1) fixPart(found[0]!.n);
        else out.push({ word: "do", instructions: x.text ?? x.part, form: "push" });
        break;
      }
      case "drop": out.push({ word: "drop", part: x.part }); break;
      case "ask-author": out.push({ word: "ask-author", ...(x.args ? { words: x.args } : {}) }); break;
      case "close":
        out.push(x.reason
          ? { word: "close", reason: x.reason.as === "duplicate" ? { as: "duplicate", of: { repo: x.reason.of.repo?.split("/").pop() ?? o.repo, number: x.reason.of.number } } : { as: x.reason.as } }
          : { word: "close" });
        break;
      case "weight": out.push({ word: "weight", weight: x.weight }); break;
      case "autorepin": {
        const c: Command = { word: "autorepin" };
        if (x.args) Object.assign(c, { target: x.args });
        out.push(c);
        break;
      }
      case "ignore": if (x.args) out.push({ word: "ignore", target: x.args }); break;
      case "backlog": case "hold": case "resume": case "take": case "release": out.push({ word: x.word }); break;
    }
  }
  return out;
}

const ambiguousReply = (p: Extract<Parsed, { kind: "ambiguous" }>, text: string): string =>
  p.understood
    ? t("I read “{understood}”, but not “{rest}”. Nothing runs: send it again in other words.", { understood: p.understood, rest: p.rest })
    : t("I could not read “{rest}” as a command. Nothing runs.", { rest: (p.rest || text).slice(0, 200) });

/** What the readers see of one item, from its facts (read.ts ReadContext). */
function readItemOf(f: Facts, veiled: boolean): { read: ReadItem; choice: ChoiceItem } {
  const row = f.row;
  const q = f.question?.state === "open" ? f.question : null;
  const parts = veiled ? [] : row.parts.filter((p) => p.state === "planned" || p.state === "listed").map((p) => ({ n: p.n, title: p.title }));
  return {
    read: { ref: refOf(f.item), kind: row.kind === "pr" ? "pull request" : "issue", work: row.goal === null ? "not started" : row.state, ...(q && !veiled ? { question: q.text, parts } : {}) },
    choice: {
      kind: row.kind, live: row.goal !== null && row.state !== "merged" && row.state !== "closed", held: row.parked !== null, approved: row.approved !== null,
      rec: q ? { text: veiled ? null : q.text, merges: q.recommendation.some((c) => c.word === "merge") } : null, parts: q ? parts : [],
    },
  };
}

type Target = { key: ItemKey; facts: Facts };

/** The model reading of text the parser could not read, on the targets; null when no reader gave one in time. */
async function modelReading(db: Db, req: Request, s: RequestStore, o: RequestOptions, targets: Target[]): Promise<Reading> {
  const plainReply = (p: Extract<Parsed, { kind: "ambiguous" }>): Reading => ({ kind: "ambiguous", understood: p.understood, rest: p.rest, reply: ambiguousReply(p, req.text) });
  const parsed = parse((o.slug ? withoutMention(req.text, o.slug) : req.text).trim(), targets[0] ? { repo: targets[0].key.repo } : {});
  const fallback = plainReply(parsed.kind === "ambiguous" ? parsed : { kind: "ambiguous", understood: "", rest: req.text });
  if (o.readers === false || !targets.length) return fallback;
  const quiet = await s.quiet(db, targets.map((x) => x.key));
  const seen = targets.map((x) => readItemOf(x.facts, quiet.has(itemId(x.key))));
  const read: ReadText = {
    text: req.text, own: targets.map((x) => x.key), named: req.on === null && !req.items.length,
    waitMs: req.via === "github" ? READ_BACKGROUND_WAIT_MS : READ_WAIT_MS,
    parse: { repo: targets[0]!.key.repo, ...(o.slug ? { slug: o.slug } : {}) }, ...(o.readers ? { deps: o.readers } : {}),
  };
  const ctx: ReadContext = { ask: { ref: refOf(targets[0]!.key), message: req.text, items: seen.map((x) => x.read) }, quiet: quiet.size > 0, choice: seen.map((x) => x.choice), asks: true };
  const reading = await within(read.waitMs!, readCommandWith(db, req.actor.login, read, ctx));
  if (!reading) return fallback;
  const reader: Reader = reading.source;
  if (readingRuns(reading, read)) {
    if (reading.asks) return { kind: "commands", commands: [{ word: "do", instructions: req.text.trim(), form: "read-only" }], items: [], reader, score: reading.score };
    if (reading.parsed.kind !== "ambiguous") {
      const one = targets.length === 1 ? targets[0]!.facts.row.parts : null;
      return { kind: "commands", commands: commandsOf(reading.parsed, { repo: targets[0]!.key.repo, parts: one }), items: [], reader, score: reading.score };
    }
  }
  const proposed = reading.asks ? `ask ${req.text.trim().slice(0, 200)}` : reading.command;
  const reply = reading.also && reading.also !== proposed
    ? t("I read this as `{command}`, or perhaps `{also}`. Nothing runs: send the one you mean.", { command: proposed, also: reading.also })
    : t("I read this as `{command}`. Nothing runs: send `{command}` to run it.", { command: proposed });
  return { kind: "ambiguous", understood: proposed, rest: req.text, reply };
}

/** Reads the text: the parser for plain commands, Jev for the rest, Haiku for what Jev is unsure of (design 6.3). */
export async function readText(db: Db, req: Request, o: RequestOptions = {}): Promise<Reading> {
  const s = { ...STORE, ...o.store };
  const now = o.now?.() ?? new Date().toISOString();
  const tracked = await s.tracked(db);
  const targets: Target[] = [];
  for (const k of req.items.length ? req.items : req.on ? [req.on] : []) {
    const repo = trackedRepo(tracked, k.repo);
    const facts = repo ? await s.facts(db, { repo, number: k.number }, now) : null;
    if (facts) targets.push({ key: facts.item, facts });
  }
  return await readTargets(db, req, s, o, targets);
}

async function readTargets(db: Db, req: Request, s: RequestStore, o: RequestOptions, targets: Target[]): Promise<Reading> {
  const repo = targets[0]?.key.repo ?? req.on?.repo;
  const plain = readPlain(req.text, { ...(o.slug ? { slug: o.slug } : {}), ...(repo ? { repo } : {}), chat: req.via === "dashboard" && req.on !== null });
  if (plain.kind === "do") return { kind: "commands", commands: [{ word: "do", instructions: plain.instructions, form: plain.form }], items: [], reader: "parser" };
  if (plain.kind === "parsed") {
    const one = targets.length === 1 ? targets[0]!.facts.row.parts : null;
    const items = plain.items.map((i) => ({ repo: i.repo.split("/").pop()!, number: i.number }));
    return { kind: "commands", commands: commandsOf(plain.parsed, { repo: repo ?? "", parts: one }), items, reader: "parser" };
  }
  return await modelReading(db, req, s, o, targets);
}

/** The refusal of a whole request: nothing to act on, or every item refused (the first item's code, every item's line). */
const refused = (code: RefusedCode, line: string): RequestResult => ({ kind: "refused", code, line });

/** A yes, or a request naming a question, that has no open question to answer: why, or null when it does. */
async function questionRefusal(db: Db, s: RequestStore, req: Request, f: Facts, commands: Command[]): Promise<{ code: RefusedCode; line: string } | null> {
  const open = f.question?.state === "open" ? f.question : null;
  const gone = (q: Question): { code: RefusedCode; line: string } | null => {
    if (q.state === "answered" && q.answer) return { code: "already-answered", line: t("{login} answered this question already. Send hold to stop the work on {ref}.", { login: q.answer.by.login, ref: refOf(f.item) }) };
    if (q.state === "withdrawn") return { code: "not-applicable", line: t("That question on {ref} was withdrawn: {why}.", { ref: refOf(f.item), why: q.withdrawn?.why ?? "" }) };
    return null;
  };
  if (req.questionId !== undefined && open?.id !== req.questionId && answersQuestion(commands)) {
    const asked = await s.question(db, req.questionId);
    const why = asked ? gone(asked) : null;
    if (why) return why;
  }
  if (!open && !f.row.parked && commands.some((c) => c.word === "yes")) {
    const last = (await s.questions(db, f.item)).at(-1);
    return (last && gone(last)) ?? { code: "not-applicable", line: t("There is no open question on {ref} to answer.", { ref: refOf(f.item) }) };
  }
  return null;
}

export async function request(db: Db, req: Request, o: RequestOptions = {}): Promise<RequestResult> {
  const s = { ...STORE, ...o.store };
  if (!await s.enabled(db)) return refused("core-off", t("AutoCraft's new core is not switched on yet."));
  const login = req.actor.login;
  if (!login) return refused("not-signed-in", t("Sign in to AutoCraft to send commands."));
  const now = req.at ?? o.now?.() ?? new Date().toISOString();
  const by: By = { login, at: now, via: req.via };

  // The items: a list in the text, else the selected rows, else the item the text was written on.
  const tracked = await s.tracked(db);
  const plain = readPlain(req.text, { ...(o.slug ? { slug: o.slug } : {}), ...(req.on ? { repo: req.on.repo } : {}), chat: false });
  const written = plain.kind === "parsed" && plain.items.length ? plain.items : req.items.length ? req.items : req.on ? [req.on] : [];
  if (!written.length) return refused("not-found", t("Name the item: write the command on it, or list it after a colon (merge: repo#12)."));
  const results: ItemResult[] = [];
  const targets: Target[] = [];
  for (const w of written) {
    const repo = trackedRepo(tracked, w.repo);
    const key = { repo: repo ?? w.repo.split("/").pop()!, number: w.number };
    if (targets.some((x) => sameItem(x.key, key)) || results.some((x) => sameItem(x.item, key))) continue;
    if (!repo) { results.push({ item: key, ok: false, code: "not-tracked", line: t("AutoCraft does not track {repo}.", { repo: w.repo }) }); continue; }
    const no = req.via === "cli" ? null : await s.refusal(db, login, repo, o.canWrite);
    if (no) { results.push({ item: key, ok: false, ...no }); continue; }
    const facts = await s.facts(db, key, now);
    if (!facts) { results.push({ item: key, ok: false, code: "not-found", line: t("AutoCraft has no record of {ref}.", { ref: refOf(key) }) }); continue; }
    targets.push({ key, facts });
  }
  if (!targets.length) return refused((results[0] as Extract<ItemResult, { ok: false }>).code, results.map((x) => x.line).join(" "));

  const reading = await readTargets(db, req, s, o, targets);
  const eventKey = req.replyTo ? `request:${req.via}:${req.replyTo}` : undefined;
  if (reading.kind === "ambiguous") {
    // An ambiguous answer runs nothing; it is kept in the history of the question it was meant for.
    for (const x of targets) {
      const q = x.facts.question?.state === "open" ? x.facts.question : null;
      if (q) await s.reduce(db, { item: x.key, at: now, ...(eventKey ? { key: eventKey } : {}), kind: "answer", by, questionId: q.id, text: req.text, commands: null });
    }
    return { kind: "ambiguous", reading, line: reading.reply };
  }

  const note = reading.reader === "parser" ? "" : ` ${t("Read from your words as {commands}.", { commands: reading.commands.map((c) => c.word).join(", ") })}`;
  const asks = reading.commands.filter((c): c is Extract<Command, { word: "do" }> => c.word === "do");
  for (const { key, facts } of targets) {
    const row = facts.row;
    const no = await questionRefusal(db, s, req, facts, reading.commands);
    if (no) { results.push({ item: key, ok: false, ...no }); continue; }
    if (asks.length && LIVE_SURFACES.has(req.via)) {
      const own = await s.ownRunner(db, login, key.repo, asks.some((c) => c.form === "push") ? "push" : "read-only");
      if (!own.ready) { results.push({ item: key, ok: false, code: "no-runner", line: noRunnerLine(own.why) }); continue; }
    }
    const ok = applicable(row, reading.commands);
    if (!ok.ok) { results.push({ item: key, ok: false, code: "not-applicable", line: ok.line }); continue; }
    const question = facts.question?.state === "open" ? facts.question : null;
    const head = facts.kind === "pr" ? facts.github.head : null;
    // The head the person saw is the one a start accepts; without the surface's, the head when the request arrived.
    const seen = facts.kind === "pr" ? req.head ?? head : null;
    const applied = applyCommands(row, reading.commands, by, { question, head, seenHead: seen, live: facts.live, author: facts.github.author, ...(req.replyTo && req.via !== "github" ? { replyRef: req.replyTo } : {}) });
    const base = { item: key, at: now, ...(eventKey ? { key: eventKey } : {}), ...(seen ? { head: seen } : {}), by, text: req.text, commands: reading.commands };
    await s.reduce(db, question && answersQuestion(reading.commands) ? { ...base, kind: "answer", questionId: question.id } : { ...base, kind: "command" });
    const v = await s.view(db, key);
    results.push(v ? { item: key, ok: true, commands: reading.commands, line: applied.line + note, view: v } : { item: key, ok: false, code: "not-found", line: t("AutoCraft has no record of {ref}.", { ref: refOf(key) }) });
  }
  if (!results.some((x) => x.ok)) return refused((results[0] as Extract<ItemResult, { ok: false }>).code, results.map((x) => x.line).join(" "));
  return { kind: "applied", reading, items: results };
}

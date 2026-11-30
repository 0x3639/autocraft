// What the v2 handlers share: the state fields copied from a View, the redaction of text a reader may not see, and the item cards.
import type { ItemKey, View } from "../../../item/contract.ts";
import type { ItemCardFacts } from "../../../data/views/core-items.ts";
import { readerOf, type Reader } from "./reader.ts";
import type { Db } from "../../../db/index.ts";
import type { Req } from "../../types.ts";
import { blankIfHidden } from "../visible.ts";
import type { ItemFacts, QuestionShape, StateFields } from "./shapes.ts";

export const refOf = (i: ItemKey): string => `${i.repo}#${i.number}`;

export const stateFields = (v: View): StateFields => ({
  label: v.label, line: v.line, delayed: v.delayed, state: v.state, goal: v.goal, fullReview: v.fullReview, weight: v.weight, people: v.people, queue: v.queue, task: v.task,
});

export const questionShape = (q: NonNullable<View["question"]>): QuestionShape => ({ id: q.id, kind: q.kind, text: q.text, yesRuns: q.yesRuns, yesLine: q.yesLine, options: q.options });

const NO_CARD: ItemCardFacts = { title: "", author: null, url: null, githubState: "", draft: false, createdAt: null, updatedAt: null, head: null };
export const factsOf = (card: ItemCardFacts | undefined): ItemFacts => { const { head: _head, ...facts } = card ?? NO_CARD; return facts; };

/** The head of the pull request the page shows, which the page sends back with a request; none for a veiled item. */
export const headOf = (card: ItemCardFacts | undefined, quiet: boolean): string | null => (quiet ? null : card?.head ?? null);

/** A quiet pull request is veiled for a reader without internals: no title, text or history, only the label. */
export const veiled = (r: Reader, i: ItemKey): boolean => r.quiet.has(refOf(i));

export const veilFacts = (f: ItemFacts): ItemFacts => ({ ...f, title: "", url: null });
/** A quiet row also shows no labels, linked item, size, CI state or duplicate mark. */
export const veilRowFacts = <T extends { labels: string[]; linked: number | null; size: string | null; ci: string | null; duplicate: boolean }>(f: T): T =>
  ({ ...f, labels: [], linked: null, size: null, ci: null, duplicate: false });
export const veilState = <T extends StateFields>(s: T): T => ({ ...s, line: s.label });

/** The state fields as the reader may read them: the label only for a quiet pull request, and for a line that names a repo hidden from the reader. */
export const stateFor = <T extends StateFields>(s: T, r: Reader, quiet: boolean): T => (quiet || blankIfHidden(s.line, r.hidden) === "" ? veilState(s) : s);

export async function reader(db: Db, req: Req): Promise<Reader> {
  return readerOf(db, req);
}

/** History lines a reader without internals does not see: a lost task and a failed effect carry raw infrastructure error text. */
export const historyFor = <T extends Pick<View["history"][number], "kind">>(history: T[], staff: boolean): T[] =>
  staff ? history : history.filter((h) => h.kind !== "run-lost" && h.kind !== "effect-failed");

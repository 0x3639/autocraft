// A question that comes back after its cause closed it by itself at the same head is the same question to the people asked: it returns to
// their inbox and the item's state line, and nobody is pinged or alerted again, nor does a new comment or Discord message go out. Only a
// question whose content (recommendation, options, parts) changed is notified again, and at most once a day. The notices key a question by
// questionAt(): the workflow's rec_at, or the time of the question last notified in that chain. No imports beyond types: the web build may use it.
import type { ClosedWaits, ItemWorkflow, Recommendation } from "./types.ts";

const DAY_MS = 86_400_000;

/** The name under which a question's cause closes by itself (ItemWorkflow.closedWaits): a plan wait, or a lane step's failures; null for the causes that settle for good. */
export const closeKey = (c: Recommendation["cause"]): string | null => (c?.code === "wait" ? c.wait : c?.code === "lane-failed" ? `lane:${c.lane}` : null);
/** The head a cause's close is recorded at: a lane step's failures at the head they failed at, every other cause at the question's head. */
export const closeHead = (c: Recommendation["cause"], head: string | null): string | null => (c?.code === "lane-failed" ? c.head : head);

/** What a person reads of the question, as a short hash: the recommendation without its cause, and the plan's parts and options. */
export function questionDigest(wf: Pick<ItemWorkflow, "rec" | "plan">): string {
  const { cause: _, ...rec } = wf.rec ?? ({} as Recommendation);
  const text = JSON.stringify([rec, wf.plan.map((p) => [p.n, p.title, p.option ?? null, p.state])]);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

type Asked = Pick<ItemWorkflow, "rec" | "recAt" | "recHead" | "plan" | "closedWaits">;

/** The time the notices key the open question by: the earlier question's when this one came back as it was, or changed within a day of that one's notice. */
export function questionAt(wf: Asked): string | null {
  const c = wf.closedWaits, last = c?.last;
  if (!last || !wf.rec || wf.recAt === null) return wf.recAt;
  const k = closeKey(wf.rec.cause);
  if (k === null || c.head !== closeHead(wf.rec.cause, wf.recHead) || !c.waits.includes(k)) return wf.recAt;
  if (questionDigest(wf) === last.digest) return last.at;
  return Date.parse(wf.recAt) - Date.parse(last.at) < DAY_MS ? last.at : wf.recAt;
}

/** The chain record a question leaves when its cause closes it by itself: its content and the time its chain was last notified. */
export const closedChain = (wf: Asked): NonNullable<ClosedWaits["last"]> | undefined => {
  const at = questionAt(wf);
  return at === null ? undefined : { digest: questionDigest(wf), at };
};

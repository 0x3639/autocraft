// Writes the status comment of a started item (design 3.6, 7.3): the sender of the `status-comment` effect, and the pass that
// queues the effect for every started item whose rendered line differs from the posted one. No timer: the pass runs when an
// item changed (the reducer's effects) and in the sweep. A comment written under the repo's grant, as the app; one deleted on
// GitHub is not posted again, and one showing the merged or closed line is final until the item is open and started again.
import type { Db } from "../db/index.ts";
import { guardRepo } from "../github/guard.ts";
import { loadStatusRows, saveStatusComments, type StatusRow } from "../data/github/index.ts";
import { statusCandidates } from "../data/item/index.ts";
import { enqueue } from "../effects/outbox.ts";
import type { Effect, EffectRow } from "../effects/contract.ts";
import { exec as realExec, type Exec } from "../github/exec.ts";
import { appSlug } from "../github/identity.ts";
import { mentionName, shownMention } from "../github/slugs.ts";
import { ghComment, ghEditComment, type Writer } from "../github/write.ts";
import { envVar } from "../env.ts";
import { AUTO_RULE, itemId, type ItemKey, type View } from "../item/contract.ts";
import { view } from "../item/view.ts";
import { statusText } from "./status.ts";

export const ACTOR = "pr-status";
type StatusEffect = Extract<Effect, { kind: "status-comment" }>;

const commentIdOf = (stdout: string): string | null => /#issuecomment-(\d+)/.exec(stdout)?.[1] ?? null;
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, 200);
const hash = (s: string): string => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
};

/** What the comment shows now for an item, from its view; null when the item has no row. */
export async function statusFor(db: Db, item: ItemKey, now?: string): Promise<ReturnType<typeof statusText> | null> {
  const v = await view(db, item, now ? { now } : {});
  return v ? await statusOf(db, v, now) : null;
}

async function statusOf(db: Db, v: View, _now?: string): Promise<ReturnType<typeof statusText>> {
  const slug = shownMention(appSlug(), await mentionName(db));
  return statusText(v, { slug, base: envVar("BASE_URL")?.replace(/\/+$/, "") || null });
}

/**
 * Queues a `status-comment` effect for each candidate item (src/data/item/index.ts statusCandidates: a posted comment that
 * is not final, or an open started item with none yet) whose line differs from the posted one; `o` narrows the candidates to
 * rows changed since a time or named items. Only candidates are rendered. The key holds the line's hash, so a pass that
 * runs twice queues it once. Returns how many were queued.
 */
export async function queueStatusEffects(db: Db, at: string, o: { changedSince?: string; items?: readonly ItemKey[] } = {}): Promise<number> {
  const effects: Effect[] = [];
  for (const { item, line } of await statusCandidates(db, o)) {
    const v = await view(db, item, { now: at });
    // Started: a person (or the automatic rule) gave it a goal, or it has a comment already.
    if (!v || (v.state === "idle" && v.goal === null && line === null)) continue;
    const s = await statusOf(db, v, at);
    if (line === s.line) continue;
    effects.push({ item, as: null, key: `status:${itemId(item)}:${hash(s.line)}`, kind: "status-comment", line: s.line, body: s.body });
  }
  return effects.length ? (await enqueue(db, effects, at)).length : 0;
}

const byPerson = (login: string | null | undefined): boolean => !!login && login !== AUTO_RULE;

/** The sender of the `status-comment` effect (install it with installEffectWriters). */
export async function writeStatusComment(db: Db, e: StatusEffect, row: EffectRow, o: { exec?: Exec; mint?: Writer["mint"]; now?: () => Date; runId?: string } = {}): Promise<{ commentId: string | null }> {
  const { repo, number } = e.item;
  const prev = (await loadStatusRows(db, repo)).find((r) => r.number === number) ?? null;
  // Deleted on GitHub (final with no comment id): never posted again.
  if (prev?.final && prev.comment_id === null && prev.line !== null) return { commentId: null };
  const at = (o.now?.() ?? new Date()).toISOString();
  const v = await view(db, e.item);
  // An item a person started or approved needs neither switch for its comment: their start is its approval. The automatic rule is not a person.
  const g = await guardRepo(db, repo, "status", "pipeline", undefined, { members: [{ ok: byPerson(v?.people.startedBy) || byPerson(v?.people.approvedBy) }] });
  if ("refused" in g) throw new Error(g.refused);
  const issue = v?.kind === "issue";
  const w: Writer = { db, login: ACTOR, ...(o.mint ? { mint: o.mint } : {}) };
  const run = o.exec ?? realExec;
  const details = { run: o.runId ?? `effect:${row.id}`, line: e.line.split("\n")[0]! };
  const r = prev?.comment_id
    ? await ghEditComment(w, g, run, "pr-status-comment-edit", { repo, number, commentId: prev.comment_id }, { by: "fixed" }, e.body, details)
    : await ghComment(w, g, run, "pr-status-comment", { repo, number, pr: !issue }, { by: "fixed" }, e.body, details);
  if (r.code !== 0) {
    if (prev?.comment_id && /404|not found/i.test(`${r.stderr} ${r.stdout}`)) {
      // Deleted on GitHub: final with no comment id, never posted again on this item.
      await saveStatusComments(db, [{ ...(prev as StatusRow), comment_id: null, final: 1, failures: 0, retry_at: null, updated_at: at }]);
      return { commentId: null };
    }
    throw new Error(oneLine(r.stderr || r.stdout) || `exit code ${r.code}`);
  }
  const commentId = prev?.comment_id ?? commentIdOf(r.stdout);
  const base: StatusRow = prev ?? { repo, number, comment_id: null, author: null, line: null, steps: "[]", final: 0, failures: 0, retry_at: null, updated_at: at, pinged: null, ping_failures: 0 };
  await saveStatusComments(db, [{ ...base, comment_id: commentId, line: e.line, final: v?.state === "merged" || v?.state === "closed" ? 1 : 0, failures: 0, retry_at: null, updated_at: at }]);
  return { commentId };
}

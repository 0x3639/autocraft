// The level a queued call sorts by in the claim order (agents/call.ts sortQueue): the weight of started work, or its priority band.
import { loadRankScores } from "../data/triage/index.ts";
import { loadItemRows } from "../data/item/index.ts";
import { TERMINAL_STATES } from "../item/contract.ts";
import type { Db } from "../db/index.ts";
import { LEVELS } from "../priority/score.ts";
import { bandOf, DEFAULT_BAND } from "../rank/level.ts";

/** Started items go before items nobody started, heavier ones first; the priority band orders the rest. */
export const claimLevel = (weight: number | null, band: number): number => (weight === null ? band : LEVELS.length - 1 + weight);

/** The claim level of each item (an unrated item counts as P2), keyed "repo#number". */
export async function claimLevels(db: Db, refs: readonly { repo: string; number: number }[]): Promise<Map<string, number>> {
  const keys = refs.map((r) => ({ repo: r.repo, number: r.number }));
  const [ranks, rows] = await db.together(() => Promise.all([loadRankScores(db, keys), loadItemRows(db, keys)]));
  // Started work: an item the item core holds with a goal, not yet merged or closed.
  const weights = new Map([...rows].filter(([, r]) => r.goal !== null && !TERMINAL_STATES.includes(r.state)).map(([k, r]) => [k, r.weight]));
  return new Map(keys.map((r) => {
    const key = `${r.repo}#${r.number}`;
    return [key, claimLevel(weights.get(key) ?? null, bandOf(ranks.get(key)))];
  }));
}

/** The claim level of a call about `item`, the default band without one. */
export async function callLevel(db: Db, item: { repo: string; number: number } | undefined): Promise<number> {
  return item ? (await claimLevels(db, [item])).get(`${item.repo}#${item.number}`)! : DEFAULT_BAND;
}

// The cut-over migration (design 10.4): copies only what people decided (goal, approval, parts, holds, open questions a
// person must answer, the author ask, the implementation PR link) and lets next() derive the rest. Idempotent. T1.12.
import type { Db } from "../db/index.ts";
import type { ItemKey, State } from "./contract.ts";
import { notBuilt } from "./not-built.ts";

export type MigrationRow = { item: ItemKey; from: string; goal: string | null; state: State; line: string };
export type MigrationReport = { items: number; byState: Partial<Record<State, number>>; rows: MigrationRow[]; dryRun: boolean };

export async function migrate(db: Db, o: { dryRun: boolean; now: string }): Promise<MigrationReport> {
  return notBuilt("migrate");
}

// Rollback (design 10.5): writes every command and answer people gave since the switch (from item_events) back as
// workflow rows the old core understands. T1.12.
import type { Db } from "../db/index.ts";
import type { ItemKey } from "./contract.ts";
import { notBuilt } from "./not-built.ts";

export type ExportReport = { items: number; written: { item: ItemKey; what: string }[]; skipped: { item: ItemKey; why: string }[]; dryRun: boolean };

export async function exportIntent(db: Db, o: { since: string; dryRun: boolean }): Promise<ExportReport> {
  return notBuilt("exportIntent");
}

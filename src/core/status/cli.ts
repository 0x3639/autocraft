// `autocraft-server status`: the item states the planner derives in shadow (item_status), its faults and the rows past their deadline.
import { loadItemStatusRows, loadStatusHealth, type ItemStatusRow } from "../../data/planner/status.ts";
import { openDb } from "../../db/open.ts";
import { INVARIANTS, type Invariant } from "./derive.ts";

const line = (r: ItemStatusRow, nowMs: number): string => {
  const what = [r.step, r.resource ?? r.external, r.executorKind ? `${r.executorKind} ${r.executorId ?? "-"}` : null].filter(Boolean).join(" ");
  const late = r.deadlineAt !== null && r.state !== "fault" && Date.parse(r.deadlineAt) < nowMs ? ` | past deadline ${r.deadlineAt.slice(0, 16)}` : "";
  const inv = r.invariant ? ` | ${r.invariant} (${INVARIANTS[r.invariant as Invariant] ?? "?"})` : "";
  return `${r.state.padEnd(9)} ${r.repo}#${r.number} ${what || "-"}${r.who ? ` | ${r.who}` : ""} | since ${r.since.slice(0, 16)}${late}${inv} | ${r.detail ?? "-"}`;
};

/** `repo#n` or `owner/repo#n`. */
const refOf = (s: string): [string, number] | null => {
  const m = /^(.+)#(\d+)$/.exec(s);
  return m ? [m[1]!, Number(m[2])] : null;
};

export const commands = {
  status: {
    summary: "status faults|<repo#n> [--json]: the item states derived in shadow; faults lists the faults and the rows past their deadline (exit 1 when any fault)",
    run: async (args: string[]) => {
      const db = await openDb();
      const json = args.includes("--json"), what = args.find((a) => !a.startsWith("--")), now = Date.now(), at = new Date(now).toISOString();
      if (what === "faults" || what === undefined) {
        const [h, rows] = await Promise.all([loadStatusHealth(db, at), loadItemStatusRows(db, { states: ["fault"], overdueAt: at })]);
        if (json) console.log(JSON.stringify({ ...h, rows }, null, 2));
        else {
          console.log(`item status: ${h.rows} items, ${h.faults} faults, ${h.overdue} past their deadline`);
          for (const r of rows) console.log(line(r, now));
        }
        process.exit(h.faults > 0 ? 1 : 0);
      }
      const ref = refOf(what);
      if (!ref) { console.error("usage: status faults|<repo#n> [--json]"); process.exit(2); }
      const rows = await loadItemStatusRows(db, { refs: [ref] });
      if (json) console.log(JSON.stringify(rows[0] ?? null, null, 2));
      else console.log(rows[0] ? line(rows[0], now) : `${what}: no status row (not in the plan cache)`);
      process.exit(rows[0] ? 0 : 1);
    },
  },
};

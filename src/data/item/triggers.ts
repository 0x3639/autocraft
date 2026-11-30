// The live topic of the core's tables (src/db/live.ts): the item, Items and queue pages read state, questions, history
// and tasks from them; the item's log reads its GitHub writes, which settle with their effect rows. Not planner input: the
// core re-checks items by its own events (src/runner/autopilot.ts).
import { registerTriggerSource } from "../../db/live.ts";

registerTriggerSource("core",
  { table: "item_state" },
  { table: "questions" },
  { table: "item_events" },
  { table: "tasks" },
  { table: "task_runs" },
  { table: "effects" },
  { table: "item_notes" },
);

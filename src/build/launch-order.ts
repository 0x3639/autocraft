// The workspace launcher's start order (src/build/workspace-launch.ts envPass), apart from the launcher so the wait line
// (src/sched/wait-line.ts) places a requested workspace by the same function without loading the launcher. Pure.
import type { WorkspaceRow } from "../data/build/types.ts";

/**
 * The order a pass starts `requested` workspaces in, over its live rows (by id: the oldest request first). With workspace_wait_park
 * (`bound` given: the state of each row's bound call), a workspace whose call a Task Runner already leased starts first: its session
 * waits for it. Stable. Pure; the wait line places a requested workspace by it.
 */
export function launchOrder<W extends Pick<WorkspaceRow, "id">>(rows: readonly W[], bound: ((w: W) => "queued" | "leased" | null) | null): W[] {
  const byId = [...rows].sort((a, b) => a.id - b.id);
  return bound ? byId.sort((a, b) => Number(bound(b) === "leased") - Number(bound(a) === "leased")) : byId;
}

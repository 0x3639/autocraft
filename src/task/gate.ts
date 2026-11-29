// The gate (design 3.2): one for every push. Head lease, mechanical checks, dependency rule, lint on a fresh build pod,
// the push check call, then the push through src/github/write.ts. A refusal names every problem. T1.6.
import type { Db } from "../db/index.ts";
import type { GateInput, GateProblem, GateResult } from "./contract.ts";
import { notBuilt } from "../item/not-built.ts";

export type GateDeps = {
  /** fmt and clippy for the changed crates on a fresh build pod. */
  lint(input: GateInput): Promise<GateProblem[]>;
  /** One read-only model call judging the diff against the scope sentence. */
  pushCheck(input: GateInput): Promise<GateProblem[]>;
  /** The push with the head lease, recorded in own_pushes. */
  push(input: GateInput): Promise<{ ok: true; head: string } | { ok: false; detail: string }>;
};

/** The real seam: lint on a build pod, the push check call, the push through src/github/write.ts. */
export const gateDeps: GateDeps = {
  lint: async () => notBuilt("gateDeps.lint"),
  pushCheck: async () => notBuilt("gateDeps.pushCheck"),
  push: async () => notBuilt("gateDeps.push"),
};

export async function gate(db: Db, input: GateInput, deps: GateDeps): Promise<GateResult> {
  return notBuilt("gate");
}

/** Step 1: the item's head is still the one the task started from. */
export async function headLease(db: Db, input: GateInput): Promise<GateProblem[]> {
  return notBuilt("headLease");
}

/** Step 2: protected paths, symlinks, binaries, modes, allow attributes, deleted or ignored tests, giveaway wording. Pure. */
export function mechanical(input: GateInput): GateProblem[] {
  return notBuilt("mechanical");
}

/** Step 3: a changed dependency only for do and implement, and only with an allowed licence. */
export async function dependencies(db: Db, input: GateInput): Promise<GateProblem[]> {
  return notBuilt("dependencies");
}

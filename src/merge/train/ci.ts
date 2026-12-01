// The GitHub side of a car's CI: the integration branch and PR that start it, reading runs and jobs while they run (the first failed
// job counts before the run ends), reruns, cancels, and the tip-green check on the exact commit that a landing requires.
import type { Db } from "../../db/index.ts";
import { notBuilt, type CarCi, type TrainDeps } from "./types.ts";

export function githubCarCi(db: Db, deps: TrainDeps): CarCi {
  return {
    start: async () => notBuilt("car CI start"),
    read: async () => notBuilt("car CI read"),
    failing: async () => notBuilt("car CI failing set"),
    rerunFailed: async () => notBuilt("car CI rerun"),
    cancel: async () => notBuilt("car CI cancel"),
    close: async () => notBuilt("car CI close"),
    tipGreen: async () => notBuilt("the tip-green check"),
  };
}

// The simulator's clock (design 10.2): time moves only when a scenario moves it, and fake work that is due on the way
// (CI finishing, a batch's CI, a Task Runner turn ending) runs at its own time, in order.
import type { SimClock } from "./contract.ts";

export type Clock = SimClock & {
  /** Milliseconds since the epoch, the clock's `now()`. */
  ms(): number;
  /** Runs `fn` when the clock reaches `atMs`; at once on the next advance if that is already past. */
  at(atMs: number, fn: () => void | Promise<void>): void;
  /** Resolves once the clock has moved `ms` forward; at once for 0. */
  sleep(ms: number): Promise<void>;
  /** Timers not yet run. */
  pending(): number;
};

type Timer = { at: number; seq: number; fn: () => void | Promise<void> };

/** Lets continuations of resolved timers (a turn that slept, a step awaiting it) run before time moves on. */
export async function settle(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setImmediate(r));
}

export function simClock(start: string): Clock {
  let now = Date.parse(start);
  if (!Number.isFinite(now)) throw new Error(`simClock: bad start ${start}`);
  let seq = 0;
  const timers: Timer[] = [];
  const nextDue = (until: number): Timer | undefined => {
    let best: Timer | undefined;
    for (const t of timers) if (t.at <= until && (!best || t.at < best.at || (t.at === best.at && t.seq < best.seq))) best = t;
    return best;
  };
  const clock: Clock = {
    now: () => new Date(now).toISOString(),
    ms: () => now,
    at(atMs, fn) {
      timers.push({ at: atMs, seq: seq++, fn });
    },
    sleep(ms) {
      if (ms <= 0) return Promise.resolve();
      return new Promise<void>((resolve) => clock.at(now + ms, resolve));
    },
    pending: () => timers.length,
    async advance(ms) {
      const target = now + Math.max(0, ms);
      for (let t = nextDue(target); t; t = nextDue(target)) {
        timers.splice(timers.indexOf(t), 1);
        now = Math.max(now, t.at);
        await t.fn();
        await settle();
      }
      now = target;
    },
  };
  return clock;
}

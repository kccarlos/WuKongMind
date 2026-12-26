// Voice bench: the only source of time. Everything that needs "now" or "wait" takes a Clock, so tests control time.

export interface Clock {
  /** Milliseconds. The real clock uses epoch time, so events from the browser page and from Node line up. */
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms))
};

/**
 * Time that moves only when somebody sleeps. Each sleep also lets pending I/O run, so real local sockets still work.
 * Loops that sleep side by side share the time and wake in the order they are due, so 40 ms of sound takes 40 ms
 * whatever else is waiting.
 */
export function fakeClock(startAt = 0): Clock {
  let time = startAt;
  const sleepers: { readonly due: number; readonly wake: () => void }[] = [];
  const wakeNext = (): void => {
    const next = sleepers.reduce((first, sleeper) => (sleeper.due < first.due ? sleeper : first));
    sleepers.splice(sleepers.indexOf(next), 1);
    time = Math.max(time, next.due);
    next.wake();
  };
  return {
    now: () => time,
    sleep: ms =>
      new Promise(resolve => {
        sleepers.push({ due: time + ms, wake: resolve });
        setImmediate(wakeNext);
      })
  };
}

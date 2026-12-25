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

/** Time that moves only when somebody sleeps. Each sleep also lets pending I/O run, so real local sockets still work. */
export function fakeClock(startAt = 0): Clock {
  let time = startAt;
  return {
    now: () => time,
    async sleep(ms) {
      // Two loops that sleep at the same moment share the time instead of adding it up.
      const due = time + ms;
      await new Promise<void>(resolve => setImmediate(resolve));
      time = Math.max(time, due);
    }
  };
}

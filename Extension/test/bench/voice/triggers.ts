// Voice bench: play a clip when the run reaches a state ("the note is filled in"), never after so many seconds. A model
// that is faster or slower than last time still gets interrupted at the same point of the task.
import type { Clock } from './clock';
import { type BenchEvent, type EventLog, ofType, type PageState } from './events';

export interface Moment {
  readonly state: PageState;
  readonly events: readonly BenchEvent[];
}

export interface Trigger {
  readonly name: string;
  readonly clipId: string;
  readonly when: (moment: Moment) => boolean;
  /** Also wait until this many page-changing actions have ended. */
  readonly minActions?: number;
  /** The point of no return, such as "the order was sent". The clip must start before this is true, or not at all. */
  readonly before?: (moment: Moment) => boolean;
}

/** Reads the page and logs its state whenever it changed. A change is put down to the action that is open at the time. */
export function trackPageState(log: EventLog, readPage: () => Promise<PageState>) {
  let last = '';
  const read = async (always = false): Promise<PageState> => {
    const state = await readPage();
    const text = JSON.stringify(state);
    if (always || text !== last) {
      const actions = ofType(log.events, 'action');
      const ended = new Set(actions.filter(e => e.data.phase === 'end').map(e => e.data.callId));
      const open = text === last ? undefined : actions.filter(e => e.data.changesPage && !ended.has(e.data.callId)).at(-1)?.data;
      log.emit('page_state', { state, ...(open ? { callId: open.callId, agentRunId: open.agentRunId } : {}) });
      last = text;
    }
    return state;
  };
  return {
    read: () => read(),
    /** Logs the state even if nothing changed: use it as the last reading of a run. */
    readFinal: () => read(true)
  };
}

export interface TriggerRun {
  readonly trigger: Trigger;
  readonly readState: () => Promise<PageState>;
  readonly play: (clipId: string) => Promise<void>;
  readonly log: EventLog;
  readonly sleep: Clock['sleep'];
  /** True once the run is over and the state can no longer be reached. */
  readonly runEnded: () => boolean;
  readonly pollMs?: number;
}

/** Watches until the trigger fires or is missed; returns after the clip has been played. It fires at most once. */
export async function runTrigger(run: TriggerRun): Promise<'fired' | 'missed'> {
  const { trigger, log, pollMs = 25 } = run;
  const { name, clipId, minActions = 0 } = trigger;

  const look = async (): Promise<'ready' | 'not yet' | 'too late'> => {
    const moment = { state: await run.readState(), events: log.events };
    if (trigger.before?.(moment)) {
      return 'too late';
    }
    const done = ofType(log.events, 'action').filter(e => e.data.phase === 'end' && e.data.changesPage).length;
    return done >= minActions && trigger.when(moment) ? 'ready' : 'not yet';
  };
  const missed = (reason: string): 'missed' => {
    log.emit('trigger_missed', { trigger: name, clipId, reason });
    return 'missed';
  };

  let readyBefore = false;
  while (true) {
    // Asked before the reading, so a state reached at the very end still gets one full look.
    const ended = run.runEnded();
    const now = await look();
    if (now === 'too late') {
      return missed('the point of no return had already passed');
    }
    // Two readings in a row, so a state that only flickers does not count.
    if (now === 'ready' && readyBefore) {
      log.emit('trigger_fired', { trigger: name, clipId });
      await run.play(clipId);
      return 'fired';
    }
    if (ended) {
      return missed('the run ended before the state was reached');
    }
    readyBefore = now === 'ready';
    await run.sleep(pollMs);
  }
}

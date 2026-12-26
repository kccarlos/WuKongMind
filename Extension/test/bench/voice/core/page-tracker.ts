// Voice bench: reads the page, logs its state when it changed, and says which action changed it.
import { type EventLog, ofType, type PageState } from './events';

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

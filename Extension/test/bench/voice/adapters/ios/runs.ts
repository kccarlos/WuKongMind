// Voice bench: which hand-off a request of the iPhone app's Agent belongs to. The app keeps one conversation and adds each
// hand-off to it, so the newest thing the user said names the run, not the first (as in Chrome, servers/backend-gate.ts).
import { type EventLog, ofType } from '../../core/events';

interface Message {
  readonly role?: string;
  readonly content?: unknown;
}

/**
 * How many times the user has spoken in this conversation, and what they said last. A tool's result is not the user, but
 * one message can hold both: the result of a step that was broken off, and what the user wants instead.
 */
function lastWords(messages: readonly Message[]): string {
  const said = messages
    .filter(({ role }) => role === 'user')
    .flatMap(({ content }) =>
      Array.isArray(content) ? (content as { type?: string; text?: string }[]) : [{ type: 'text', text: String(content) }]
    )
    .filter(block => block.type === 'text');
  return `${said.length} ${said.at(-1)?.text ?? ''}`;
}

export function matchNewestRequest(log: EventLog): (request: unknown) => string | undefined {
  const runs = new Map<string, string>();
  let newest: string | undefined;
  return request => {
    const key = lastWords((request as { messages?: Message[] } | null)?.messages ?? []);
    const known = runs.get(key);
    if (known) {
      return known;
    }
    const taken = new Set(runs.values());
    const run = ofType(log.events, 'hand_off').findLast(e => !taken.has(e.data.agentRunId))?.data.agentRunId;
    // Words that the app itself put in belong to the run that is going on.
    newest = run ?? newest;
    if (newest) {
      runs.set(key, newest);
    }
    return newest;
  };
}

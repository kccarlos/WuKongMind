// Voice bench: the backend model behind a gate. It wraps any ReplySource (scripted, recorded, or a live one built
// elsewhere: this file never sees a key) and can hold a finished reply until the bench lets it go. That is how a run
// makes "the result arrives while the user is talking" happen on purpose instead of by luck.
//
// It also reads the agent's actions off the same traffic, with no hook in the product: a tool call in reply N is an
// action's start, and its tool result in a later request is the end. So a start is the moment the call was sent to the
// extension (a few ms early), and an end is seen only with the next request.
import type { RelayReply, ReplySource } from '../harness/relay-server';
import type { EventLog } from './events';

export interface GatedBackend {
  readonly source: ReplySource;
  /** Resolves with the reply's number once a reply is being held (at once if one already is). */
  whenHeld(): Promise<number>;
  /** Lets a held reply go (the oldest when no number is given). False when nothing was held, or the client had left. */
  release(n?: number): boolean;
}

export interface GateOptions {
  readonly log: EventLog;
  /** Which reply to hold: its number (from 1), or a test of the number and the request. Holds nothing by default. */
  readonly hold?: number | ((n: number, request: unknown) => boolean);
  /** Which hand-off a request belongs to, when the bench can tell. */
  readonly agentRunOf?: (request: unknown) => string | undefined;
}

/** Tools that only look. Everything else counts as changing the page; the page state shows whether it really did. */
const LOOKING_TOOLS = new Set(['read_page', 'screenshot', 'wait_for', 'network_log', 'scroll', 'hover', 'cookies_get', 'tabs']);

/** The ids that harness/relay-server.ts gives to a reply's tool calls. */
const callIdOf = (n: number, index: number): string => `toolu_relay_${n}_${index}`;

interface ToolResultBlock {
  readonly type?: string;
  readonly tool_use_id?: string;
  readonly is_error?: boolean;
}

function toolResults(request: unknown): ToolResultBlock[] {
  const messages = (request as { messages?: { content?: unknown }[] } | null)?.messages ?? [];
  return messages
    .flatMap(message => (Array.isArray(message.content) ? (message.content as ToolResultBlock[]) : []))
    .filter(block => block.type === 'tool_result');
}

export function gateBackend(inner: ReplySource, options: GateOptions): GatedBackend {
  const { log, hold, agentRunOf } = options;
  const shouldHold = typeof hold === 'function' ? hold : (n: number) => n === hold;
  const held = new Map<number, (reason: 'released' | 'aborted') => void>();
  const waiting: ((n: number) => void)[] = [];
  const openActions = new Map<string, { tool: string; changesPage: boolean; agentRunId?: string }>();

  const holdReply = async (n: number, signal?: AbortSignal): Promise<'released' | 'aborted'> => {
    log.emit('backend_held', { n });
    const outcome = await new Promise<'released' | 'aborted'>(resolve => {
      held.set(n, resolve);
      if (signal?.aborted) {
        resolve('aborted');
      }
      signal?.addEventListener('abort', () => resolve('aborted'), { once: true });
      for (const wake of waiting.splice(0)) {
        wake(n);
      }
    });
    held.delete(n);
    log.emit('backend_released', { n, reason: outcome });
    return outcome;
  };

  const logActionEnds = (request: unknown): void => {
    for (const block of toolResults(request)) {
      const id = block.tool_use_id ?? '';
      const action = openActions.get(id);
      if (action) {
        openActions.delete(id);
        log.emit('action', { phase: 'end', callId: id, ...action, ok: block.is_error !== true });
      }
    }
  };

  const logReply = (n: number, reply: RelayReply, agentRunId?: string): void => {
    const calls = reply.tool_calls ?? [];
    log.emit('backend_reply', { n, toolCalls: calls.map(call => call.name), hasText: Boolean(reply.text) });
    calls.forEach((call, index) => {
      const action = { tool: call.name, changesPage: !LOOKING_TOOLS.has(call.name), ...(agentRunId ? { agentRunId } : {}) };
      openActions.set(callIdOf(n, index), action);
      log.emit('action', { phase: 'start', callId: callIdOf(n, index), ...action });
    });
  };

  return {
    source: {
      async next(n, request, dir, signal) {
        const agentRunId = agentRunOf?.(request);
        logActionEnds(request);
        log.emit('backend_request', { n, ...(agentRunId ? { agentRunId } : {}) });
        // Ask first, then hold: a slow live model must not add its delay after the release.
        const reply = await inner.next(n, request, dir, signal);
        if (shouldHold(n, request) && (await holdReply(n, signal)) === 'aborted') {
          return reply; // the relay drops it: the client is gone, so no reply and no action is logged
        }
        if (!signal?.aborted) {
          logReply(n, reply, agentRunId);
        }
        return reply;
      }
    },
    whenHeld() {
      const [first] = held.keys();
      return first !== undefined ? Promise.resolve(first) : new Promise(resolve => waiting.push(resolve));
    },
    release(n = [...held.keys()][0]) {
      const letGo = n === undefined ? undefined : held.get(n);
      if (n === undefined || !letGo) {
        return false;
      }
      held.delete(n);
      letGo('released');
      return true;
    }
  };
}

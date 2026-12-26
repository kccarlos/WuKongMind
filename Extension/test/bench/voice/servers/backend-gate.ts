// Voice bench: the backend model behind a gate. It wraps any ReplySource (scripted, recorded, or a live one built
// elsewhere: this file never sees a key) and can hold a finished reply until the bench lets it go. That is how a run
// makes "the result arrives while the user is talking" happen on purpose instead of by luck.
//
// It also reads the agent's actions off the same traffic, with no hook in the product: a tool call in reply N is an
// action's start, and its tool result in a later request is the end. So a start is the moment the call was sent to the
// extension (a few ms early), and an end is seen only with the next request.
import type { RelayReply, ReplySource } from '../../harness/relay-server';
import { codeMaySendOffPage } from '../../../../src/shared/tools/action-class';
import type { HeldBackend } from '../core/adapter';
import { type EventLog, ofType } from '../core/events';
import { currentPath } from '../core/live-tap';

export interface GatedBackend extends HeldBackend {
  readonly source: ReplySource;
  /** Resolves with the reply's number once a reply is being held (at once if one already is). */
  whenHeld(): Promise<number>;
  /** Lets a held reply go (the oldest when no number is given). False when nothing was held, or the client had left. */
  release(n?: number): boolean;
}

export interface GateOptions {
  readonly log: EventLog;
  /** Which reply to hold: its number (from 1), or the first one that changes the page or ends a run. Default: none. */
  readonly hold?: number | 'first change' | 'first answer';
  /** Which hand-off a request belongs to, when the bench can tell. */
  readonly agentRunOf?: (request: unknown) => string | undefined;
}

/** Tools that only look. Everything else counts as changing the page; the page state shows whether it really did. */
const LOOKING_TOOLS = new Set(['read_page', 'screenshot', 'wait_for', 'network_log', 'scroll', 'hover', 'cookies_get', 'tabs']);

/** A request that only asks for something changes nothing either. */
const isLooking = ({ name, arguments: args }: { readonly name: string; readonly arguments?: unknown }): boolean =>
  LOOKING_TOOLS.has(name)
  || (name === 'http_request' && /^(?:GET|HEAD)$/i.test(String((args as { method?: unknown } | null)?.method ?? 'GET')));

/** Tools whose result is the content of a page or a topic, whatever else they do. */
const READING_TOOLS = new Set(['read_page', 'read_topic', 'summarize_topic', 'search_comments', 'run_js', 'http_request']);

const OWN_HOSTS = new Set(['page', '127.0.0.1', 'localhost', 'voice-bench.test']);

/**
 * The page that a call fetches without going there: the address given to http_request, or one written into the code of
 * run_js. Only the bench's own pages count, and an address that the code puts together from pieces is not recognised.
 */
export function pathFetched(args: unknown, from: string): string | undefined {
  const { url, code } = (args ?? {}) as { url?: unknown; code?: unknown };
  const address = typeof url === 'string' ? url : /\bfetch\(\s*(['"`])([^'"`$]+)\1\s*[,)]/.exec(typeof code === 'string' ? code : '')?.[2];
  if (!address || !URL.canParse(address, `http://page${from || '/'}`)) {
    return undefined;
  }
  const { hostname, pathname, search } = new URL(address, `http://page${from || '/'}`);
  return OWN_HOSTS.has(hostname) ? `${pathname}${search}` : undefined;
}

/** The ids that harness/relay-server.ts gives to a reply's tool calls. */
const callIdOf = (n: number, index: number): string => `toolu_relay_${n}_${index}`;

interface ToolResultBlock {
  readonly type?: string;
  readonly content?: unknown;
  readonly tool_use_id?: string;
  readonly is_error?: boolean;
}

function toolResults(request: unknown): ToolResultBlock[] {
  const messages = (request as { messages?: { content?: unknown }[] } | null)?.messages ?? [];
  return messages
    .flatMap(message => (Array.isArray(message.content) ? (message.content as ToolResultBlock[]) : []))
    .filter(block => block.type === 'tool_result');
}

/** run_js that gave nothing back told the model nothing, whatever page it left behind. The product wraps results in a tag. */
function gaveNothing({ content }: ToolResultBlock): boolean {
  const text = Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? '').join('\n') : String(content ?? '');
  const [first = ''] = text.replace(/^\s*<untrusted_web_content[^>]*>\s*/, '').split('\n');
  return /^(?:undefined|null|true|false|"")?$/.test(first.trim());
}

export function gateBackend(inner: ReplySource, options: GateOptions): GatedBackend {
  const { log, hold, agentRunOf } = options;
  let heldOnce = false;
  const shouldHold = (n: number, reply: RelayReply): boolean => {
    const calls = reply.tool_calls ?? [];
    const wanted =
      hold === 'first change' ? calls.some(call => !isLooking(call)) : hold === 'first answer' ? calls.length === 0 : n === hold;
    const first = wanted && !heldOnce;
    heldOnce ||= wanted;
    return first;
  };
  let unanswered = 0;
  const held = new Map<number, (reason: 'released' | 'aborted') => void>();
  const waiting: ((n: number) => void)[] = [];
  const openActions = new Map<string, { tool: string; changesPage: boolean; agentRunId?: string; reads?: string; listsOnly?: boolean }>();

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
        const { reads: _, listsOnly: _listsOnly, ...facts } = action;
        log.emit('action', { phase: 'end', callId: id, ...facts, ok: block.is_error !== true });
        const toldNothing = action.listsOnly || (action.tool === 'run_js' && gaveNothing(block));
        if (READING_TOOLS.has(action.tool) && !toldNothing && block.is_error !== true) {
          log.emit('page_read', { path: action.reads ?? currentPath(log), by: 'backend' });
        }
      }
    }
  };

  const logReply = (n: number, reply: RelayReply, agentRunId?: string): void => {
    const calls = reply.tool_calls ?? [];
    log.emit('backend_reply', { n, toolCalls: calls.map(call => call.name), hasText: Boolean(reply.text) });
    calls.forEach((call, index) => {
      const action = { tool: call.name, changesPage: !isLooking(call), ...(agentRunId ? { agentRunId } : {}) };
      // Code that clicks or goes somewhere reads, if anything, the page it starts on, and not the one it opens.
      const leaves = call.name === 'run_js' && codeMaySendOffPage((call.arguments as { code?: unknown } | undefined)?.code);
      const reads = pathFetched(call.arguments, currentPath(log)) ?? (leaves ? currentPath(log) : undefined);
      // The list of buttons and fields says nothing of what the page tells its reader.
      const listsOnly = (call.arguments as { mode?: unknown } | undefined)?.mode === 'interactive';
      openActions.set(callIdOf(n, index), { ...action, ...(reads ? { reads } : {}), ...(listsOnly ? { listsOnly } : {}) });
      log.emit('action', { phase: 'start', callId: callIdOf(n, index), ...action });
    });
  };

  return {
    source: {
      async next(n, request, dir, signal) {
        const agentRunId = agentRunOf?.(request);
        logActionEnds(request);
        log.emit('backend_request', { n, ...(agentRunId ? { agentRunId } : {}) });
        unanswered += 1;
        try {
          // Ask first, then hold: a slow live model must not add its delay after the release.
          const reply = await inner.next(n, request, dir, signal);
          if (reply.error && (reply.error.status === 429 || reply.error.status === 529)) {
            log.emit('rate_limited', { service: 'backend', message: reply.error.message });
          }
          if (shouldHold(n, reply) && (await holdReply(n, signal)) === 'aborted') {
            return reply; // the relay drops it: the client is gone, so no reply and no action is logged
          }
          if (!signal?.aborted) {
            logReply(n, reply, agentRunId);
          }
          return reply;
        } finally {
          unanswered -= 1;
        }
      }
    },
    holding: () => held.size > 0,
    open: () => unanswered,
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

/**
 * Tells which hand-off a request belongs to. The product starts a fresh conversation for each hand-off, so the first
 * user message names the conversation; a new one belongs to the newest hand-off that has none yet.
 */
export function matchRuns(log: EventLog): (request: unknown) => string | undefined {
  const runs = new Map<string, string>();
  return request => {
    const messages = (request as { messages?: { role?: string; content?: unknown }[] } | null)?.messages ?? [];
    // The mark for the provider's cache moves on to the newest message, so the first one changes without it.
    const key = JSON.stringify(messages.find(message => message.role === 'user')?.content ?? '', (name, value) =>
      name === 'cache_control' ? undefined : value
    );
    const known = runs.get(key);
    if (known) {
      return known;
    }
    const taken = new Set(runs.values());
    const run = ofType(log.events, 'hand_off').findLast(e => !taken.has(e.data.agentRunId))?.data.agentRunId;
    if (run) {
      runs.set(key, run);
    }
    return run;
  };
}

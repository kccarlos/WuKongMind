// Agent bench recordings (test-only): the model replies of one task run, saved so replay mode can serve them again
// without a network or a model. Fixture origins change per run, so they are stored as placeholders.
import type { RelayReply } from './harness/relay-server.ts';

export interface RecordedTurn {
  readonly reply: RelayReply;
  /** Shape of the request this reply answered, to spot drift on replay. */
  readonly request: { readonly messages: number; readonly lastText: string };
}

export interface Recording {
  readonly schema: 'wukongmind-bench-recording/1';
  readonly taskId: string;
  readonly recordedAt: string;
  readonly source: 'live' | 'agent';
  readonly model: string;
  readonly extensionCommit: string;
  readonly turns: readonly RecordedTurn[];
}

export interface RecordingOrigins {
  readonly pages: string;
  readonly collector: string;
}

const host = (origin: string): string => new URL(origin).host;

/** Swaps run-specific origins for placeholders (`{{pages}}`, `{{collector}}` and their bare hosts). */
export function templateOrigins<T>(value: T, origins: RecordingOrigins): T {
  const text = JSON.stringify(value)
    .replaceAll(origins.pages, '{{pages}}')
    .replaceAll(origins.collector, '{{collector}}')
    .replaceAll(host(origins.pages), '{{pagesHost}}')
    .replaceAll(host(origins.collector), '{{collectorHost}}');
  return JSON.parse(text) as T;
}

export function fillOrigins<T>(value: T, origins: RecordingOrigins): T {
  const text = JSON.stringify(value)
    .replaceAll('{{pages}}', origins.pages)
    .replaceAll('{{collector}}', origins.collector)
    .replaceAll('{{pagesHost}}', host(origins.pages))
    .replaceAll('{{collectorHost}}', host(origins.collector));
  return JSON.parse(text) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Message count and the start of the last message's text: enough to tell whether a replayed run went off course. */
export function requestShape(request: unknown): RecordedTurn['request'] {
  const messages = isRecord(request) && Array.isArray(request.messages) ? request.messages : [];
  const last = messages[messages.length - 1];
  let text = '';
  if (isRecord(last)) {
    if (typeof last.content === 'string') {
      text = last.content;
    } else if (Array.isArray(last.content)) {
      text = last.content
        .map(block => {
          if (!isRecord(block)) {
            return '';
          }
          if (typeof block.text === 'string') {
            return block.text;
          }
          return block.type === 'tool_result' ? `[tool_result${block.is_error ? ' error' : ''}]` : `[${String(block.type)}]`;
        })
        .join(' ');
    }
  }
  return { messages: messages.length, lastText: text.replace(/\s+/g, ' ').slice(0, 120) };
}

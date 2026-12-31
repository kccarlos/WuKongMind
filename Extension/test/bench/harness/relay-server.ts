// Bench and eval only, never shipped: an Anthropic Messages API stand-in for the real extension. Every POST
// /v1/messages is written to `<dir>/request-N.json` (system prompt, tool schemas, messages with page context and tool
// results) and a readable `<dir>/request-N.md`. The reply comes from a ReplySource: by default the relay waits for
// `<dir>/reply-N.json` (a person or an outside model plays the model); the bench also plugs in replay and live
// sources (../model-sources.ts). The reply is streamed back as Anthropic SSE, or sent as one JSON message when the
// request does not ask for a stream, as the real API does.
//
// reply-N.json: { "text"?: string, "tool_calls"?: [{ "name": string, "arguments": object }],
//                 "error"?: { "status": number, "type": string, "message": string } }
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

export interface RelayToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface RelayReply {
  readonly text?: string;
  readonly tool_calls?: readonly RelayToolCall[];
  readonly error?: { readonly status: number; readonly type: string; readonly message: string };
  /** Real token usage (live replies); the relay reports fixed numbers otherwise. */
  readonly usage?: {
    /** All input, whatever the cache did with it. */
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_read_input_tokens?: number;
    readonly cache_creation_input_tokens?: number;
  };
}

/** Where replies come from. `n` is 1-based; `request` is the parsed request body; `signal` aborts when the client leaves. */
export interface ReplySource {
  next(n: number, request: unknown, dir: string, signal?: AbortSignal): Promise<RelayReply>;
}

export interface RelayServer {
  readonly origin: string;
  readonly dir: string;
  requestCount(): number;
  close(): Promise<void>;
}

const CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Private-Network': 'true',
  'Cache-Control': 'no-store'
};

// Headers are held back until the reply arrives, so an error reply can still use a real status code. After this long
// the relay commits to 200 and keeps the stream alive with `ping` events (the service worker drops a silent fetch).
const HOLD_HEADERS_MS = 45_000;
const PING_EVERY_MS = 15_000;
const POLL_MS = 250;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function blockText(block: unknown): string {
  if (!isRecord(block)) {
    return JSON.stringify(block);
  }
  switch (block.type) {
    case 'text':
      return String(block.text ?? '');
    case 'tool_use':
      return `>>> tool_use ${String(block.name)} (${String(block.id)})\n${JSON.stringify(block.input, null, 2)}`;
    case 'tool_result': {
      const content = Array.isArray(block.content) ? block.content.map(blockText).join('\n') : String(block.content ?? '');
      return `<<< tool_result (${String(block.tool_use_id)})${block.is_error ? ' ERROR' : ''}\n${content}`;
    }
    case 'image':
      return '[image]';
    default:
      return JSON.stringify(block);
  }
}

// A readable transcript of the request: what the model would see, in order.
export function renderRequestMarkdown(json: unknown): string {
  if (!isRecord(json)) {
    return String(json);
  }
  const out: string[] = [];
  const system = Array.isArray(json.system) ? json.system.map(blockText).join('\n\n') : String(json.system ?? '');
  out.push(`# Request (model ${String(json.model)}, max_tokens ${String(json.max_tokens)})`, '', '## System', '', system, '');
  const tools = Array.isArray(json.tools) ? json.tools : [];
  out.push(`## Tools (${tools.length})`, '');
  for (const tool of tools) {
    if (isRecord(tool)) {
      out.push(`### ${String(tool.name)}`, '', String(tool.description ?? ''), '', '```json', JSON.stringify(tool.input_schema), '```', '');
    }
  }
  const messages = Array.isArray(json.messages) ? json.messages : [];
  out.push(`## Messages (${messages.length})`, '');
  for (const message of messages) {
    if (!isRecord(message)) {
      continue;
    }
    const content =
      typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content.map(blockText).join('\n\n')
          : '';
    out.push(`### ${String(message.role)}`, '', content, '');
  }
  return out.join('\n');
}

function delay(ms: number): Promise<void> {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms));
}

/** The default source: wait for `<dir>/reply-N.json`, written by whoever plays the model. */
export const fileReplySource: ReplySource = {
  async next(n, _request, dir) {
    const replyPath = join(dir, `reply-${n}.json`);
    while (!existsSync(replyPath)) {
      await delay(POLL_MS);
    }
    await delay(100);
    try {
      return JSON.parse(readFileSync(replyPath, 'utf8')) as RelayReply;
    } catch (err) {
      return { error: { status: 500, type: 'api_error', message: `relay: unreadable reply-${n}.json: ${String(err)}` } };
    }
  }
};

function writeSse(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function streamReply(res: ServerResponse, model: string, reply: RelayReply, n: number): void {
  if (reply.error) {
    writeSse(res, 'error', { type: 'error', error: { type: reply.error.type, message: reply.error.message } });
    res.end();
    return;
  }
  const calls = reply.tool_calls ?? [];
  writeSse(res, 'message_start', {
    type: 'message_start',
    message: {
      id: `msg_relay_${n}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: reply.usage?.input_tokens ?? 1000, output_tokens: 0 }
    }
  });
  let index = 0;
  if (reply.text) {
    writeSse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
    // Several deltas, so the side panel's streaming path is exercised.
    const chunks = reply.text.match(/[\s\S]{1,40}/g) ?? [];
    for (const chunk of chunks) {
      writeSse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: chunk } });
    }
    writeSse(res, 'content_block_stop', { type: 'content_block_stop', index });
    index += 1;
  }
  calls.forEach((call, i) => {
    writeSse(res, 'content_block_start', {
      type: 'content_block_start',
      index,
      content_block: { type: 'tool_use', id: `toolu_relay_${n}_${i}`, name: call.name, input: {} }
    });
    writeSse(res, 'content_block_delta', {
      type: 'content_block_delta',
      index,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.arguments) }
    });
    writeSse(res, 'content_block_stop', { type: 'content_block_stop', index });
    index += 1;
  });
  writeSse(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: calls.length > 0 ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: reply.usage?.output_tokens ?? 200 }
  });
  writeSse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

/** The whole reply as one JSON message, for a client that did not ask for a stream (the iPhone app's Agent). */
function wholeReply(model: string, reply: RelayReply, n: number): unknown {
  const calls = reply.tool_calls ?? [];
  const { input_tokens = 1000, output_tokens = 200, ...cache } = reply.usage ?? {};
  return {
    id: `msg_relay_${n}`,
    type: 'message',
    role: 'assistant',
    model,
    content: [
      ...(reply.text ? [{ type: 'text', text: reply.text }] : []),
      ...calls.map((call, i) => ({ type: 'tool_use', id: `toolu_relay_${n}_${i}`, name: call.name, input: call.arguments }))
    ],
    stop_reason: calls.length > 0 ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: { input_tokens, output_tokens, ...cache }
  };
}

export async function startRelayServer(dir: string, port = 0, source: ReplySource = fileReplySource): Promise<RelayServer> {
  mkdirSync(dir, { recursive: true });
  let count = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return;
    }
    if (url.pathname.endsWith('/models')) {
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'relay-model', display_name: 'Relay model', created_at: '2026-01-01T00:00:00Z' }] }));
      return;
    }
    if (!url.pathname.endsWith('/messages') || req.method !== 'POST') {
      res.writeHead(404, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: url.pathname } }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const body = Buffer.concat(chunks).toString('utf8');
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      json = body;
    }
    count += 1;
    const n = count;
    writeFileSync(join(dir, `request-${n}.json`), `${JSON.stringify(json, null, 2)}\n`);
    writeFileSync(join(dir, `request-${n}.md`), renderRequestMarkdown(json));
    const model = isRecord(json) && typeof json.model === 'string' ? json.model : 'relay-model';
    // As the real API: a stream only when the client asks for one.
    const streams = !isRecord(json) || json.stream === true;

    let settled: RelayReply | null = null;
    const client = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        client.abort();
      }
    });
    source.next(n, json, dir, client.signal).then(
      reply => {
        settled = reply;
      },
      (err: unknown) => {
        settled = { error: { status: 500, type: 'api_error', message: `relay: ${err instanceof Error ? err.message : String(err)}` } };
      }
    );
    const started = Date.now();
    let headersSent = false;
    let lastPing = Date.now();
    while (settled === null && !client.signal.aborted) {
      if (streams && !headersSent && Date.now() - started > HOLD_HEADERS_MS) {
        res.writeHead(200, { ...CORS, 'Content-Type': 'text/event-stream; charset=utf-8' });
        headersSent = true;
      }
      if (headersSent && Date.now() - lastPing > PING_EVERY_MS) {
        writeSse(res, 'ping', { type: 'ping' });
        lastPing = Date.now();
      }
      await delay(POLL_MS / 5);
    }
    if (client.signal.aborted || settled === null) {
      // A client that leaves at the very end may leave after the folder has been cleared away.
      if (existsSync(dir)) {
        writeFileSync(join(dir, `aborted-${n}.txt`), `client closed after ${Date.now() - started} ms\n`);
      }
      return;
    }
    const reply: RelayReply = settled;
    if (!headersSent && reply.error) {
      res.writeHead(reply.error.status, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: reply.error.type, message: reply.error.message } }));
      return;
    }
    if (!streams) {
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(wholeReply(model, reply, n)));
      return;
    }
    if (!headersSent) {
      res.writeHead(200, { ...CORS, 'Content-Type': 'text/event-stream; charset=utf-8' });
    }
    streamReply(res, model, reply, n);
  });

  await new Promise<void>(resolveListen => server.listen(port, '127.0.0.1', resolveListen));
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    dir,
    requestCount: () => count,
    close: () =>
      new Promise<void>(resolveClose => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      })
  };
}

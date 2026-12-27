// Voice bench: the address the product connects to as if it were Gemini Live. Every frame passes through here in both
// directions, so a fake voice and the real one are watched by the same code, and the product needs no hook.
//
// The product is given this address and a made-up key. A real key, if there is one, is known only to the upstream
// (google-upstream.ts): it never reaches a browser profile.
//
// The same port also answers the product's requests for a read-aloud voice, with silence of the right length. What the
// player reads and when it stops is measured; how it sounds is not, and a paid run does not pay for it.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EventLog } from '../core/events';
import { acceptSocket, type ServerSocket } from './ws-server';

/** One JSON message of the Live protocol. */
export type Frame = unknown;

export interface LiveUpstream {
  connect(toProduct: (frame: Frame) => void, onClose: (code: number, reason: string) => void): void;
  receive(frame: Frame): void;
  close(): void;
}

/** Whoever wants to see the traffic: the LiveTap, a recorder, a meter. */
export interface FrameWatcher {
  fromModel(frame: Frame): void;
  fromProduct(frame: Frame): void;
}

export type Refusal =
  /** Quota, load or an outage: the same run may work later. */
  | 'try again'
  /** A wrong key, a blocked project, no credit: every further run would end the same way. */
  | 'hopeless';

export interface LiveEndpointOptions {
  readonly log: EventLog;
  readonly watchers: readonly FrameWatcher[];
  /** Called for each connection. The product reconnects on its own when a connection breaks. */
  readonly upstream: () => LiveUpstream;
  /** Gets the text of each piece that the product wants read aloud. */
  readonly onReadAloud?: (text: string) => void;
  /** The provider will not work with this key at all. */
  readonly onHopeless?: (message: string) => void;
}

export interface LiveEndpoint {
  /** The provider base URL to configure in the product. */
  readonly baseUrl: string;
  /** Resolves when microphone sound arrives, or when the provider refused. Rejects after `timeoutMs`. */
  whenListening(timeoutMs: number): Promise<void>;
  /** Ends every connection, on both sides, and takes no new one. */
  hangUp(reason: string): void;
  close(): Promise<void>;
}

/** What a close by the provider means. Undefined: an ordinary end, or something the product did, which is its own affair. */
export function refusalOf(code: number, reason: string): Refusal | undefined {
  // Google's ordinary quota message mentions "billing details", so that word alone says nothing.
  if (/api[ _-]?key|credential|unauthenticated|permission|denied access|credits? (?:are |is )?depleted|is not found/i.test(reason)) {
    return 'hopeless';
  }
  if (/quota|resource.?(?:has been )?exhausted|\b429\b|rate.?limit|too many|overload|unavailable|capacity/i.test(reason)) {
    return 'try again';
  }
  // Server error, restart, try again later, bad gateway, or a connection that broke.
  return [1006, 1011, 1012, 1013, 1014].includes(code) ? 'try again' : undefined;
}

const READ_ALOUD_RATE = 8_000;
const MS_PER_CHARACTER = 60;
const MS_PER_HAN = 180;
/** How long it takes to read a text aloud, roughly, in Chinese, English or both. */
export function readingMs(text: string): number {
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  return han * MS_PER_HAN + (text.length - han) * MS_PER_CHARACTER;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

async function bodyOf(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

function textOf(body: unknown): string {
  const contents = isObject(body) && Array.isArray(body.contents) ? body.contents : [];
  return contents
    .flatMap(content => (isObject(content) && Array.isArray(content.parts) ? content.parts : []))
    .map(part => (isObject(part) && typeof part.text === 'string' ? part.text : ''))
    .join('');
}

export async function startLiveEndpoint(options: LiveEndpointOptions): Promise<LiveEndpoint> {
  const { log, watchers, upstream: openUpstream, onReadAloud, onHopeless } = options;
  const open = new Map<ServerSocket, LiveUpstream>();
  let hungUp: string | undefined;
  let settled = false;
  let everSetUp = false;
  const listening = Promise.withResolvers<void>();
  const settle = (): void => {
    settled = true;
    listening.resolve();
  };

  const serve = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const send = (status: number, value: unknown): void => {
      response.writeHead(status, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*'
      });
      response.end(JSON.stringify(value));
    };
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (request.method === 'OPTIONS') {
      send(200, {});
    } else if (request.method === 'POST' && path.endsWith('-tts:generateContent')) {
      const text = textOf(await bodyOf(request));
      onReadAloud?.(text);
      const silence = Buffer.alloc(2 * Math.max(1, Math.round((readingMs(text) * READ_ALOUD_RATE) / 1000)));
      const inlineData = { mimeType: `audio/L16;codec=pcm;rate=${READ_ALOUD_RATE}`, data: silence.toString('base64') };
      send(200, { candidates: [{ content: { role: 'model', parts: [{ inlineData }] }, finishReason: 'STOP' }] });
    } else if (path.endsWith('/models')) {
      send(200, { models: [] });
    } else {
      send(404, { error: { code: 404, status: 'NOT_FOUND', message: 'the voice bench has no such address' } });
    }
  };

  const server = createServer((request, response) => void serve(request, response));
  server.on('upgrade', (request, rawSocket, head) => {
    if (hungUp !== undefined || !request.url?.includes('BidiGenerateContent')) {
      rawSocket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = openUpstream();
    const socket = acceptSocket(request, rawSocket, head, {
      onMessage(text) {
        let frame: Frame;
        try {
          frame = JSON.parse(text);
        } catch {
          socket?.close(1007, 'not JSON');
          return;
        }
        for (const watcher of watchers) {
          watcher.fromProduct(frame);
        }
        if (!settled && isObject(frame) && isObject(frame.realtimeInput) && frame.realtimeInput.audio) {
          settle();
        }
        upstream.receive(frame);
      },
      onClose() {
        if (socket) {
          open.delete(socket);
        }
        upstream.close();
      }
    });
    if (!socket) {
      return;
    }
    open.set(socket, upstream);
    upstream.connect(
      frame => {
        everSetUp ||= isObject(frame) && 'setupComplete' in frame;
        for (const watcher of watchers) {
          watcher.fromModel(frame);
        }
        socket.send(JSON.stringify(frame));
      },
      (code, reason) => {
        if (!open.delete(socket)) {
          return; // the product left first
        }
        // No session at all, and not for load: this model does not take the product's setup, and never will.
        const known = refusalOf(code, reason);
        const refusal = known ?? (everSetUp ? undefined : 'hopeless');
        const message = `closed (${code})${reason ? `: ${reason}` : ''}${refusal === known ? '' : ' (before the session was set up)'}`;
        if (refusal === 'hopeless') {
          onHopeless?.(message);
        } else if (refusal === 'try again') {
          log.emit('rate_limited', { service: 'voice', message });
        } else {
          log.emit('voice_closed', { code, reason });
        }
        if (refusal) {
          // The product would try again by itself. For the bench this run is over, and each try counts against a quota.
          hungUp = message;
          settle();
        }
        // 1005, 1006 and 1015 stand for "no close message" and may not be sent as one.
        socket.close([1005, 1006, 1015].includes(code) ? 1011 : code, reason);
      }
    );
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const hangUp = (reason: string): void => {
    hungUp ??= reason;
    for (const [socket, upstream] of open) {
      open.delete(socket);
      upstream.close();
      socket.close(1000, reason);
    }
  };
  return {
    baseUrl: `${origin}/v1beta`,
    async whenListening(timeoutMs) {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`no microphone sound reached the live endpoint within ${timeoutMs} ms`)), timeoutMs);
      });
      await Promise.race([listening.promise, late]).finally(() => clearTimeout(timer));
    },
    hangUp,
    async close() {
      hangUp('the bench is done');
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  };
}

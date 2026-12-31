// Voice bench: the line to the iPhone app. The app (WukongMind/Voice/VoiceBench.swift, debug builds only) connects out to
// this address when it is started with `-dc-voice-bench ws://127.0.0.1:PORT`. Commands go to it and are answered by id;
// what it says and does comes back as events, in the order it happened.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { acceptSocket, type ServerSocket } from '../../servers/ws-server';

/** One event of the app: its name, when it happened (ms since 1970), and its facts. */
export interface AppEvent {
  readonly event: string;
  readonly at: number;
  readonly [fact: string]: unknown;
}

export interface AppLink {
  /** The address for the app's launch argument. */
  readonly address: string;
  /** Resolves when the app has connected. */
  connected(timeoutMs: number): Promise<void>;
  /** Sends a command and resolves with its value. Rejects with the app's own words, or when the app is gone. */
  ask(command: string, facts?: Readonly<Record<string, unknown>>, timeoutMs?: number): Promise<unknown>;
  /** Why no command will be answered any more. */
  gone(): string | undefined;
  close(): Promise<void>;
}

/** What the app answered. Anything else that rejects is a fault of the bench. */
export class AppRefusal extends Error {}

const ANSWER_MS = 40_000;

export async function startAppLink(onEvent: (event: AppEvent) => void): Promise<AppLink> {
  const waiting = new Map<number, PromiseWithResolvers<unknown>>();
  const hello = Promise.withResolvers<void>();
  let app: ServerSocket | undefined;
  let lost: string | undefined;
  let ids = 0;

  const lose = (reason: string): void => {
    lost ??= reason;
    for (const answer of waiting.values()) {
      answer.reject(new Error(lost));
    }
    waiting.clear();
  };
  const receive = (text: string): void => {
    const message = JSON.parse(text) as { id?: number; ok?: boolean; value?: unknown; error?: string } & Partial<AppEvent>;
    if (message.event === 'hello') {
      hello.resolve();
    } else if (message.event !== undefined) {
      onEvent(message as AppEvent);
    } else if (message.id !== undefined) {
      const answer = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.ok) {
        answer?.resolve(message.value);
      } else {
        answer?.reject(new AppRefusal(message.error ?? 'the app gave no reason'));
      }
    }
  };

  const server = createServer((_request, response) => response.writeHead(404).end());
  server.on('upgrade', (request, socket, head) => {
    if (app) {
      socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
      return;
    }
    app = acceptSocket(request, socket, head, { onMessage: receive, onClose: code => lose(`the app has gone (${code})`) });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

  /** `what` within the time, or an error that says what did not come. */
  const within = async <T>(what: Promise<T>, ms: number, missing: string): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${missing} within ${ms} ms`)), ms);
    });
    return Promise.race([what, late]).finally(() => clearTimeout(timer));
  };

  return {
    address: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    connected: timeoutMs => within(hello.promise, timeoutMs, 'the app did not connect'),
    async ask(command, facts = {}, timeoutMs = ANSWER_MS) {
      if (lost || !app) {
        throw new Error(lost ?? 'the app has not connected');
      }
      ids += 1;
      const id = ids;
      const answer = Promise.withResolvers<unknown>();
      waiting.set(id, answer);
      app.send(JSON.stringify({ ...facts, id, do: command }));
      return within(answer.promise, timeoutMs, `the app did not answer "${command}"`).finally(() => waiting.delete(id));
    },
    gone: () => lost,
    async close() {
      lose('the bench is done');
      app?.close(1000, 'the run is over');
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  };
}

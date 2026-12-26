// Voice bench: the real Gemini Live behind the live endpoint. This is the only place that knows the voice key.
import type { Frame, LiveUpstream } from './live-endpoint';

const GOOGLE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export interface GoogleOptions {
  readonly apiKey: string;
  /** The model that is priced. Whatever the product asks for, this one is used. */
  readonly model: string;
  /** For tests: a stand-in for Google on this machine. */
  readonly address?: string;
}

export function googleUpstream({ apiKey, model, address = GOOGLE }: GoogleOptions): LiveUpstream {
  let socket: WebSocket | undefined;
  let waiting: string[] | undefined = [];
  const withoutKey = (text: string): string => text.replaceAll(apiKey, '[secret removed]');

  return {
    connect(toProduct, onClose) {
      const url = new URL(address);
      url.searchParams.set('key', apiKey);
      const ws = new WebSocket(url);
      socket = ws;
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        for (const text of waiting ?? []) {
          ws.send(text);
        }
        waiting = undefined;
      };
      ws.onmessage = event => {
        // Google sends its JSON in binary messages.
        const text = typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
        let frame: Frame;
        try {
          frame = JSON.parse(text);
        } catch {
          return;
        }
        toProduct(frame);
      };
      let over = false;
      const end = (code: number, reason: string): void => {
        if (!over) {
          over = true;
          onClose(code, reason);
        }
      };
      ws.onclose = event => end(event.code, withoutKey(event.reason));
      // Older versions of Node 22 say nothing but "error" when the connection is refused at the door; without this the run
      // would wait for its time limit. The error's own text may hold the address with the key, so it is not passed on.
      ws.onerror = () => {
        if (ws.readyState !== WebSocket.OPEN) {
          setTimeout(() => end(1006, ''), 0);
        }
      };
    },
    receive(frame) {
      const setup = (frame as { setup?: object } | null)?.setup;
      const text = JSON.stringify(setup ? { ...(frame as object), setup: { ...setup, model: `models/${model}` } } : frame);
      if (waiting) {
        waiting.push(text);
      } else if (socket?.readyState === WebSocket.OPEN) {
        socket.send(text);
      }
    },
    close() {
      waiting = undefined;
      socket?.close(1000);
    }
  };
}

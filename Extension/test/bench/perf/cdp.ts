// Perf bench (test-only): a small browser-level DevTools Protocol client. Playwright gives no CDP session for a
// service worker, so the bench starts Chromium with --remote-debugging-port=0, reads DevToolsActivePort from the
// profile, and talks to the browser target over a WebSocket (Node 22's built-in one). It is used to:
// - stop the extension's service worker on demand (Target.closeTarget), as Chrome does after 30 s idle;
// - see each fresh start of the worker (Inspector.workerScriptLoaded / targetReloadedAfterCrash, or a new target);
// - read the worker's JS heap (Runtime.getHeapUsage after HeapProfiler.collectGarbage) and its counters.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkerCounters } from './instrument.ts';

interface CdpMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly message: string };
  readonly sessionId?: string;
}

interface TargetInfo {
  readonly targetId: string;
  readonly type: string;
  readonly url: string;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function readDevToolsEndpoint(userDataDir: string, timeoutMs = 10_000): Promise<string> {
  const file = join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const [port, path] = readFileSync(file, 'utf8').split('\n');
      if (port && path) {
        return `ws://127.0.0.1:${port.trim()}${path.trim()}`;
      }
    }
    await delay(100);
  }
  throw new Error(`No DevToolsActivePort in ${userDataDir}: was Chromium started with --remote-debugging-port=0?`);
}

export class CdpClient {
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (m: CdpMessage) => void; reject: (e: Error) => void }>();
  private readonly listeners: Array<(m: CdpMessage) => void> = [];

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', event => {
      const message = JSON.parse(String(event.data)) as CdpMessage;
      if (message.id !== undefined) {
        const waiter = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) {
          waiter?.reject(new Error(message.error.message));
        } else {
          waiter?.resolve(message);
        }
        return;
      }
      for (const listener of this.listeners) {
        listener(message);
      }
    });
  }

  static async connect(endpoint: string): Promise<CdpClient> {
    const ws = new WebSocket(endpoint);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error(`Could not connect to ${endpoint}`)), { once: true });
    });
    return new CdpClient(ws);
  }

  on(listener: (m: CdpMessage) => void): void {
    this.listeners.push(listener);
  }

  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = ++this.nextId;
    const reply = await new Promise<CdpMessage>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    return reply.result ?? {};
  }

  close(): void {
    this.ws.close();
  }
}

/** The extension's service worker seen through CDP: wakes, stop, heap, counters. */
export class WorkerProbe {
  private targetId = '';
  private sessionId = '';
  /** Fresh starts of the worker script since the probe attached. */
  starts = 0;
  running = true;

  private constructor(
    private readonly cdp: CdpClient,
    private readonly extensionId: string
  ) {}

  static async attach(cdp: CdpClient, extensionId: string): Promise<WorkerProbe> {
    const probe = new WorkerProbe(cdp, extensionId);
    cdp.on(message => probe.onEvent(message));
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = (await cdp.send('Target.getTargets')) as { targetInfos: TargetInfo[] };
    const sw = targetInfos.find(t => probe.isOurWorker(t));
    if (!sw) {
      throw new Error(`No service worker target for extension ${extensionId}`);
    }
    await probe.attachTo(sw.targetId);
    return probe;
  }

  private isOurWorker(t: TargetInfo): boolean {
    return t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${this.extensionId}/`);
  }

  private async attachTo(targetId: string): Promise<void> {
    this.targetId = targetId;
    const { sessionId } = (await this.cdp.send('Target.attachToTarget', { targetId, flatten: true })) as { sessionId: string };
    this.sessionId = sessionId;
    this.running = true;
  }

  private onEvent(message: CdpMessage): void {
    if (message.method === 'Target.targetCreated') {
      const info = message.params?.targetInfo as TargetInfo | undefined;
      if (info && this.isOurWorker(info) && info.targetId !== this.targetId) {
        // A new worker target (Chrome may give a restarted worker a new one): follow it.
        this.starts += 1;
        void this.attachTo(info.targetId).catch(() => {});
      }
      return;
    }
    if (message.sessionId !== this.sessionId) {
      return;
    }
    if (message.method === 'Inspector.targetReloadedAfterCrash') {
      this.starts += 1;
      this.running = true;
    } else if (message.method === 'Inspector.targetCrashed') {
      this.running = false;
    }
  }

  /** Stops the worker the way an idle timeout would (the next event starts it again). */
  async stop(): Promise<void> {
    if (!this.running) {
      return;
    }
    this.running = false;
    await this.cdp.send('Target.closeTarget', { targetId: this.targetId });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const reply = (await this.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, this.sessionId)) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string };
    };
    if (reply.exceptionDetails) {
      throw new Error(`Worker evaluate failed: ${reply.exceptionDetails.text ?? expression}`);
    }
    return reply.result?.value as T;
  }

  counters(): Promise<WorkerCounters> {
    return this.evaluate<WorkerCounters>('globalThis.__wkPerf.snapshot()');
  }

  resetCounters(): Promise<void> {
    return this.evaluate<void>('globalThis.__wkPerf.reset()');
  }

  /** Used JS heap of the worker in bytes, after a garbage collection. */
  async heapUsed(): Promise<number> {
    await this.cdp.send('HeapProfiler.collectGarbage', {}, this.sessionId);
    const { usedSize } = (await this.cdp.send('Runtime.getHeapUsage', {}, this.sessionId)) as { usedSize: number };
    return usedSize;
  }
}

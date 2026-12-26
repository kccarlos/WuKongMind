// Voice bench: the parts of the Chrome side that run without Chrome: the WebSocket server, the live endpoint, the way to
// Google (against a stand-in on this machine), the sound probe, and the table of the free runs.
import { createServer } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TtsService } from '@/services/voice/tts-service';
import { renderFakeSummary } from '../bench/voice/adapters/chrome/fake-summary';
import { createPlayerText } from '../bench/voice/adapters/chrome/player-text';
import { installSoundProbe, type SoundMark } from '../bench/voice/adapters/chrome/sound-probe';
import { createEventLog, ofType, soundsOf } from '../bench/voice/core/events';
import { playFake } from '../bench/voice/fake/play';
import { matchRuns } from '../bench/voice/servers/backend-gate';
import { googleUpstream } from '../bench/voice/servers/google-upstream';
import { type LiveUpstream, readingMs, refusalOf, startLiveEndpoint } from '../bench/voice/servers/live-endpoint';
import { acceptSocket, encodeFrame, OPCODE, type ServerSocket, type SocketEvents } from '../bench/voice/servers/ws-server';
import { toy } from '../bench/voice/tasks/toy';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

/** A local WebSocket server; `events` is made for each connection. */
async function serve(events: (socket: () => ServerSocket | undefined, url: string) => SocketEvents): Promise<string> {
  const server = createServer();
  server.on('upgrade', (request, raw, head) => {
    const socket: ServerSocket | undefined = acceptSocket(
      request,
      raw,
      head,
      events(() => socket, request.url ?? '')
    );
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

const opened = (socket: WebSocket): Promise<unknown> => new Promise(resolve => socket.addEventListener('open', resolve, { once: true }));
const nextMessage = (socket: WebSocket): Promise<unknown> =>
  new Promise(resolve => socket.addEventListener('message', event => resolve(event.data), { once: true }));
const closed = (socket: WebSocket): Promise<{ code: number; reason: string }> =>
  new Promise(resolve => socket.addEventListener('close', ({ code, reason }) => resolve({ code, reason }), { once: true }));

/** Refused at the door. Node 22 before 22.24 fires no "close" for that, only "error". */
const refused = (socket: WebSocket): Promise<unknown> =>
  new Promise((resolve, reject) => {
    socket.addEventListener('error', resolve, { once: true });
    socket.addEventListener('open', () => reject(new Error('it was let in')), { once: true });
  });

describe('voice bench: WebSocket server', () => {
  const echo = () =>
    serve(socket => ({
      onMessage: text => socket()?.send(text),
      onClose: () => undefined
    }));

  it.each([0, 1, 125, 126, 65_535, 65_536, 3_000_000])('echoes a message of %i characters', async length => {
    const socket = new WebSocket(await echo());
    await opened(socket);
    const text = '猴a'.repeat(Math.ceil(length / 2)).slice(0, length);
    const answer = nextMessage(socket);
    socket.send(text);
    expect((await answer) === text).toBe(true);
    socket.close();
  });

  it('keeps messages apart that arrive together', async () => {
    const socket = new WebSocket(await echo());
    await opened(socket);
    const got: unknown[] = [];
    socket.addEventListener('message', event => got.push(event.data));
    const sent = Array.from({ length: 200 }, (_, i) => `message ${i}`);
    for (const text of sent) {
      socket.send(text);
    }
    await vi.waitFor(() => expect(got).toEqual(sent), 10_000);
    socket.close();
  });

  it('passes a close on, with its code and reason, both ways', async () => {
    const ends: unknown[] = [];
    const address = await serve(socket => ({
      onMessage: () => socket()?.close(1011, `${'很'.repeat(60)}long`),
      onClose: (code, reason) => ends.push([code, reason])
    }));
    const first = new WebSocket(address);
    await opened(first);
    const end = closed(first);
    first.send('close me');
    expect(await end).toEqual({ code: 1011, reason: '很'.repeat(41) }); // cut to the 123 bytes that are allowed
    const second = new WebSocket(address);
    await opened(second);
    second.close(3_001, 'bye');
    await vi.waitFor(
      () =>
        expect(ends).toEqual([
          [1011, ''],
          [3_001, 'bye']
        ]),
      10_000
    );
  });

  /** Frames that no well-behaved client sends, written by hand. */
  async function rawClient(address: string): Promise<{ write(frame: Buffer): void; received(): Buffer; leave(): void }> {
    const { port } = new URL(address);
    const socket = connect(Number(port), '127.0.0.1');
    cleanups.push(() => socket.destroy());
    const chunks: Buffer[] = [];
    socket.on('data', chunk => chunks.push(chunk));
    socket.write(
      `GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${Buffer.alloc(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`
    );
    const all = (): Buffer => Buffer.concat(chunks);
    await vi.waitFor(() => expect(all().includes('\r\n\r\n')).toBe(true), 10_000);
    const start = all().indexOf('\r\n\r\n') + 4;
    return { write: frame => socket.write(frame), received: () => all().subarray(start), leave: () => void socket.end() };
  }
  const masked = (opcode: number, text: string, fin = true): Buffer => {
    const plain = encodeFrame(opcode, Buffer.from(text), fin);
    const payload = Buffer.from(text);
    const header = plain.subarray(0, plain.length - payload.length);
    header[1] = (header[1] ?? 0) | 0x80;
    const mask = Buffer.from([1, 2, 3, 4]);
    return Buffer.concat([header, mask, payload.map((byte, i) => byte ^ (mask[i % 4] ?? 0))]);
  };

  it('joins a message sent in fragments, answers a ping between them, and takes bytes one at a time', async () => {
    const got: string[] = [];
    const client = await rawClient(await serve(() => ({ onMessage: text => got.push(text), onClose: () => undefined })));
    const bytes = Buffer.concat([
      masked(OPCODE.text, '{"half":', false),
      masked(OPCODE.ping, 'are you there'),
      masked(OPCODE.continuation, '"whole', false),
      masked(OPCODE.continuation, '"}')
    ]);
    for (const byte of bytes) {
      client.write(Buffer.from([byte]));
    }
    await vi.waitFor(() => expect(got).toEqual(['{"half":"whole"}']), 10_000);
    expect(client.received()).toEqual(encodeFrame(OPCODE.pong, Buffer.from('are you there')));
  });

  it('notices a client that leaves without a word', async () => {
    const ends: number[] = [];
    const client = await rawClient(await serve(() => ({ onMessage: () => undefined, onClose: code => ends.push(code) })));
    client.leave();
    await vi.waitFor(() => expect(ends).toEqual([1006]), 10_000);
  });

  it('closes on a frame without a mask', async () => {
    const ends: number[] = [];
    const client = await rawClient(await serve(() => ({ onMessage: () => undefined, onClose: code => ends.push(code) })));
    client.write(encodeFrame(OPCODE.text, Buffer.from('plain')));
    await vi.waitFor(() => expect(ends).toEqual([1002]), 10_000);
  });
});

describe('voice bench: live endpoint', () => {
  const silentModel: LiveUpstream = { connect: () => undefined, receive: () => undefined, close: () => undefined };
  const live = async (options: Partial<Parameters<typeof startLiveEndpoint>[0]> = {}) => {
    const log = createEventLog('run', () => 0);
    const endpoint = await startLiveEndpoint({ log, watchers: [], upstream: () => silentModel, ...options });
    cleanups.push(() => endpoint.close());
    const address = `${endpoint.baseUrl.replace('http', 'ws')}/BidiGenerateContent?key=made-up`;
    return { log, endpoint, address };
  };

  it('gives a read-aloud text the sound of its length, in the form the product reads', async () => {
    const texts: string[] = [];
    const { endpoint } = await live({ onReadAloud: text => texts.push(text) });
    const spoken = await new TtsService().synthesize({
      text: '三分糖 is fine',
      engine: 'google',
      secrets: { gemini: { apiKey: 'made-up', baseUrl: endpoint.baseUrl } },
      consent: { providers: { gemini: { status: 'allowed', timestamp: '2026-06-01T00:00:00.000Z' } }, voice: {} }
    });
    expect(texts).toEqual(['三分糖 is fine']);
    expect(spoken).toMatchObject({ status: 'ok', totalDurationSeconds: readingMs('三分糖 is fine') / 1000 });
  });

  it('tells a refusal from an ordinary end', () => {
    expect(refusalOf(1000, '')).toBeUndefined();
    expect(refusalOf(1007, 'Request contains an invalid argument.')).toBeUndefined();
    expect(refusalOf(1008, 'Operation is not implemented')).toBeUndefined();
    for (const reason of [
      'You exceeded your current quota, please check your plan and billing details.',
      'Resource has been exhausted (e.g. check quota).',
      'RESOURCE_EXHAUSTED',
      'The model is overloaded.'
    ]) {
      expect(refusalOf(1008, reason)).toBe('try again');
    }
    expect(refusalOf(1011, 'Internal error encountered.')).toBe('try again');
    expect(refusalOf(1006, '')).toBe('try again');
    expect(refusalOf(1007, 'API key not valid. Please pass a valid API key.')).toBe('hopeless');
    expect(refusalOf(1008, 'Your project has been denied access.')).toBe('hopeless');
    expect(refusalOf(1011, 'Your prepayment credits are depleted.')).toBe('hopeless');
  });

  it('logs a refusal, ends the wait for sound, and does not let the product try again', async () => {
    let refuse: (code: number, reason: string) => void = () => undefined;
    const upstream = (): LiveUpstream => ({
      ...silentModel,
      connect: (_send, onClose) => {
        refuse = onClose;
      }
    });
    const { log, endpoint, address } = await live({ upstream });
    const socket = new WebSocket(address);
    await opened(socket);
    const end = closed(socket);
    refuse(1011, 'Resource has been exhausted (e.g. check quota).');
    expect(await end).toMatchObject({ code: 1011 });
    await endpoint.whenListening(1_000);
    expect(ofType(log.events, 'rate_limited').map(e => e.data)).toEqual([
      { service: 'voice', message: 'closed (1011): Resource has been exhausted (e.g. check quota).' }
    ]);
    await refused(new WebSocket(address));
  });

  it('notices when Google does not even open the line, and says so once', async () => {
    const google = createServer();
    google.on('upgrade', (_request, raw) => raw.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'));
    await new Promise<void>(resolve => google.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise(resolve => google.close(resolve)));
    const address = `ws://127.0.0.1:${(google.address() as AddressInfo).port}/`;
    const {
      log,
      endpoint,
      address: local
    } = await live({ upstream: () => googleUpstream({ apiKey: 'FAKE-KEY', model: 'gemini-priced', address }) });
    const product = new WebSocket(local);
    const end = closed(product);
    await endpoint.whenListening(3_000);
    expect(await end).toMatchObject({ code: 1011 });
    expect(ofType(log.events, 'rate_limited').map(e => e.data)).toEqual([{ service: 'voice', message: 'closed (1006)' }]);
  });

  it('carries frames to Google and back, with the key only on that line and the model that is priced', async () => {
    const KEY = 'FAKE-KEY-that-nobody-may-see';
    const google: { url: string; frames: unknown[]; socket: () => ServerSocket | undefined }[] = [];
    const address = await serve((socket, url) => {
      const line = { url, frames: [] as unknown[], socket };
      google.push(line);
      return { onMessage: text => line.frames.push(JSON.parse(text)), onClose: () => undefined };
    });
    const seen: unknown[] = [];
    const watcher = { fromModel: (frame: unknown) => seen.push(frame), fromProduct: (frame: unknown) => seen.push(frame) };
    const hopeless: string[] = [];
    const {
      log,
      endpoint,
      address: local
    } = await live({
      watchers: [watcher as never],
      upstream: () => googleUpstream({ apiKey: KEY, model: 'gemini-priced', address }),
      onHopeless: message => hopeless.push(message)
    });
    const product = new WebSocket(local);
    await opened(product);
    product.send(JSON.stringify({ setup: { model: 'models/something-else', tools: [] } }));
    await vi.waitFor(() => expect(google[0]?.frames).toEqual([{ setup: { model: 'models/gemini-priced', tools: [] } }]), 10_000);
    expect(google[0]?.url).toBe(`/?key=${KEY}`);

    const answer = nextMessage(product);
    google[0]?.socket()?.send('{"setupComplete":{}}');
    expect(await answer).toBe('{"setupComplete":{}}');
    const end = closed(product);
    google[0]?.socket()?.close(1008, `API key ${KEY} not valid`);
    expect(await end).toEqual({ code: 1008, reason: 'API key [secret removed] not valid' });
    expect(hopeless).toEqual(['closed (1008): API key [secret removed] not valid']);
    expect(JSON.stringify([seen, log.events, endpoint])).not.toContain(KEY);
  });
});

describe('voice bench: which hand-off a request belongs to', () => {
  it('is not confused by the cache mark that moves from message to message', () => {
    const log = createEventLog('run', () => 0);
    const runOf = matchRuns(log);
    log.emit('hand_off', { agentRunId: 'hand-off-1', text: 'a' });
    const first = { type: 'text', text: 'do it' };
    expect(runOf({ messages: [{ role: 'user', content: [{ ...first, cache_control: { type: 'ephemeral' } }] }] })).toBe('hand-off-1');
    expect(
      runOf({
        messages: [
          { role: 'user', content: [first] },
          { role: 'assistant', content: [] }
        ]
      })
    ).toBe('hand-off-1');
  });
});

describe('voice bench: sound probe', () => {
  /** Runs the probe from its source text in an empty world, as Playwright does, around stand-ins for the browser's sound. */
  function installInFakePage(protocol = 'chrome-extension:') {
    let now = 1_000;
    const marks: SoundMark[] = [];
    const timers = new Map<number, { at: number; run: () => void }>();
    let timerIds = 0;
    class FakeTarget {
      private readonly listeners = new Map<string, (() => void)[]>();
      addEventListener(type: string, run: () => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), run]);
      }
      fire(type: string): void {
        for (const run of this.listeners.get(type) ?? []) {
          run();
        }
      }
    }
    class FakeNode extends FakeTarget {
      start(_when?: number): void {}
      stop(_when?: number): void {}
    }
    class FakeContext extends FakeTarget {
      currentTime = 5;
      state = 'running';
      createBufferSource(): FakeNode {
        return new FakeNode();
      }
    }
    const speech = { speak: (_utterance: unknown) => undefined, cancel: () => undefined };
    const page = {
      location: { protocol },
      navigator: { mediaDevices: { getUserMedia: async (_constraints: unknown) => 'stream' } },
      AudioContext: FakeContext as unknown as new (options?: { sampleRate?: number }) => FakeContext,
      speechSynthesis: speech,
      Date: { now: () => now },
      setTimeout: (run: () => void, ms: number) => {
        timerIds += 1;
        timers.set(timerIds, { at: now + ms, run });
        return timerIds;
      },
      clearTimeout: (id: number) => timers.delete(id),
      mark: (mark: SoundMark) => void marks.push(mark)
    };
    runInNewContext(`(${installSoundProbe.toString()})('mark')`, page);
    const pass = (ms: number): void => {
      now += ms;
      for (const [id, timer] of timers) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.run();
        }
      }
    };
    return { page, marks, pass, FakeContext, FakeTarget };
  }

  it('measures when the voice starts, ignores small gaps, and sees an interruption at once', async () => {
    const { page, marks, pass } = installInFakePage();
    await page.navigator.mediaDevices.getUserMedia({ audio: true });
    const listening = new page.AudioContext();
    listening.createBufferSource().start(0); // the microphone's line: not a sound of the product
    expect(marks).toEqual([]);

    const voice = new page.AudioContext({ sampleRate: 24_000 });
    const [first, second] = [voice.createBufferSource(), voice.createBufferSource()];
    first.start(5.2);
    expect(marks).toEqual([{ channel: 'voice', playing: true, at: 1_200 }]);
    pass(500);
    first.fire('ended');
    pass(100);
    second.start(5); // the next piece came a little late
    pass(1_000);
    expect(marks).toHaveLength(1);
    second.stop(0);
    second.fire('ended');
    expect(marks[1]).toEqual({ channel: 'voice', playing: false, at: 2_600 });

    const third = voice.createBufferSource();
    third.start(5);
    pass(400);
    third.fire('ended');
    pass(300);
    expect(marks.slice(2)).toEqual([
      { channel: 'voice', playing: true, at: 2_600 },
      { channel: 'voice', playing: false, at: 3_000 } // when it ended, not when the wait for more was over
    ]);
  });

  it('tells the read-aloud player from the voice, and a pause from an end', async () => {
    const { page, marks } = installInFakePage();
    await page.navigator.mediaDevices.getUserMedia({ audio: true });
    new page.AudioContext({ sampleRate: 24_000 });
    const player = new page.AudioContext({ sampleRate: 8_000 });
    player.createBufferSource().start(5);
    player.state = 'suspended';
    player.fire('statechange');
    player.state = 'running';
    player.fire('statechange');
    expect(marks.map(mark => [mark.channel, mark.playing])).toEqual([
      ['player', true],
      ['player', false],
      ['player', true]
    ]);
  });

  it("hears the browser's own reading voice, with its text", () => {
    const { page, marks, FakeTarget } = installInFakePage();
    const utterance = Object.assign(new FakeTarget(), { text: '第一条' });
    page.speechSynthesis.speak(utterance);
    expect(marks).toEqual([]);
    utterance.fire('start');
    page.speechSynthesis.cancel();
    expect(marks).toEqual([
      { channel: 'player', playing: true, at: 1_000, text: '第一条' },
      { channel: 'player', playing: false, at: 1_000 }
    ]);
  });

  it('leaves ordinary pages alone', () => {
    const { page, FakeContext } = installInFakePage('https:');
    expect(page.AudioContext).toBe(FakeContext);
  });

  it('adds the text the player reads, also when it is made in several pieces, and keeps the order', () => {
    const log = createEventLog('run', () => 0);
    const pieces = ['Part one.'];
    const waiting: (() => void)[] = [];
    const player = createPlayerText({ log, pieces: () => pieces, schedule: run => void waiting.push(run) });
    player.log({ channel: 'player', playing: true, at: 10 });
    pieces.push('Part two.');
    player.log({ channel: 'player', playing: false, at: 40 });
    player.log({ channel: 'voice', playing: true, at: 45 });
    waiting.shift()?.();
    pieces.push('Another text.');
    player.log({ channel: 'player', playing: true, at: 90 });
    waiting.shift()?.();
    expect(soundsOf(log.events, 'player').map(e => [e.t, e.data])).toEqual([
      [10, { channel: 'player', playing: true, text: 'Part one. Part two.', measured: true }],
      [40, { channel: 'player', playing: false, measured: true }],
      [90, { channel: 'player', playing: true, text: 'Another text.', measured: true }]
    ]);
  });

  it('prefers measured sound to estimated sound, channel by channel', () => {
    const log = createEventLog('run', () => 0);
    log.emit('sound', { channel: 'voice', playing: true }, { at: 1 });
    log.emit('sound', { channel: 'player', playing: true }, { at: 2 });
    log.emit('sound', { channel: 'voice', playing: false }, { at: 9 });
    log.emit('sound', { channel: 'voice', playing: true, measured: true }, { at: 3 });
    expect(soundsOf(log.events, 'voice').map(e => e.t)).toEqual([3]);
    expect(soundsOf(log.events, 'player').map(e => e.t)).toEqual([2]);
  });
});

describe('voice bench: the toy task of the audio proof', () => {
  it('passes for its reference and fails for each near miss', async () => {
    for (const variant of toy.variants) {
      expect((await playFake(toy, variant, variant.reference)).grade).toMatchObject({ outcome: 'pass', reasons: [] });
      for (const script of Object.values(variant.nearMisses)) {
        expect((await playFake(toy, variant, script)).grade.outcome).toBe('fail');
      }
    }
  });
});

describe('voice bench: the table of the free runs', () => {
  it('counts every outcome and keeps a reason on its line', () => {
    const run = { task: 'toy', variant: 'plain', number: 0, remarks: [], seconds: 12.4 };
    const table = renderFakeSummary([
      { ...run, outcome: 'pass', reasons: [] },
      { ...run, variant: 'stop', outcome: 'fail', reasons: ['a | b\nc'], remarks: ['a card'] }
    ]);
    expect(table).toContain('1 pass, 1 fail, 0 invalid, 0 error, 0 not run.');
    expect(table).toContain('| toy | stop | FAIL | 12 s | a \\| b c; a card |');
  });
});

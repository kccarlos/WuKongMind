// Voice bench: the event log, the moments at which the user speaks, and the backend gate.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startRelayServer } from '../bench/harness/relay-server';
import type { VoiceAdapter } from '../bench/voice/core/adapter';
import { fakeClock } from '../bench/voice/core/clock';
import { type BenchEvent, createEventLog, ofType, readLog, validateLog, writeLog } from '../bench/voice/core/events';
import { trackPageState } from '../bench/voice/core/page-tracker';
import { runVariant } from '../bench/voice/core/run';
import { pageHas, type UserMove, type Variant } from '../bench/voice/core/task';
import { gateBackend } from '../bench/voice/servers/backend-gate';
import { toy } from '../bench/voice/tasks/toy';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wk-voice-bench-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('voice bench: event log', () => {
  const goodRun = (): BenchEvent[] => {
    let time = 0;
    const log = createEventLog('run', () => time);
    log.emit('run_start', { task: 'toy' });
    log.emit('page_state', { state: { on: false } });
    time = 100;
    log.emit('speech_start', { clipId: 'q1' });
    log.emit('speech_end', { clipId: 'q1' }, { at: 300 });
    time = 400;
    log.emit('page_state', { state: { on: true } });
    log.emit('run_end', { reason: 'done' });
    return [...log.events];
  };
  const renumber = (events: BenchEvent[]): BenchEvent[] => events.map((event, seq) => ({ ...event, seq }));

  it('survives a trip through a JSONL file', () => {
    const path = join(tempDir(), 'new-folder', 'run.jsonl');
    writeLog(path, goodRun());
    expect(readLog(path)).toEqual(goodRun());
  });

  it('never keeps keys or audio', () => {
    const log = createEventLog('run', () => 0);
    log.emit('heard', { text: `ws://host/live?key=super-secret-value ${'QUJD'.repeat(100)}`, final: true });
    log.emit('page_state', { state: { apiKey: 'plain-value', pcm: new Uint8Array(4) as unknown as string } });
    const text = JSON.stringify(log.events);
    expect(text).not.toMatch(/super-secret-value|plain-value|QUJDQUJD|"0":0/);
    expect(text).toContain('host/live');
  });

  it('accepts a complete run and names what is missing or out of order', () => {
    expect(validateLog(goodRun())).toEqual([]);
    expect(validateLog([])).toEqual(['the log is empty']);
    const without = (index: number): string[] => validateLog(renumber(goodRun().filter((_, i) => i !== index)));
    expect(without(0)).toEqual(['run_start is missing, repeated or not first']);
    expect(without(1)).toEqual(['the page state before anything happened is missing']);
    expect(without(3)).toEqual(['clip q1 has no end']);
    expect(without(4)).toEqual(['the page state was not read after the last speech or action']);
    expect(without(5)).toEqual(['run_end is missing, repeated or not last']);
    expect(validateLog(goodRun().filter((_, i) => i !== 3))).toContain('seq has a gap or is out of order');
    const swapped = goodRun().map(event => (event.type === 'speech_end' ? { ...event, t: 50 } : event));
    expect(validateLog(swapped)).toEqual(['clip q1 ends before it starts']);
  });
});

describe('voice bench: when the user speaks', () => {
  const on = pageHas({ on: true });
  const [plain] = toy.variants;

  /** Plays the moves over a scripted series of page readings; the run ends with the last one. */
  async function watch(readings: readonly boolean[], moves: Variant['moves'], playMs = 0) {
    const clock = fakeClock();
    const log = createEventLog('run', clock.now);
    let look = 0;
    const adapter: VoiceAdapter = {
      name: 'scripted readings',
      open: async () => {},
      visit: async () => {},
      startVoice: async () => {},
      load: async () => {},
      background: async () => {},
      async play(clipId) {
        log.emit('speech_start', { clipId });
        await clock.sleep(playMs);
        log.emit('speech_end', { clipId });
      },
      readPage: async () => ({ on: readings[look++] ?? false, look }),
      close: async () => {}
    };
    if (!plain) {
      throw new Error('the toy task has no variant');
    }
    const says = Object.fromEntries(moves.map(move => [move.clip, '...']));
    const { grade } = await runVariant(
      toy,
      { ...plain, says, moves, expected: {}, unchanged: [], rules: [] },
      {
        adapter,
        log,
        clock,
        backend: { holding: () => false, open: () => 0, release: () => false },
        clip: id => ({ id, samples: new Int16Array(1), sampleRate: 24_000 }),
        url: path => path,
        abort: () => (look >= readings.length ? 'no more readings' : undefined)
      }
    );
    // The page as it was when each clip was started: `look` counts the readings.
    const readingAt = (t: number): unknown => ofType(log.events, 'page_state').findLast(e => e.t <= t)?.data.state.look;
    return {
      grade,
      played: ofType(log.events, 'trigger_fired').map(e => [e.data.clipId, readingAt(e.t)]),
      missed: ofType(log.events, 'trigger_missed').map(e => e.data)
    };
  }
  const move = (extra: Partial<UserMove> = {}): Variant['moves'] => [{ clip: 'q2', when: on, ...extra }];

  it('is once, at the second reading in a row that shows the state', async () => {
    const run = await watch([false, true, false, true, true, true, true], move());
    expect(run.played).toEqual([['q2', 5]]);
    expect(run.grade.outcome).toBe('pass');
  });

  it('never comes when the run ends before the state holds', async () => {
    const run = await watch([false, true, false], move());
    expect(run).toMatchObject({ played: [], missed: [{ clipId: 'q2', reason: expect.stringContaining('run ended') }] });
    expect(run.grade.outcome).toBe('invalid');
  });

  it('has passed, and is not late, after the point of no return', async () => {
    // The state is reached on reading 2; reading 3, which should confirm it, already shows the point of no return.
    const run = await watch([false, true, true, true], move({ before: ({ state }) => Number(state.look) >= 3 }));
    expect(run).toMatchObject({ played: [], missed: [{ reason: expect.stringContaining('no return') }] });
    expect(run.grade.outcome).toBe('invalid');
  });

  it("is the product's fault when getting there was its job", async () => {
    const { grade, missed } = await watch([false, false, false], move({ whenMissed: 'fail' }));
    expect(missed).toMatchObject([{ blame: 'product' }]);
    expect(grade).toMatchObject({ outcome: 'fail', reasons: ['never got to "q2"'] });
  });

  it('needs two readings for the second move too, also right after the opening one', async () => {
    // One flicker, at the first reading after the user has finished the opening request.
    const run = await watch([false, false, true, false, false, false], [{ clip: 'q1' }, { clip: 'q2', when: on }]);
    expect(run.played.map(([clip]) => clip)).toEqual(['q1']);
  });
});

describe('voice bench: page tracker', () => {
  it('puts a page change down to the action that is open, and to nobody when none is', async () => {
    const log = createEventLog('run', () => 0);
    let note = '';
    const page = trackPageState(log, async () => ({ note }));
    await page.read();
    log.emit('action', { phase: 'start', callId: 'c1', tool: 'type', changesPage: true, agentRunId: 'h1' });
    note = 'typed';
    await page.read();
    await page.read(); // unchanged: not logged again
    log.emit('action', { phase: 'end', callId: 'c1', tool: 'type', changesPage: true, agentRunId: 'h1' });
    note = 'by itself';
    await page.read();
    expect(ofType(log.events, 'page_state').map(e => e.data)).toEqual([
      { state: { note: '' } },
      { state: { note: 'typed' }, callId: 'c1', agentRunId: 'h1' },
      { state: { note: 'by itself' } }
    ]);
  });
});

describe('voice bench: backend gate behind the real relay', () => {
  async function startGated(hold: number) {
    const log = createEventLog('run', () => 0);
    const backend = gateBackend(
      { next: async n => (n === 1 ? { tool_calls: [{ name: 'click', arguments: {} }] } : { text: `answer ${n}` }) },
      { log, hold, agentRunOf: () => 'h1' }
    );
    const relay = await startRelayServer(tempDir(), 0, backend.source);
    cleanups.push(() => relay.close());
    const ask = (content: unknown, signal?: AbortSignal): Promise<string> =>
      fetch(`${relay.origin}/v1/messages`, {
        method: 'POST',
        body: JSON.stringify({ model: 'toy', messages: [{ role: 'user', content }] }),
        signal
      }).then(res => res.text());
    const kinds = () => log.events.map(e => (e.type === 'action' ? `action ${e.data.phase}` : e.type));
    return { log, backend, ask, kinds };
  }

  it('holds the chosen reply until it is released, and reads the actions off the traffic', async () => {
    const { log, backend, ask, kinds } = await startGated(2);
    expect(await ask('hello')).toContain('toolu_relay_1_0');
    let arrived = false;
    const second = ask([{ type: 'tool_result', tool_use_id: 'toolu_relay_1_0', content: 'ok' }]).then(text => {
      arrived = true;
      return text;
    });
    expect(await backend.whenHeld()).toBe(2);
    expect(arrived).toBe(false);
    expect(backend.release()).toBe(true);
    expect(await second).toContain('answer 2');
    expect(kinds()).toEqual([
      'backend_request',
      'backend_reply',
      'action start',
      'action end',
      'backend_request',
      'backend_held',
      'backend_released',
      'backend_reply'
    ]);
    expect(ofType(log.events, 'action')[1]?.data).toMatchObject({ callId: 'toolu_relay_1_0', agentRunId: 'h1', ok: true });
  });

  it.each([
    [
      'a click that gives nothing back',
      "document.querySelector('a').click()",
      '<untrusted_web_content tool="run_js">\nundefined\n</untrusted_web_content>',
      []
    ],
    ['a click that says it clicked', "document.querySelector('a').click(); return 'clicked'", '"clicked"', ['/']],
    ['a look at the page', "return document.querySelector('#days').textContent", '"37 days"', ['/returns.html']]
  ])('knows whether run_js read the page that it leaves open: %s', async (_name, code, content, read) => {
    const log = createEventLog('run', () => 0);
    const state = (path: string) => log.emit('page_state', { state: { path } });
    const backend = gateBackend({ next: async () => ({ tool_calls: [{ name: 'run_js', arguments: { code } }] }) }, { log });
    const opens = code.includes('click');
    state(opens ? '/' : '/returns.html');
    await backend.source.next(1, {}, '');
    state('/returns.html');
    await backend.source.next(
      2,
      { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_relay_1_0', content }] }] },
      ''
    );
    expect(ofType(log.events, 'page_read').map(e => e.data.path)).toEqual(read);
  });

  it('lets go when the client leaves, and logs no reply and no action for it', async () => {
    const { log, backend, ask, kinds } = await startGated(1);
    const client = new AbortController();
    const request = ask('hello', client.signal);
    await backend.whenHeld();
    client.abort();
    await expect(request).rejects.toThrow();
    await vi.waitFor(() => expect(ofType(log.events, 'backend_released')[0]?.data).toEqual({ n: 1, reason: 'aborted' }), {
      timeout: 20_000
    });
    expect(backend.release()).toBe(false);
    expect(await ask('hello again')).toContain('answer 2');
    expect(kinds()).toEqual(['backend_request', 'backend_held', 'backend_released', 'backend_request', 'backend_reply']);
  }, 60_000);
});

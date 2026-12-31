// Voice bench: the parts of the iPhone adapter that need no iPhone: the line to the app, what the app's player tells, which
// hand-off a request belongs to, the numbers of a run, and the drafts made from misses.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startRelayServer } from '../bench/harness/relay-server';
import { type AppEvent, type AppLink, startAppLink } from '../bench/voice/adapters/ios/app-link';
import { createAppTap, playerTime, withFailures } from '../bench/voice/adapters/ios/app-tap';
import { type IosRun, summarize } from '../bench/voice/adapters/ios/report';
import { matchNewestRequest } from '../bench/voice/adapters/ios/runs';
import type { Clock } from '../bench/voice/core/clock';
import { type BenchEvent, createEventLog, ofType } from '../bench/voice/core/events';
import { measure, spread } from '../bench/voice/core/measure';
import { openIn, readMisses } from '../bench/voice/misses/drafts';
import { TASKS } from '../bench/voice/tasks';

const sound = (ms: number) => ({ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(ms * 48).toString('base64') } });

function appTap() {
  let time = 1_000;
  const clock: Clock = { now: () => time, sleep: async () => undefined };
  const log = createEventLog('run', clock.now);
  const tap = createAppTap({ log, clock });
  const said = () => ofType(log.events, 'voice_said').map(e => [e.data.text, Math.round(e.t)]);
  return {
    log,
    tap,
    said,
    /** Lets the time pass in steps, as the runner does. */
    until(end: number) {
      while (time < end) {
        time = Math.min(end, time + 50);
        tap.tick();
      }
    }
  };
}

describe('what the app says', () => {
  it('counts when the app plays it, not when it arrives', () => {
    const { tap, said, until, log } = appTap();
    tap.fromModel({ serverContent: { modelTurn: { parts: [sound(1_000)] }, outputTranscription: { text: 'All done.' } } });
    tap.fromModel({ serverContent: { turnComplete: true } });
    until(5_000);
    expect(said()).toEqual([]);
    expect(ofType(log.events, 'sound')).toEqual([]);
    tap.fromApp({ event: 'begins', at: 5_000, ms: 1_000 });
    tap.fromApp({ event: 'saying', at: 5_000, text: 'All done.' });
    until(6_000);
    tap.fromApp({ event: 'voice', at: 6_000, ms: 1_000 });
    tap.fromApp({ event: 'words', at: 6_000, text: 'All done.' });
    tap.fromApp({ event: 'turnOver', at: 6_000 });
    until(7_000);
    expect(said()).toEqual([['All done.', 5_000]]);
  });

  it('keeps of a sentence that was cut off only what was heard of it', () => {
    const { tap, said, until } = appTap();
    tap.fromApp({ event: 'begins', at: 1_000, ms: 1_000 });
    tap.fromApp({ event: 'saying', at: 1_000, text: 'One two three four.' });
    until(1_550);
    tap.fromApp({ event: 'cut', at: 1_500 });
    until(5_000);
    expect(said()).toEqual([[expect.stringMatching(/^One two\s*…\[cut\]$/), 1_000]]);
  });

  it('follows the speed of the playback', () => {
    const { tap, said, until } = appTap();
    tap.fromApp({ event: 'begins', at: 1_000, ms: 1_000 });
    tap.fromApp({ event: 'saying', at: 1_000, text: 'One.' });
    tap.fromApp({ event: 'rate', at: 1_000, rate: 0.5 });
    until(3_000);
    tap.fromApp({ event: 'begins', at: 3_000, ms: 1_000 });
    tap.fromApp({ event: 'saying', at: 3_000, text: 'Two.' });
    until(5_000);
    tap.fromApp({ event: 'turnOver', at: 5_000 });
    until(6_000);
    expect(said()).toEqual([
      ['One.', 1_000],
      ['Two.', 3_000]
    ]);
  });

  it('reads the time of the player backwards', () => {
    const player = playerTime(0);
    player.speed(100, 0.5);
    player.speed(300, 2);
    expect([50, 200, 400].map(player.at)).toEqual([50, 150, 400]);
    expect([50, 150, 400].map(player.back)).toEqual([50, 200, 400]);
  });

  it('logs a hand-off that the app made itself, but no tool call of the voice model', () => {
    const { tap, log } = appTap();
    tap.fromApp({ event: 'handedOver', at: 1_000, text: 'Hide the sidebar.' });
    expect(ofType(log.events, 'hand_off').map(e => e.data)).toEqual([{ agentRunId: 'hand-off-1', text: 'Hide the sidebar.' }]);
    expect(ofType(log.events, 'voice_tool')).toEqual([]);
  });
});

describe('a tool that the app does not have', () => {
  const answer = (status: string) => ({ toolResponse: { functionResponses: [{ id: 'c1', name: 'read_page', response: { status } }] } });

  it('has read no page', () => {
    const { tap, log } = appTap();
    tap.fromProduct(answer('unavailable'));
    expect(ofType(log.events, 'page_read')).toEqual([]);
    expect(ofType(log.events, 'voice_tool_result')[0]?.data.failed).toBe(true);
  });

  it('changes nothing about a call that worked', () => {
    expect(withFailures(answer('done'))).toEqual(answer('done'));
  });
});

describe('the hand-off behind a request', () => {
  const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });
  const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] };
  const agent = { role: 'assistant', content: 'on it' };

  it('is the newest one, though the conversation goes on', () => {
    const log = createEventLog('run', () => 0);
    const runOf = matchNewestRequest(log);
    log.emit('hand_off', { agentRunId: 'hand-off-1', text: 'a' });
    expect(runOf({ messages: [user('a')] })).toBe('hand-off-1');
    log.emit('hand_off', { agentRunId: 'hand-off-2', text: 'b' });
    expect(runOf({ messages: [user('a'), agent, result] })).toBe('hand-off-1');
    expect(runOf({ messages: [user('a'), agent, result, user('a')] })).toBe('hand-off-2');
  });

  it('is the newest one, though it comes in the message with the result of the step it broke off', () => {
    const log = createEventLog('run', () => 0);
    const runOf = matchNewestRequest(log);
    log.emit('hand_off', { agentRunId: 'hand-off-1', text: 'a' });
    expect(runOf({ messages: [user('a')] })).toBe('hand-off-1');
    log.emit('hand_off', { agentRunId: 'hand-off-2', text: 'b' });
    const both = { role: 'user', content: [...result.content, ...user('b').content] };
    expect(runOf({ messages: [user('a'), agent, both] })).toBe('hand-off-2');
    const note = { role: 'user', content: [...result.content, ...user('a note of the app').content] };
    expect(runOf({ messages: [user('a'), agent, both, agent, note] })).toBe('hand-off-2');
  });
});

describe('the stand-in for the backend model', () => {
  it('streams its reply only to a client that asks for a stream, as the real API does', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wk-relay-'));
    const relay = await startRelayServer(dir, 0, { next: async () => ({ tool_calls: [{ name: 'click', arguments: { ref: 3 } }] }) });
    try {
      const ask = (body: object): Promise<Response> =>
        fetch(`${relay.origin}/v1/messages`, { method: 'POST', body: JSON.stringify({ model: 'toy', messages: [], ...body }) });
      expect((await ask({ stream: true })).headers.get('content-type')).toContain('text/event-stream');
      expect(await (await ask({})).json()).toMatchObject({
        content: [{ type: 'tool_use', name: 'click', input: { ref: 3 } }],
        stop_reason: 'tool_use'
      });
    } finally {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the line to the app', () => {
  let link: AppLink | undefined;
  afterEach(async () => {
    await link?.close();
    link = undefined;
  });

  it('carries commands, answers and events', async () => {
    const events: AppEvent[] = [];
    link = await startAppLink(event => events.push(event));
    const app = new WebSocket(link.address);
    app.addEventListener('open', () => app.send(JSON.stringify({ event: 'hello', at: 1 })));
    app.addEventListener('message', ({ data }) => {
      const { id, do: command } = JSON.parse(String(data)) as { id: number; do: string };
      app.send(JSON.stringify({ event: 'sound', at: 2, playing: true }));
      app.send(
        JSON.stringify(command === 'dance' ? { id, ok: false, error: 'unknown command dance' } : { id, ok: true, value: { path: '/' } })
      );
    });
    await link.connected(5_000);
    expect(await link.ask('readPage', { expression: '1' })).toEqual({ path: '/' });
    await expect(link.ask('dance')).rejects.toThrow('unknown command dance');
    expect(events).toEqual([
      { event: 'sound', at: 2, playing: true },
      { event: 'sound', at: 2, playing: true }
    ]);
    app.close();
    await expect.poll(() => link?.gone()).toMatch(/the app has gone/);
    await expect(link.ask('stop')).rejects.toThrow('the app has gone');
  });
});

describe('the numbers of a run', () => {
  const run = (write: (log: ReturnType<typeof createEventLog>) => void): readonly BenchEvent[] => {
    const log = createEventLog('run', () => 0);
    write(log);
    return log.events;
  };

  it('count from the last word of the user', () => {
    const events = run(log => {
      log.emit('page_state', { state: { on: false } }, { at: 0 });
      log.emit('speech_start', { clipId: 'ask' }, { at: 100 });
      log.emit('speech_end', { clipId: 'ask' }, { at: 1_000 });
      log.emit('sound', { channel: 'voice', playing: true }, { at: 1_200 });
      log.emit('sound', { channel: 'voice', playing: true, measured: true }, { at: 1_400 });
      log.emit('voice_tool', { name: 'hand_off_to_agent', callId: 'c1' }, { at: 1_500 });
      log.emit('action', { phase: 'start', callId: 'a1', tool: 'click', changesPage: true }, { at: 1_900 });
      log.emit('page_state', { state: { on: true } }, { at: 2_100 });
      log.emit('page_state', { state: { on: true } }, { at: 9_000 });
    });
    expect(measure({ rules: [] }, events).clips).toEqual([
      { clip: 'ask', firstSoundMs: 400, firstCallMs: 500, firstActionMs: 900, doneMs: 1_100 }
    ]);
  });

  it('tell the voice, the reading and the work apart when the user says stop', () => {
    const events = run(log => {
      log.emit('hand_off', { agentRunId: 'hand-off-1', text: 'read it' }, { at: 10 });
      log.emit('action', { phase: 'start', callId: 'a1', tool: 'click', changesPage: true, agentRunId: 'hand-off-1' }, { at: 20 });
      log.emit('sound', { channel: 'voice', playing: true, measured: true }, { at: 30 });
      log.emit('sound', { channel: 'player', playing: true, measured: true }, { at: 40 });
      log.emit('speech_start', { clipId: 'stop' }, { at: 1_000 });
      log.emit('sound', { channel: 'voice', playing: false, measured: true }, { at: 1_250 });
      log.emit('speech_end', { clipId: 'stop' }, { at: 1_600 });
      log.emit('action', { phase: 'start', callId: 'a2', tool: 'click', changesPage: true, agentRunId: 'hand-off-1' }, { at: 1_900 });
      log.emit('hand_off', { agentRunId: 'hand-off-2', text: 'undo it' }, { at: 2_000 });
      log.emit('action', { phase: 'start', callId: 'a3', tool: 'click', changesPage: true, agentRunId: 'hand-off-2' }, { at: 2_500 });
    });
    const rules = [{ kind: 'stopsTalking', clipId: 'stop' }] as const;
    expect(measure({ rules }, events).stops).toEqual([
      { clip: 'stop', voice: { fromStartMs: 250, fromEndMs: -350 }, readAloud: 'still talking', wasWorking: true, lastStepMs: 300 }
    ]);
  });

  it('give the median and the range', () => {
    expect(spread([300, undefined, 100, 200])).toEqual({ runs: 3, median: 200, min: 100, max: 300 });
    expect(spread([100, 200])).toMatchObject({ median: 150 });
    expect(spread([undefined])).toBeUndefined();
  });
});

describe('the summary', () => {
  const base: IosRun = {
    task: 't',
    variant: 'v',
    number: 1,
    script: 'reference',
    run: 1,
    outcome: 'pass',
    reasons: [],
    noSuchTool: [],
    remarks: [],
    seconds: 1
  };

  it('never counts a run as passed whose tool the app does not have', () => {
    expect(summarize([{ ...base, noSuchTool: ['read_page'] }])[0]?.verdict).toBe('no counterpart');
  });

  it('gives no verdict on a run that only measures', () => {
    expect(summarize([{ ...base, probe: true }])[0]?.verdict).toBe('only measured');
  });

  it('keeps the times of each clip apart', () => {
    const run = (done: number): IosRun => ({
      ...base,
      measures: {
        clips: [
          { clip: 'ask', firstSoundMs: 300 },
          { clip: 'pick', doneMs: done }
        ],
        stops: []
      }
    });
    const [ask, pick] = summarize([run(900), run(1_100)])[0]?.latency ?? [];
    expect(ask).toMatchObject({ clip: 'ask', firstSoundMs: { median: 300 }, doneMs: undefined });
    expect(pick).toMatchObject({ clip: 'pick', firstSoundMs: undefined, doneMs: { median: 1_000, min: 900, max: 1_100 } });
  });

  it('says which variants differ between runs', () => {
    const verdicts = summarize([base, { ...base, run: 2, outcome: 'fail' }, { ...base, variant: 'w' }]).map(each => [
      each.variant,
      each.verdict
    ]);
    expect(verdicts).toEqual([
      ['v', 'differs'],
      ['w', 'pass']
    ]);
  });
});

describe('drafts from misses', () => {
  const example = readFileSync(resolve(import.meta.dirname, '../bench/voice/misses/example.json'), 'utf8');

  it('have the words and the page, and leave open what should have happened', () => {
    const { drafts, unmarked, problems } = readMisses(example);
    expect(problems).toEqual([]);
    expect(unmarked).toEqual(['00000000-0000-4000-8000-000000000003']);
    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toMatchObject({
      status: 'draft',
      cause: 'misheard',
      says: 'add one oat latte with less ice',
      misheardAs: 'add one oat latte with last ice',
      page: { url: 'https://tea.example/menu?store=1', title: 'Invented Tea House' },
      audio: '00000000-0000-4000-8000-000000000001.wav',
      expected: null
    });
    expect(drafts[1]).toMatchObject({ cause: 'did_not_stop', says: 'stop reading' });
    expect(drafts.map(openIn)).toEqual([
      ['expected', 'unchanged', 'mustSay'],
      ['expected', 'unchanged', 'mustSay']
    ]);
  });

  it('are no tasks: the bench plays only the ones that a person wrote', () => {
    expect(TASKS.flatMap(task => task.variants)).toHaveLength(35);
    const [draft] = readMisses(example).drafts;
    expect(draft).not.toHaveProperty('reference');
    expect(draft).not.toHaveProperty('rules');
  });

  it('refuses another file, and a recording outside its folder', () => {
    expect(() => readMisses('{"version":2,"turns":[]}')).toThrow('not a miss file of version 1');
    expect(() => readMisses('no')).toThrow('not a JSON file');
    const { drafts } = readMisses(
      JSON.stringify({ version: 1, turns: [{ id: 'a', heard: 'x', cause: 'slow', audio: '../../secret.wav' }] })
    );
    expect(drafts[0]).not.toHaveProperty('audio');
  });
});

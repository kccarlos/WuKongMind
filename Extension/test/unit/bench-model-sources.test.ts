import { describe, expect, it } from 'vitest';
import { BenchSource, assertAllowedLiveModel, liveApiKey, replaySource, replyFromMessage } from '../bench/model-sources.ts';
import type { Recording } from '../bench/recording.ts';
import type { BenchTask } from '../bench/types.ts';

const ORIGINS = { pages: 'http://127.0.0.1:7000', collector: 'http://localhost:7001' };
const TASK: BenchTask = { id: 'T99', title: 't', page: '/', settings: { mode: 'auto' }, turns: [{ prompt: 'x' }], checks: [] };

const recording: Recording = {
  schema: 'wukongmind-bench-recording/1',
  taskId: 'T99',
  recordedAt: '2026-12-04',
  source: 'agent',
  model: 'agent',
  extensionCommit: 'abc',
  turns: [{ reply: { tool_calls: [{ name: 'navigate', arguments: { url: '{{pages}}/shop' } }] }, request: { messages: 1, lastText: 'x' } }]
};

describe('live settings', () => {
  it('reads either key variable and refuses Fable-class models', () => {
    expect(liveApiKey({ TEST_RUNNER_ANTHROPIC_API_KEY: 'k2' })).toBe('k2');
    expect(liveApiKey({ ANTHROPIC_API_KEY: 'k1', TEST_RUNNER_ANTHROPIC_API_KEY: 'k2' })).toBe('k1');
    expect(liveApiKey({})).toBeUndefined();
    expect(() => assertAllowedLiveModel('claude-fable-5-2')).toThrow(/Sonnet-class/);
    expect(() => assertAllowedLiveModel('claude-sonnet-5-5')).not.toThrow();
  });
});

describe('replyFromMessage', () => {
  it('keeps text, tool calls and usage, and drops thinking', () => {
    const reply = replyFromMessage({
      content: [
        { type: 'thinking', thinking: '' },
        { type: 'text', text: 'Reading.' },
        { type: 'tool_use', id: 'toolu_1', name: 'read_page', input: { mode: 'text' } }
      ],
      usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 7 }
    });
    expect(reply).toEqual({
      text: 'Reading.',
      tool_calls: [{ name: 'read_page', arguments: { mode: 'text' } }],
      usage: { input_tokens: 100, output_tokens: 7, cache_read_input_tokens: 90 }
    });
  });
});

describe('replaySource', () => {
  it('serves recorded replies with this run’s origins, then an error once it runs out', async () => {
    const source = replaySource(recording, ORIGINS);
    expect(await source.next(1, {}, '')).toEqual({ tool_calls: [{ name: 'navigate', arguments: { url: 'http://127.0.0.1:7000/shop' } }] });
    const out = await source.next(2, { messages: [{ role: 'user', content: 'more' }] }, '');
    expect(out.error?.message).toContain('no recorded reply 2');
    expect(source.problems[0]).toContain('replay ran out');
  });

  it('says when there is no recording at all', async () => {
    const source = replaySource(undefined, ORIGINS);
    await source.next(1, {}, '');
    expect(source.problems[0]).toContain('no recording');
  });
});

describe('BenchSource', () => {
  const inner = { next: async () => ({ text: `see ${ORIGINS.pages}/x`, usage: { input_tokens: 5, output_tokens: 1 } }) };

  it('records templated replies and sums usage', async () => {
    const source = new BenchSource(inner, TASK, ORIGINS);
    await source.next(1, { messages: [] }, '');
    await source.next(2, { messages: [] }, '');
    expect(source.turns[0]?.reply.text).toBe('see {{pages}}/x');
    expect(source.tokenUsage).toEqual({ inputTokens: 10, outputTokens: 2 });
    const rec = source.recording({ recordedAt: 'now', source: 'live', model: 'm', extensionCommit: 'c' });
    expect(rec.taskId).toBe('T99');
    expect(rec.turns).toHaveLength(2);
  });

  it('repeats the scripted error on consecutive turns when times is set', async () => {
    const task: BenchTask = {
      ...TASK,
      injectError: { atTurn: 2, times: 2, status: 529, type: 'overloaded_error', message: 'Overloaded' }
    };
    const source = new BenchSource(inner, task, ORIGINS);
    expect((await source.next(1, {}, '')).error).toBeUndefined();
    expect((await source.next(2, {}, '')).error?.status).toBe(529);
    expect((await source.next(3, {}, '')).error?.status).toBe(529);
    expect((await source.next(4, {}, '')).error).toBeUndefined();
  });

  it('injects the scripted error and stops at the turn limit', async () => {
    const task: BenchTask = {
      ...TASK,
      maxModelTurns: 2,
      injectError: { atTurn: 2, status: 529, type: 'overloaded_error', message: 'Overloaded' }
    };
    const source = new BenchSource(inner, task, ORIGINS);
    expect((await source.next(1, {}, '')).text).toBeDefined();
    expect((await source.next(2, {}, '')).error?.status).toBe(529);
    expect((await source.next(3, {}, '')).error?.message).toContain('model-turn limit');
    expect(source.problems).toEqual(['stopped after 2 model turns']);
  });
});

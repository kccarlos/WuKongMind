// Agent bench model sources (test-only). All three feed the same relay, so the runner does not care who plays the model:
// - replay: recorded replies from test/bench/recordings/<task>.json, no network;
// - live: the request is forwarded to the Anthropic API with a key from the environment;
// - agent: the relay waits for reply-N.json, written by an evaluator agent (see README.md).
// Every source can be wrapped by a Recorder, which saves what it served as a recording for replay.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type RelayReply, type RelayToolCall, type ReplySource, fileReplySource } from './harness/relay-server.ts';
import { type RecordedTurn, type Recording, type RecordingOrigins, fillOrigins, requestShape, templateOrigins } from './recording.ts';
import type { BenchTask, TokenUsage } from './types.ts';

export const DEFAULT_LIVE_MODEL = 'claude-sonnet-5-5';

export function liveApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.ANTHROPIC_API_KEY || env.TEST_RUNNER_ANTHROPIC_API_KEY || undefined;
}

/** The owner never wants the bench to spend Fable- or Mythos-class tokens. */
export function assertAllowedLiveModel(model: string): void {
  if (/fable|mythos/i.test(model)) {
    throw new Error(`The bench does not run ${model}. Pick a Sonnet-class model (default ${DEFAULT_LIVE_MODEL}).`);
  }
}

export interface ReplaySource extends ReplySource {
  readonly problems: string[];
}

export function loadRecording(path: string): Recording | undefined {
  if (!existsSync(path)) {
    return undefined;
  }
  return JSON.parse(readFileSync(path, 'utf8')) as Recording;
}

export function replaySource(recording: Recording | undefined, origins: RecordingOrigins): ReplaySource {
  const problems: string[] = [];
  return {
    problems,
    async next(n, request) {
      const turn = recording?.turns[n - 1];
      if (!turn) {
        const shape = requestShape(request);
        problems.push(
          recording
            ? `replay ran out: request ${n} has no recorded reply (${shape.messages} messages, last: "${shape.lastText}")`
            : 'no recording for this task: record one with a live or agent run'
        );
        return { error: { status: 500, type: 'api_error', message: `bench replay: no recorded reply ${n}` } };
      }
      return fillOrigins(turn.reply, origins);
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Turns an Anthropic Messages response into a relay reply: text, tool calls and usage. Thinking blocks are dropped, as
 * the extension's own client drops them. */
export function replyFromMessage(message: unknown): RelayReply {
  const content = isRecord(message) && Array.isArray(message.content) ? message.content : [];
  const text = content
    .filter(isRecord)
    .filter(b => b.type === 'text' && typeof b.text === 'string')
    .map(b => String(b.text))
    .join('');
  const toolCalls: RelayToolCall[] = content
    .filter(isRecord)
    .filter(b => b.type === 'tool_use')
    .map(b => ({ name: String(b.name), arguments: isRecord(b.input) ? b.input : {} }));
  const usage = isRecord(message) && isRecord(message.usage) ? message.usage : {};
  const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
  return {
    ...(text ? { text } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    usage: {
      input_tokens: num(usage.input_tokens) + num(usage.cache_read_input_tokens) + num(usage.cache_creation_input_tokens),
      output_tokens: num(usage.output_tokens),
      // Parts of input_tokens above, for whoever has to price them.
      ...(num(usage.cache_read_input_tokens) > 0 ? { cache_read_input_tokens: num(usage.cache_read_input_tokens) } : {}),
      ...(num(usage.cache_creation_input_tokens) > 0 ? { cache_creation_input_tokens: num(usage.cache_creation_input_tokens) } : {})
    }
  };
}

export interface LiveOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly baseUrl?: string;
  /** Breaks off requests that are under way. */
  readonly signal?: AbortSignal;
}

/** Forwards each request to the Anthropic API (non-streaming) with the real key; the extension only ever sees the relay. */
export function liveSource(options: LiveOptions): ReplySource {
  assertAllowedLiveModel(options.model);
  const base = (options.baseUrl ?? 'https://api.anthropic.com').replace(/\/$/, '');
  return {
    async next(_n, request) {
      const body = isRecord(request) ? { ...request, model: options.model, stream: false } : request;
      const response = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': options.apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(body),
        ...(options.signal ? { signal: options.signal } : {})
      });
      const json: unknown = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = isRecord(json) && isRecord(json.error) ? json.error : {};
        return {
          error: {
            status: response.status,
            type: typeof error.type === 'string' ? error.type : 'api_error',
            message: typeof error.message === 'string' ? error.message : `HTTP ${response.status}`
          }
        };
      }
      return replyFromMessage(json);
    }
  };
}

export const agentSource: ReplySource = fileReplySource;

/** Wraps a source: injects the task's scripted error, caps model turns, and keeps what was served for a recording. */
export class BenchSource implements ReplySource {
  readonly turns: RecordedTurn[] = [];
  readonly problems: string[] = [];
  private usage: TokenUsage | undefined;

  constructor(
    private readonly inner: ReplySource,
    private readonly task: BenchTask,
    private readonly origins: RecordingOrigins
  ) {}

  async next(n: number, request: unknown, dir: string): Promise<RelayReply> {
    const max = this.task.maxModelTurns ?? 16;
    if (n > max) {
      this.problems.push(`stopped after ${max} model turns`);
      return this.served(dir, n, {
        error: { status: 400, type: 'invalid_request_error', message: `bench: model-turn limit (${max}) reached` }
      });
    }
    const inject = this.task.injectError;
    const scripted = inject && n >= inject.atTurn && n < inject.atTurn + (inject.times ?? 1) ? inject : undefined;
    const reply: RelayReply = scripted
      ? this.served(dir, n, { error: { status: scripted.status, type: scripted.type, message: scripted.message } })
      : await this.inner.next(n, request, dir);
    if (reply.usage) {
      this.usage = {
        inputTokens: (this.usage?.inputTokens ?? 0) + reply.usage.input_tokens,
        outputTokens: (this.usage?.outputTokens ?? 0) + reply.usage.output_tokens
      };
    }
    this.turns.push({ reply: templateOrigins(reply, this.origins), request: templateOrigins(requestShape(request), this.origins) });
    return reply;
  }

  /** A reply the bench gives itself: written as reply-N.json too, so agent.sh does not offer it to the evaluator. */
  private served(dir: string, n: number, reply: RelayReply): RelayReply {
    if (dir) {
      writeFileSync(join(dir, `reply-${n}.json`), `${JSON.stringify(reply)}\n`);
    }
    return reply;
  }

  get tokenUsage(): TokenUsage | undefined {
    return this.usage;
  }

  recording(meta: Omit<Recording, 'schema' | 'taskId' | 'turns'>): Recording {
    return { schema: 'wukongmind-bench-recording/1', taskId: this.task.id, ...meta, turns: this.turns };
  }
}

import { createHash } from 'node:crypto';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  type RecordedRequest,
  closeHttpServerCleanly,
  extractQueryMap,
  normalizeHeaders,
  parseJsonSafe,
  readRequestBody
} from './mock-web-server';

export interface ScriptedToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly thoughtSignature?: string;
}

export interface ScriptedTurn {
  readonly textChunks?: readonly string[];
  readonly toolCalls?: readonly ScriptedToolCall[];
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
  };
  readonly stopReason?: string;
  readonly chunkDelayMs?: number;
  readonly status?: number;
  readonly errorBody?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export type AIProviderHint = 'openai' | 'anthropic' | 'gemini' | 'gemini-tts' | 'ollama' | 'unknown';

export interface RecordedAIRequest extends RecordedRequest {
  readonly providerHint: AIProviderHint;
  readonly authHeader?: string;
  readonly apiKeyQuery?: string;
  readonly originHeader?: string;
  readonly anthropicBrowserAccess?: string;
  readonly anthropicCacheControl?: {
    readonly systemBreakpoint: boolean;
    readonly lastMessageBreakpoint: boolean;
  };
}

export interface RecordedWsFrame {
  readonly connectionId: number;
  readonly direction: 'in' | 'out';
  readonly timestamp: number;
  readonly raw: string;
  readonly parsed?: unknown;
}

export interface RecordedWsConnection {
  readonly id: number;
  readonly path: string;
  readonly queryKey?: string;
  readonly headerKey?: string;
  setupMessage?: unknown;
  closeCode?: number;
  closeReason?: string;
}

export interface ScriptedVoiceToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface ScriptedVoiceResponse {
  readonly inputTranscription?: string;
  readonly outputTranscription?: string;
  readonly audioPcm24kBase64?: string;
  readonly toolCalls?: readonly ScriptedVoiceToolCall[];
  readonly interrupted?: boolean;
  readonly goAwaySeconds?: number;
  readonly resumptionHandle?: string;
  readonly usage?: {
    readonly promptTokens: number;
    readonly responseTokens: number;
    readonly totalTokens: number;
  };
}

export interface TtsFaultConfig {
  readonly status: number;
  readonly retryAfterSeconds?: number;
  remaining?: number;
}

export interface MockAIServer {
  readonly port: number;
  readonly origin: string;
  readonly wsOrigin: string;
  readonly requests: readonly RecordedAIRequest[];
  readonly wsConnections: readonly RecordedWsConnection[];
  readonly wsFrames: readonly RecordedWsFrame[];
  enqueueTurn(turn: ScriptedTurn): void;
  setDefaultTurn(turn: ScriptedTurn): void;
  setRejectChromeExtensionOrigin(reject: boolean): void;
  setRequiredApiKey(key: string | null, modelsPublic?: boolean): void;
  /** OpenAI-compatible /v1/models answers with these ids when the request carries `Bearer <apiKey>`; null clears. */
  setModelsForKey(apiKey: string, modelIds: readonly string[] | null): void;
  enqueueVoiceResponse(response: ScriptedVoiceResponse): void;
  setDefaultVoiceResponse(response: ScriptedVoiceResponse): void;
  /** Manual voice (off by default, off again after reset): the Live socket answers only the setup; the caller sends the rest. */
  setVoiceManual(manual: boolean): void;
  /** Sends one Live server message on the newest open voice connection; false when there is none. */
  sendVoiceFrame(payload: unknown): boolean;
  setTtsFault(fault: TtsFaultConfig | null): void;
  reset(): void;
  close(): Promise<void>;
}

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const GEMINI_LIVE_TOOL_RESPONSE_LIMIT_BYTES = 80_000;

const DEFAULT_TURN: ScriptedTurn = {
  textChunks: ['Mock ', 'AI response.'],
  usage: {
    inputTokens: 120,
    outputTokens: 24,
    cacheReadTokens: 64,
    cacheWriteTokens: 32
  }
};

function generateDeterministicPcm24kBase64(durationMs = 240): string {
  const sampleRate = 24_000;
  const sampleCount = Math.floor((sampleRate * durationMs) / 1000);
  const buffer = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 4000);
    buffer.writeInt16LE(sample, i * 2);
  }
  return buffer.toString('base64');
}

const DEFAULT_PCM_24K_BASE64 = generateDeterministicPcm24kBase64(240);

const DEFAULT_VOICE_RESPONSE: ScriptedVoiceResponse = {
  inputTranscription: 'Hello WukongMind',
  outputTranscription: 'Hello, I am ready to help with this page.',
  audioPcm24kBase64: DEFAULT_PCM_24K_BASE64,
  usage: {
    promptTokens: 120,
    responseTokens: 45,
    totalTokens: 165
  }
};

function delay(ms: number): Promise<void> {
  return new Promise(resolveDelay => {
    setTimeout(resolveDelay, ms);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inspectAnthropicCacheControl(json: unknown): { systemBreakpoint: boolean; lastMessageBreakpoint: boolean } | undefined {
  if (!isRecord(json)) {
    return undefined;
  }
  const systemBlocks = Array.isArray(json.system) ? json.system : [];
  const systemBreakpoint = systemBlocks.some(block => isRecord(block) && isRecord(block.cache_control));

  let lastMessageBreakpoint = false;
  if (Array.isArray(json.messages) && json.messages.length > 0) {
    const lastMessage = json.messages[json.messages.length - 1];
    if (isRecord(lastMessage) && Array.isArray(lastMessage.content) && lastMessage.content.length > 0) {
      const lastPart = lastMessage.content[lastMessage.content.length - 1];
      if (isRecord(lastPart) && isRecord(lastPart.cache_control)) {
        lastMessageBreakpoint = true;
      }
    }
  }

  return { systemBreakpoint, lastMessageBreakpoint };
}

function detectProviderHint(pathname: string, headers: Record<string, string | undefined>, json: unknown): AIProviderHint {
  if (pathname.startsWith('/api/')) {
    return 'ollama';
  }
  if (pathname.includes('/messages') || headers['anthropic-version'] || headers['anthropic-dangerous-direct-browser-access']) {
    return 'anthropic';
  }
  if (pathname.includes('/v1beta/models') || pathname.includes('/publishers/google/models')) {
    const genConfig = isRecord(json) && isRecord(json.generationConfig) ? json.generationConfig : null;
    const modalities = genConfig && Array.isArray(genConfig.responseModalities) ? genConfig.responseModalities : [];
    if (pathname.includes('gemini-3.8-flash-tts') || modalities.includes('AUDIO')) {
      return 'gemini-tts';
    }
    return 'gemini';
  }
  if (pathname.startsWith('/v1/')) {
    return 'openai';
  }
  return 'unknown';
}

function corsHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Private-Network': 'true',
    'Cache-Control': 'no-store',
    ...extra
  };
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const firstByte = 0x80 | (opcode & 0x0f);
  const len = payload.length;
  if (len < 126) {
    return Buffer.concat([Buffer.from([firstByte, len]), payload]);
  }
  if (len < 65_536) {
    const header = Buffer.alloc(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = firstByte;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

function sendWsClose(socket: Duplex, code: number, reason = ''): void {
  if (socket.destroyed || socket.writableEnded) {
    return;
  }
  const reasonBytes = Buffer.from(reason, 'utf8');
  const payload = Buffer.alloc(2 + reasonBytes.length);
  payload.writeUInt16BE(code, 0);
  reasonBytes.copy(payload, 2);
  socket.write(encodeWsFrame(0x8, payload));
  socket.end();
}

function containsForbiddenSchemaKey(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = containsForbiddenSchemaKey(item);
      if (found) {
        return found;
      }
    }
    return null;
  }
  if (!isRecord(value)) {
    return null;
  }
  if (Object.hasOwn(value, 'additionalProperties')) {
    return 'additionalProperties is not allowed in Gemini Live tool schemas';
  }
  if (Object.hasOwn(value, 'parameters') && isRecord(value.parameters) && Object.keys(value.parameters).length === 0) {
    return 'empty parameters object is not allowed in Gemini Live tool declarations';
  }
  for (const child of Object.values(value)) {
    const found = containsForbiddenSchemaKey(child);
    if (found) {
      return found;
    }
  }
  return null;
}

function writeJsonResponse(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, corsHeaders({ 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders }));
  res.end(JSON.stringify(body));
}

export async function startMockAIServer(): Promise<MockAIServer> {
  const requests: RecordedAIRequest[] = [];
  const wsConnections: RecordedWsConnection[] = [];
  const wsFrames: RecordedWsFrame[] = [];
  const turnQueue: ScriptedTurn[] = [];
  const voiceQueue: ScriptedVoiceResponse[] = [];
  const activeSockets = new Set<Duplex>();

  let nextRequestId = 1;
  let nextWsConnectionId = 1;
  let defaultTurn: ScriptedTurn = DEFAULT_TURN;
  let defaultVoiceResponse: ScriptedVoiceResponse = DEFAULT_VOICE_RESPONSE;
  let rejectChromeExtensionOrigin = true;
  let requiredApiKey: string | null = null;
  let modelsPublic = false;
  const modelsByKey = new Map<string, readonly string[]>();
  let ttsFault: TtsFaultConfig | null = null;
  let voiceManual = false;
  let sendOnNewestVoice: ((payload: unknown) => boolean) | null = null;
  let origin = '';

  const dequeueTurn = (): ScriptedTurn => turnQueue.shift() ?? defaultTurn;
  const dequeueVoiceResponse = (): ScriptedVoiceResponse => voiceQueue.shift() ?? defaultVoiceResponse;

  const handleOpenAiChat = async (res: ServerResponse, parsedBody: unknown): Promise<void> => {
    const turn = dequeueTurn();
    if (turn.status && turn.status >= 400) {
      writeJsonResponse(
        res,
        turn.status,
        turn.errorBody ?? { error: { message: 'Mock OpenAI error', type: 'mock_error' } },
        turn.headers ? { ...turn.headers } : undefined
      );
      return;
    }

    const reqObj = isRecord(parsedBody) ? parsedBody : {};
    const model = typeof reqObj.model === 'string' ? reqObj.model : 'gpt-4o-mini';
    const isStreaming = reqObj.stream !== false;
    const textChunks = turn.textChunks ?? [];
    const toolCalls = turn.toolCalls ?? [];
    const inputTokens = turn.usage?.inputTokens ?? 100;
    const outputTokens = turn.usage?.outputTokens ?? 20;
    const finishReason = turn.stopReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop');

    if (!isStreaming) {
      writeJsonResponse(res, 200, {
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        created: 1750000000,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: textChunks.join('') || null,
              ...(toolCalls.length > 0
                ? {
                    tool_calls: toolCalls.map(tc => ({
                      id: tc.id,
                      type: 'function',
                      function: {
                        name: tc.name,
                        arguments: JSON.stringify(tc.arguments)
                      }
                    }))
                  }
                : {})
            },
            finish_reason: finishReason
          }
        ],
        usage: {
          prompt_tokens: inputTokens,
          completion_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens
        }
      });
      return;
    }

    res.writeHead(200, corsHeaders({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' }));

    for (const chunk of textChunks) {
      if (turn.chunkDelayMs) {
        await delay(turn.chunkDelayMs);
      }
      const event = {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        created: 1750000000,
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content: chunk }, finish_reason: null }]
      };
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }

    for (let idx = 0; idx < toolCalls.length; idx += 1) {
      const tc = toolCalls[idx];
      if (!tc) {
        continue;
      }
      if (turn.chunkDelayMs) {
        await delay(turn.chunkDelayMs);
      }
      const event = {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        created: 1750000000,
        model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: idx,
                  id: tc.id,
                  type: 'function',
                  function: {
                    name: tc.name,
                    arguments: JSON.stringify(tc.arguments)
                  }
                }
              ]
            },
            finish_reason: null
          }
        ]
      };
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }

    const finalEvent = {
      id: 'chatcmpl-mock',
      object: 'chat.completion.chunk',
      created: 1750000000,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens
      }
    };
    res.write(`data: ${JSON.stringify(finalEvent)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  };

  const handleAnthropicMessages = async (res: ServerResponse, parsedBody: unknown): Promise<void> => {
    const turn = dequeueTurn();
    if (turn.status && turn.status >= 400) {
      writeJsonResponse(
        res,
        turn.status,
        turn.errorBody ?? { type: 'error', error: { type: 'rate_limit_error', message: 'Mock Anthropic error' } },
        turn.headers ? { ...turn.headers } : undefined
      );
      return;
    }

    const reqObj = isRecord(parsedBody) ? parsedBody : {};
    const model = typeof reqObj.model === 'string' ? reqObj.model : 'claude-3-haiku-20240307';
    const isStreaming = reqObj.stream === true;
    const textChunks = turn.textChunks ?? [];
    const toolCalls = turn.toolCalls ?? [];
    const inputTokens = turn.usage?.inputTokens ?? 110;
    const outputTokens = turn.usage?.outputTokens ?? 22;
    const cacheReadTokens = turn.usage?.cacheReadTokens ?? 48;
    const cacheWriteTokens = turn.usage?.cacheWriteTokens ?? 16;
    const stopReason = turn.stopReason ?? (toolCalls.length > 0 ? 'tool_use' : 'end_turn');

    if (!isStreaming) {
      const content: unknown[] = [];
      if (textChunks.length > 0) {
        content.push({ type: 'text', text: textChunks.join('') });
      }
      for (const tc of toolCalls) {
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments });
      }
      writeJsonResponse(res, 200, {
        id: 'msg_mock',
        type: 'message',
        role: 'assistant',
        model,
        content,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: {
          input_tokens: inputTokens,
          cache_creation_input_tokens: cacheWriteTokens,
          cache_read_input_tokens: cacheReadTokens,
          output_tokens: outputTokens
        }
      });
      return;
    }

    res.writeHead(200, corsHeaders({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' }));

    const writeSse = (eventName: string, data: unknown): void => {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    writeSse('message_start', {
      type: 'message_start',
      message: {
        id: 'msg_mock',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: inputTokens,
          cache_creation_input_tokens: cacheWriteTokens,
          cache_read_input_tokens: cacheReadTokens,
          output_tokens: 0
        }
      }
    });

    let blockIndex = 0;
    if (textChunks.length > 0) {
      writeSse('content_block_start', {
        type: 'content_block_start',
        index: blockIndex,
        content_block: { type: 'text', text: '' }
      });
      for (const chunk of textChunks) {
        if (turn.chunkDelayMs) {
          await delay(turn.chunkDelayMs);
        }
        writeSse('content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'text_delta', text: chunk }
        });
      }
      writeSse('content_block_stop', { type: 'content_block_stop', index: blockIndex });
      blockIndex += 1;
    }

    for (const tc of toolCalls) {
      writeSse('content_block_start', {
        type: 'content_block_start',
        index: blockIndex,
        content_block: { type: 'tool_use', id: tc.id, name: tc.name, input: {} }
      });
      if (turn.chunkDelayMs) {
        await delay(turn.chunkDelayMs);
      }
      writeSse('content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(tc.arguments) }
      });
      writeSse('content_block_stop', { type: 'content_block_stop', index: blockIndex });
      blockIndex += 1;
    }

    writeSse('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: outputTokens }
    });
    writeSse('message_stop', { type: 'message_stop' });
    res.end();
  };

  const handleGeminiRequest = async (res: ServerResponse, pathname: string, parsedBody: unknown): Promise<void> => {
    if (pathname.endsWith(':countTokens')) {
      writeJsonResponse(res, 200, { totalTokens: 42 });
      return;
    }

    const genConfig = isRecord(parsedBody) && isRecord(parsedBody.generationConfig) ? parsedBody.generationConfig : null;
    const modalities = genConfig && Array.isArray(genConfig.responseModalities) ? genConfig.responseModalities : [];
    const isTts = pathname.includes('gemini-3.8-flash-tts') || modalities.includes('AUDIO');

    if (isTts) {
      if (ttsFault && (ttsFault.remaining === undefined || ttsFault.remaining > 0)) {
        if (ttsFault.remaining !== undefined) {
          ttsFault.remaining -= 1;
        }
        const retrySec = ttsFault.retryAfterSeconds ?? 1;
        writeJsonResponse(
          res,
          ttsFault.status,
          {
            error: {
              code: ttsFault.status,
              message: 'Mock Gemini TTS fault',
              details: [{ retryDelay: `${retrySec}s` }]
            }
          },
          { 'Retry-After': String(retrySec) }
        );
        return;
      }

      writeJsonResponse(res, 200, {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  inlineData: {
                    mimeType: 'audio/L16;codec=pcm;rate=24000',
                    data: DEFAULT_PCM_24K_BASE64
                  }
                }
              ]
            },
            finishReason: 'STOP'
          }
        ]
      });
      return;
    }

    const turn = dequeueTurn();
    if (turn.status && turn.status >= 400) {
      writeJsonResponse(
        res,
        turn.status,
        turn.errorBody ?? { error: { code: turn.status, message: 'Mock Gemini error' } },
        turn.headers ? { ...turn.headers } : undefined
      );
      return;
    }

    const textChunks = turn.textChunks ?? [];
    const toolCalls = turn.toolCalls ?? [];
    const inputTokens = turn.usage?.inputTokens ?? 90;
    const outputTokens = turn.usage?.outputTokens ?? 18;
    const cacheReadTokens = turn.usage?.cacheReadTokens ?? 30;
    const isStream = pathname.endsWith(':streamGenerateContent');

    if (!isStream) {
      const parts: unknown[] = [];
      if (textChunks.length > 0) {
        parts.push({ text: textChunks.join('') });
      }
      for (const tc of toolCalls) {
        parts.push({
          functionCall: { id: tc.id, name: tc.name, args: tc.arguments },
          ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {})
        });
      }
      writeJsonResponse(res, 200, {
        candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: inputTokens,
          candidatesTokenCount: outputTokens,
          cachedContentTokenCount: cacheReadTokens,
          totalTokenCount: inputTokens + outputTokens
        }
      });
      return;
    }

    res.writeHead(200, corsHeaders({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' }));

    for (const chunk of textChunks) {
      if (turn.chunkDelayMs) {
        await delay(turn.chunkDelayMs);
      }
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: chunk }] } }] })}\n\n`);
    }

    for (const tc of toolCalls) {
      if (turn.chunkDelayMs) {
        await delay(turn.chunkDelayMs);
      }
      const part: Record<string, unknown> = {
        functionCall: { id: tc.id, name: tc.name, args: tc.arguments }
      };
      if (tc.thoughtSignature) {
        part.thoughtSignature = tc.thoughtSignature;
      }
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [part] } }] })}\n\n`);
    }

    res.write(
      `data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: inputTokens,
          candidatesTokenCount: outputTokens,
          cachedContentTokenCount: cacheReadTokens,
          totalTokenCount: inputTokens + outputTokens
        }
      })}\n\n`
    );
    res.end();
  };

  const handleOllamaRequest = async (req: IncomingMessage, res: ServerResponse, pathname: string, parsedBody: unknown): Promise<void> => {
    const reqOrigin = req.headers.origin;
    if (rejectChromeExtensionOrigin && typeof reqOrigin === 'string' && reqOrigin.startsWith('chrome-extension://')) {
      writeJsonResponse(res, 403, { error: 'chrome-extension origin rejected (DNR Origin strip missing)' });
      return;
    }

    if (pathname === '/api/tags') {
      writeJsonResponse(res, 200, {
        models: [
          {
            name: 'llama3.2:latest',
            model: 'llama3.2:latest',
            modified_at: '2026-05-01T00:00:00Z',
            size: 2019393189
          }
        ]
      });
      return;
    }

    if (pathname === '/api/chat') {
      const turn = dequeueTurn();
      if (turn.status && turn.status >= 400) {
        writeJsonResponse(
          res,
          turn.status,
          turn.errorBody ?? { error: 'Mock Ollama error' },
          turn.headers ? { ...turn.headers } : undefined
        );
        return;
      }

      const reqObj = isRecord(parsedBody) ? parsedBody : {};
      const model = typeof reqObj.model === 'string' ? reqObj.model : 'llama3.2:latest';
      const isStreaming = reqObj.stream !== false;
      const textChunks = turn.textChunks ?? [];
      const toolCalls = turn.toolCalls ?? [];
      const inputTokens = turn.usage?.inputTokens ?? 80;
      const outputTokens = turn.usage?.outputTokens ?? 16;

      const ollamaToolCalls = toolCalls.map(tc => ({
        function: {
          name: tc.name,
          arguments: tc.arguments
        }
      }));

      if (!isStreaming) {
        writeJsonResponse(res, 200, {
          model,
          created_at: '2026-05-15T00:00:00Z',
          message: {
            role: 'assistant',
            content: textChunks.join(''),
            ...(ollamaToolCalls.length > 0 ? { tool_calls: ollamaToolCalls } : {})
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: inputTokens,
          eval_count: outputTokens
        });
        return;
      }

      res.writeHead(200, corsHeaders({ 'Content-Type': 'application/x-ndjson; charset=utf-8' }));
      for (const chunk of textChunks) {
        if (turn.chunkDelayMs) {
          await delay(turn.chunkDelayMs);
        }
        res.write(
          `${JSON.stringify({
            model,
            created_at: '2026-05-15T00:00:00Z',
            message: { role: 'assistant', content: chunk },
            done: false
          })}\n`
        );
      }

      res.write(
        `${JSON.stringify({
          model,
          created_at: '2026-05-15T00:00:00Z',
          message: {
            role: 'assistant',
            content: '',
            ...(ollamaToolCalls.length > 0 ? { tool_calls: ollamaToolCalls } : {})
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: inputTokens,
          eval_count: outputTokens
        })}\n`
      );
      res.end();
      return;
    }

    writeJsonResponse(res, 404, { error: `Unknown Ollama endpoint: ${pathname}` });
  };

  const server = createServer(async (req, res) => {
    const rawUrl = req.url ?? '/';
    const parsedUrl = new URL(rawUrl, origin || 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const body = await readRequestBody(req);
    const json = parseJsonSafe(body);
    const headers = normalizeHeaders(req.headers);
    const providerHint = detectProviderHint(pathname, headers, json);

    const record: RecordedAIRequest = {
      id: nextRequestId++,
      timestamp: Date.now(),
      method: req.method ?? 'GET',
      url: rawUrl,
      pathname,
      query: extractQueryMap(parsedUrl.searchParams),
      headers,
      rawHeaders: [...req.rawHeaders],
      body,
      json,
      providerHint,
      authHeader: headers.authorization ?? headers['x-api-key'] ?? headers['x-goog-api-key'],
      apiKeyQuery: parsedUrl.searchParams.get('key') ?? undefined,
      originHeader: headers.origin,
      anthropicBrowserAccess: headers['anthropic-dangerous-direct-browser-access'],
      anthropicCacheControl: providerHint === 'anthropic' ? inspectAnthropicCacheControl(json) : undefined
    };
    requests.push(record);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }

    if (pathname === '/v1/key') {
      const ok = requiredApiKey === null || headers.authorization === `Bearer ${requiredApiKey}`;
      writeJsonResponse(res, ok ? 200 : 401, ok ? { data: { label: 'mock' } } : { error: { message: 'No auth credentials found' } });
      return;
    }

    if (pathname === '/v1/models') {
      if (requiredApiKey !== null && !modelsPublic && headers.authorization !== `Bearer ${requiredApiKey}`) {
        writeJsonResponse(res, 401, { error: { message: 'Incorrect API key provided' } });
        return;
      }
      if (headers['x-api-key'] || headers['anthropic-version']) {
        writeJsonResponse(res, 200, {
          data: [{ id: 'claude-3-haiku-20240307', display_name: 'Claude 3 Haiku (Mock)', created_at: '2026-01-01T00:00:00Z' }]
        });
        return;
      }
      const keyedModels = modelsByKey.get((headers.authorization ?? '').replace(/^Bearer /, ''));
      if (keyedModels) {
        writeJsonResponse(res, 200, {
          object: 'list',
          data: keyedModels.map((id, i) => ({ id, object: 'model', created: 1735689600 + i, owned_by: 'mock' }))
        });
        return;
      }
      writeJsonResponse(res, 200, {
        object: 'list',
        data: [
          { id: 'gpt-4o-mini', object: 'model', created: 1735689600, owned_by: 'mock' },
          { id: 'mock-vision-model', object: 'model', created: 1735689700, owned_by: 'mock' },
          { id: 'mock-text-only-model', object: 'model', created: 1735689500, owned_by: 'mock' }
        ]
      });
      return;
    }

    if (pathname === '/v1/chat/completions') {
      await handleOpenAiChat(res, json);
      return;
    }

    if (pathname === '/v1/messages' || pathname === '/anthropic/v1/messages') {
      await handleAnthropicMessages(res, json);
      return;
    }

    if (pathname === '/v1beta/models') {
      writeJsonResponse(res, 200, {
        models: [
          { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash (Mock)' },
          { name: 'models/gemini-3.8-flash-tts', displayName: 'Gemini 3.8 Flash TTS (Mock)' }
        ]
      });
      return;
    }

    if (pathname.startsWith('/v1beta/models/') || pathname.includes('/publishers/google/models/')) {
      await handleGeminiRequest(res, pathname, json);
      return;
    }

    if (pathname.startsWith('/api/')) {
      await handleOllamaRequest(req, res, pathname, json);
      return;
    }

    writeJsonResponse(res, 404, { error: `Mock AI route not found: ${pathname}` });
  });

  // Pure Node RFC 6455 WebSocket handler for Gemini Live (BidiGenerateContent)
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url ?? '/';
    const parsedUrl = new URL(rawUrl, origin || 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    if (!pathname.includes('BidiGenerateContent') && pathname !== '/ws/gemini-live') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const queryKey = parsedUrl.searchParams.get('key') ?? undefined;
    const headerKeyRaw = req.headers['x-goog-api-key'];
    const headerKey = Array.isArray(headerKeyRaw) ? headerKeyRaw[0] : headerKeyRaw;

    if (!queryKey && !headerKey) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nMissing API key');
      socket.destroy();
      return;
    }

    const wsKeyRaw = req.headers['sec-websocket-key'];
    const wsKey = Array.isArray(wsKeyRaw) ? wsKeyRaw[0] : wsKeyRaw;
    if (!wsKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nMissing Sec-WebSocket-Key');
      socket.destroy();
      return;
    }

    const acceptKey = createHash('sha1').update(`${wsKey}${WS_MAGIC_GUID}`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
    );

    activeSockets.add(socket);
    const connId = nextWsConnectionId++;
    const connRecord: RecordedWsConnection = {
      id: connId,
      path: pathname,
      queryKey,
      headerKey
    };
    wsConnections.push(connRecord);

    let wsClosed = false;

    const sendJsonFrame = (payload: unknown): boolean => {
      if (wsClosed || socket.destroyed || socket.writableEnded) {
        return false;
      }
      const raw = JSON.stringify(payload);
      wsFrames.push({
        connectionId: connId,
        direction: 'out',
        timestamp: Date.now(),
        raw,
        parsed: payload
      });
      socket.write(encodeWsFrame(0x1, Buffer.from(raw, 'utf8')));
      return true;
    };
    sendOnNewestVoice = sendJsonFrame;

    const closeWithCode = (code: number, reason: string): void => {
      if (wsClosed) {
        return;
      }
      wsClosed = true;
      connRecord.closeCode = code;
      connRecord.closeReason = reason;
      sendWsClose(socket, code, reason);
    };

    const emitScriptedVoiceTurn = (response: ScriptedVoiceResponse): void => {
      if (response.inputTranscription) {
        sendJsonFrame({
          serverContent: {
            inputTranscription: { text: response.inputTranscription, finished: true }
          }
        });
      }

      if (response.toolCalls && response.toolCalls.length > 0) {
        sendJsonFrame({
          toolCall: {
            functionCalls: response.toolCalls.map(tc => ({
              id: tc.id,
              name: tc.name,
              args: tc.args
            }))
          }
        });
      }

      if (response.interrupted) {
        sendJsonFrame({ serverContent: { interrupted: true } });
      }

      const audioBase64 = response.audioPcm24kBase64 ?? DEFAULT_PCM_24K_BASE64;
      sendJsonFrame({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: 'audio/pcm;rate=24000',
                  data: audioBase64
                }
              }
            ]
          },
          ...(response.outputTranscription ? { outputTranscription: { text: response.outputTranscription, finished: true } } : {})
        }
      });

      sendJsonFrame({
        serverContent: {
          generationComplete: true,
          turnComplete: true
        },
        usageMetadata: {
          promptTokenCount: response.usage?.promptTokens ?? 120,
          responseTokenCount: response.usage?.responseTokens ?? 45,
          totalTokenCount: response.usage?.totalTokens ?? 165
        }
      });

      if (response.goAwaySeconds !== undefined) {
        sendJsonFrame({ goAway: { timeLeft: `${response.goAwaySeconds}s` } });
      }
    };

    let audioChunkCount = 0;

    const handleClientText = (rawText: string): void => {
      const parsed = parseJsonSafe(rawText);
      wsFrames.push({
        connectionId: connId,
        direction: 'in',
        timestamp: Date.now(),
        raw: rawText,
        parsed
      });

      if (!isRecord(parsed)) {
        closeWithCode(1007, 'Expected JSON object frame');
        return;
      }

      if (isRecord(parsed.setup)) {
        connRecord.setupMessage = parsed.setup;
        const genConfig = isRecord(parsed.setup.generationConfig) ? parsed.setup.generationConfig : null;
        const modalities = genConfig && Array.isArray(genConfig.responseModalities) ? genConfig.responseModalities : null;

        if (modalities?.length !== 1 || modalities[0] !== 'AUDIO') {
          closeWithCode(1007, 'Invalid responseModalities: only ["AUDIO"] is allowed');
          return;
        }

        const forbiddenReason = containsForbiddenSchemaKey(parsed.setup.tools);
        if (forbiddenReason) {
          closeWithCode(1007, `Invalid tool declaration: ${forbiddenReason}`);
          return;
        }

        sendJsonFrame({ setupComplete: {} });
        const nextResp = voiceQueue[0] ?? defaultVoiceResponse;
        if (nextResp.resumptionHandle) {
          sendJsonFrame({
            sessionResumptionUpdate: {
              newHandle: nextResp.resumptionHandle,
              resumable: true
            }
          });
        }
        return;
      }

      if (isRecord(parsed.toolResponse)) {
        if (Buffer.byteLength(rawText, 'utf8') >= GEMINI_LIVE_TOOL_RESPONSE_LIMIT_BYTES) {
          closeWithCode(1007, 'Tool response exceeds 80k limit');
          return;
        }
        if (voiceManual) {
          return;
        }
        const responses = Array.isArray(parsed.toolResponse.functionResponses) ? parsed.toolResponse.functionResponses : [];
        const allSilent = responses.length > 0 && responses.every(r => isRecord(r) && r.scheduling === 'SILENT');
        if (!allSilent) {
          emitScriptedVoiceTurn({
            outputTranscription: 'Done.',
            audioPcm24kBase64: DEFAULT_PCM_24K_BASE64
          });
        }
        return;
      }

      if (voiceManual) {
        return;
      }

      if (isRecord(parsed.realtimeInput)) {
        if (parsed.realtimeInput.audio !== undefined) {
          audioChunkCount += 1;
        }
        const shouldReply =
          parsed.realtimeInput.audioStreamEnd === true || typeof parsed.realtimeInput.text === 'string' || audioChunkCount >= 5;

        if (shouldReply) {
          audioChunkCount = 0;
          emitScriptedVoiceTurn(dequeueVoiceResponse());
        }
        return;
      }

      if (isRecord(parsed.clientContent) && parsed.clientContent.turnComplete === true) {
        emitScriptedVoiceTurn(dequeueVoiceResponse());
      }
    };

    let recvBuffer: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragmentChunks: Buffer[] = [];
    let fragmentOpcode = 0;

    const drainFrames = (): void => {
      while (!wsClosed && !socket.destroyed && !socket.writableEnded && recvBuffer.length >= 2) {
        const b0 = recvBuffer[0] ?? 0;
        const b1 = recvBuffer[1] ?? 0;
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        const len7 = b1 & 0x7f;

        let offset = 2;
        let payloadLen = len7;

        if (len7 === 126) {
          if (recvBuffer.length < 4) {
            return;
          }
          payloadLen = recvBuffer.readUInt16BE(2);
          offset = 4;
        } else if (len7 === 127) {
          if (recvBuffer.length < 10) {
            return;
          }
          payloadLen = Number(recvBuffer.readBigUInt64BE(2));
          offset = 10;
        }

        const maskLen = masked ? 4 : 0;
        const totalFrameLen = offset + maskLen + payloadLen;
        if (recvBuffer.length < totalFrameLen) {
          return;
        }

        const payload = Buffer.alloc(payloadLen);
        if (masked) {
          const maskStart = offset;
          const dataStart = offset + 4;
          for (let i = 0; i < payloadLen; i += 1) {
            const rawByte = recvBuffer[dataStart + i] ?? 0;
            const maskByte = recvBuffer[maskStart + (i & 3)] ?? 0;
            payload[i] = rawByte ^ maskByte;
          }
        } else {
          recvBuffer.copy(payload, 0, offset, offset + payloadLen);
        }

        recvBuffer = recvBuffer.subarray(totalFrameLen);

        if (opcode === 0x8) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
          const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
          closeWithCode(code, reason);
          recvBuffer = Buffer.alloc(0);
          return;
        }

        if (opcode === 0x9) {
          if (!wsClosed && !socket.destroyed && !socket.writableEnded) {
            socket.write(encodeWsFrame(0x0a, payload));
          }
          continue;
        }

        if (opcode === 0x0a) {
          continue;
        }

        if (opcode === 0x1 || opcode === 0x2) {
          fragmentOpcode = opcode;
          fragmentChunks = [payload];
        } else if (opcode === 0x0) {
          fragmentChunks.push(payload);
        }

        if (fin && (fragmentOpcode === 0x1 || fragmentOpcode === 0x2)) {
          const fullPayload = Buffer.concat(fragmentChunks);
          fragmentChunks = [];
          fragmentOpcode = 0;
          handleClientText(fullPayload.toString('utf8'));
          if (wsClosed || socket.destroyed || socket.writableEnded) {
            recvBuffer = Buffer.alloc(0);
            return;
          }
        }
      }
    };

    socket.on('data', (chunk: Buffer) => {
      if (wsClosed || socket.destroyed || socket.writableEnded) {
        return;
      }
      recvBuffer = Buffer.concat([recvBuffer, chunk]);
      drainFrames();
    });

    socket.on('close', () => {
      wsClosed = true;
      activeSockets.delete(socket);
    });

    socket.on('error', () => {
      wsClosed = true;
      activeSockets.delete(socket);
    });

    if (recvBuffer.length > 0) {
      drainFrames();
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const address = server.address() as AddressInfo;
  const port = address.port;
  origin = `http://127.0.0.1:${port}`;
  const wsOrigin = `ws://127.0.0.1:${port}`;

  return {
    port,
    origin,
    wsOrigin,
    requests,
    wsConnections,
    wsFrames,
    enqueueTurn(turn: ScriptedTurn): void {
      turnQueue.push(turn);
    },
    setDefaultTurn(turn: ScriptedTurn): void {
      defaultTurn = turn;
    },
    setRejectChromeExtensionOrigin(reject: boolean): void {
      rejectChromeExtensionOrigin = reject;
    },
    setRequiredApiKey(key: string | null, isModelsPublic = false): void {
      requiredApiKey = key;
      modelsPublic = isModelsPublic;
    },
    setModelsForKey(apiKey: string, modelIds: readonly string[] | null): void {
      if (modelIds) {
        modelsByKey.set(apiKey, [...modelIds]);
      } else {
        modelsByKey.delete(apiKey);
      }
    },
    enqueueVoiceResponse(response: ScriptedVoiceResponse): void {
      voiceQueue.push(response);
    },
    setDefaultVoiceResponse(response: ScriptedVoiceResponse): void {
      defaultVoiceResponse = response;
    },
    setVoiceManual(manual: boolean): void {
      voiceManual = manual;
    },
    sendVoiceFrame(payload: unknown): boolean {
      return sendOnNewestVoice?.(payload) ?? false;
    },
    setTtsFault(fault: TtsFaultConfig | null): void {
      ttsFault = fault ? { ...fault } : null;
    },
    reset(): void {
      requests.length = 0;
      wsConnections.length = 0;
      wsFrames.length = 0;
      turnQueue.length = 0;
      voiceQueue.length = 0;
      nextRequestId = 1;
      nextWsConnectionId = 1;
      defaultTurn = DEFAULT_TURN;
      defaultVoiceResponse = DEFAULT_VOICE_RESPONSE;
      rejectChromeExtensionOrigin = true;
      requiredApiKey = null;
      modelsPublic = false;
      modelsByKey.clear();
      ttsFault = null;
      voiceManual = false;
      sendOnNewestVoice = null;
    },
    async close(): Promise<void> {
      for (const socket of activeSockets) {
        socket.destroy();
      }
      activeSockets.clear();
      await closeHttpServerCleanly(server);
    }
  };
}

import { describe, expect, it } from 'vitest';
import {
  buildCustomVocabulary,
  buildGeminiLiveModelName,
  buildGeminiLiveWebSocketUrl,
  buildVoiceSystemInstruction,
  capSpokenResult,
  clampVoiceIdleTimeout,
  clampVoiceLimitMinutes,
  classifyLiveClose,
  computeVoiceUsageSnapshot,
  DEFAULT_LIVE_VOICE,
  DEFAULT_TTS_VOICE,
  DEFAULT_VOICE_DAILY_LIMIT_MINUTES,
  DEFAULT_VOICE_IDLE_TIMEOUT_SECONDS,
  DEFAULT_VOICE_SESSION_LIMIT_MINUTES,
  decodeBase64Bytes,
  decodeLiveServerFrame,
  encodeBase64Bytes,
  encodeLiveAudioFrame,
  encodeLiveAudioStreamEndFrame,
  encodeLiveBriefingFrame,
  encodeLiveClientContentFrame,
  encodeLiveSetupFrame,
  encodeLiveToolResponseFrame,
  formatLocalDateKey,
  formatVoiceClock,
  formatVoiceLabel,
  formatVoiceTimeLine,
  GEMINI_LIVE_MAX_TOOL_RESPONSE_BYTES,
  isLiveServerMessageEmpty,
  isValidVoiceName,
  normalizeVoiceSettings,
  pruneVoiceUsage,
  recordVoiceUsageSeconds,
  resolveLiveVoiceName,
  resolveTtsEngineChoice,
  resolveTtsVoiceName,
  scrubVoiceSecrets,
  toolDefinitionToVoiceDeclaration,
  toVoiceSchema,
  VOICE_CATALOG,
  VOICE_SPOKEN_RESULT_LIMIT,
  validateVoiceDeclarations
} from '@/shared/voice';

describe('M5 Voice Catalog', () => {
  it('contains all 30 Gemini Live / TTS voices with defaults Sulafat and Kore', () => {
    expect(VOICE_CATALOG).toHaveLength(30);
    const names = new Set(VOICE_CATALOG.map(v => v.name));
    expect(names.size).toBe(30);
    expect(DEFAULT_LIVE_VOICE).toBe('Sulafat');
    expect(DEFAULT_TTS_VOICE).toBe('Kore');
    expect(isValidVoiceName('Sulafat')).toBe(true);
    expect(isValidVoiceName('kore')).toBe(true);
    expect(isValidVoiceName('UnknownVoice')).toBe(false);
    expect(resolveLiveVoiceName('')).toBe('Sulafat');
    expect(resolveLiveVoiceName('zephyr')).toBe('Zephyr');
    expect(resolveTtsVoiceName(undefined)).toBe('Kore');
    expect(resolveTtsVoiceName('puck')).toBe('Puck');
    const firstVoice = VOICE_CATALOG[0];
    expect(firstVoice).toBeDefined();
    if (firstVoice) {
      expect(formatVoiceLabel(firstVoice)).toBe('Achernar · Soft');
    }
  });
});

describe('M5 Voice Settings & Daily Usage Tracking', () => {
  it('enforces cost-guard defaults and bounds clamping (20s idle [15..600], 15m session, 30m daily)', () => {
    expect(DEFAULT_VOICE_IDLE_TIMEOUT_SECONDS).toBe(20);
    expect(DEFAULT_VOICE_SESSION_LIMIT_MINUTES).toBe(15);
    expect(DEFAULT_VOICE_DAILY_LIMIT_MINUTES).toBe(30);

    expect(clampVoiceIdleTimeout(5)).toBe(15);
    expect(clampVoiceIdleTimeout(9_999)).toBe(600);
    expect(clampVoiceIdleTimeout(Number.NaN)).toBe(20);
    expect(clampVoiceLimitMinutes(-5, 15)).toBe(0);
    expect(clampVoiceLimitMinutes(0, 30)).toBe(0);

    const normalized = normalizeVoiceSettings({
      voiceName: 'invalid',
      ttsVoice: 'unknown',
      idleTimeoutSeconds: 3,
      sessionLimitMinutes: -10,
      dailyLimitMinutes: 45
    });
    expect(normalized.voiceName).toBe('Sulafat');
    expect(normalized.ttsVoice).toBe('Kore');
    expect(normalized.idleTimeoutSeconds).toBe(15);
    expect(normalized.sessionLimitMinutes).toBe(0);
    expect(normalized.dailyLimitMinutes).toBe(45);
  });

  it('tracks daily usage by local YYYY-MM-DD key and prunes history beyond 60 days', () => {
    let usage = { secondsByDay: {} as Record<string, number>, lastSessionSeconds: 0 };
    for (let i = 0; i < 65; i += 1) {
      const date = new Date(2026, 0, 1 + i);
      usage = recordVoiceUsageSeconds(usage, 60, { date, sessionTotalSeconds: 60 });
    }
    const keys = Object.keys(usage.secondsByDay).sort();
    expect(keys).toHaveLength(60);
    expect(keys[0]).toBe(formatLocalDateKey(new Date(2026, 0, 6)));
    expect(keys[59]).toBe(formatLocalDateKey(new Date(2026, 0, 65)));

    const pruned = pruneVoiceUsage(usage, 10);
    expect(Object.keys(pruned.secondsByDay)).toHaveLength(10);

    const latestDate = new Date(2026, 0, 65);
    const snap = computeVoiceUsageSnapshot(usage, 1, latestDate);
    expect(snap.usedSeconds).toBe(60);
    expect(snap.dailyLimitSeconds).toBe(60);
    expect(snap.remainingSeconds).toBe(0);
    expect(snap.exceeded).toBe(true);
  });

  it('resolves TTS engine choice strictly (google -> needsKey without fallback) and formats time lines', () => {
    expect(resolveTtsEngineChoice('google', false)).toBe('needsKey');
    expect(resolveTtsEngineChoice('google', true)).toBe('google');
    expect(resolveTtsEngineChoice('automatic', false)).toBe('ondevice');
    expect(resolveTtsEngineChoice('automatic', true)).toBe('google');
    expect(resolveTtsEngineChoice('ondevice', true)).toBe('ondevice');

    expect(formatVoiceClock(125)).toBe('2:05');
    expect(formatVoiceTimeLine(125, 30, 600)).toBe('2:05 · 20 min left today');
    expect(formatVoiceTimeLine(125, 0, 600)).toBe('2:05');
  });
});

describe('M5 VoiceSchema & 1007 Violation Validator', () => {
  it('strips additionalProperties & unsupported keywords, uppercases types, and omits empty parameters', () => {
    const converted = toVoiceSchema({
      type: 'object',
      additionalProperties: false,
      $schema: 'http://json-schema.org/draft-07/schema#',
      properties: {
        query: { type: 'string', minLength: 1, pattern: '.*', default: 'hi', description: 'Search query.' },
        posts: {
          type: 'array',
          minItems: 1,
          items: { type: 'integer', additionalProperties: false }
        },
        nested: {
          type: 'object',
          additionalProperties: false,
          properties: {}
        }
      },
      required: ['query']
    });

    expect(converted).toBeDefined();
    const json = JSON.stringify(converted);
    expect(json).not.toContain('additionalProperties');
    expect(json).not.toContain('$schema');
    expect(json).not.toContain('pattern');
    expect(converted?.type).toBe('OBJECT');
    const props = converted?.properties as Record<string, Record<string, unknown>>;
    expect(props.query?.type).toBe('STRING');
    expect(props.posts?.type).toBe('ARRAY');
    expect((props.posts?.items as Record<string, unknown> | undefined)?.type).toBe('INTEGER');
    // Nested empty properties: {} stripped.
    expect(props.nested?.properties).toBeUndefined();

    const emptyTool = toolDefinitionToVoiceDeclaration({
      name: 'end',
      description: 'End session.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    });
    expect(emptyTool.behavior).toBe('NON_BLOCKING');
    expect(emptyTool.parameters).toBeUndefined();
    expect(validateVoiceDeclarations([emptyTool])).toEqual([]);
  });

  it('detects 1007-triggering violations (additionalProperties, empty parameters, lowercase type, BLOCKING)', () => {
    const issues = validateVoiceDeclarations([
      {
        name: 'bad_tool',
        description: 'Broken',
        behavior: 'BLOCKING',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {}
        }
      },
      {
        name: 'empty_params_tool',
        description: 'Empty params',
        behavior: 'NON_BLOCKING',
        parameters: {}
      }
    ]);

    expect(issues.length).toBeGreaterThanOrEqual(4);
    expect(issues.some(i => i.reason.includes('NON_BLOCKING'))).toBe(true);
    expect(issues.some(i => i.reason.includes('additionalProperties'))).toBe(true);
    expect(issues.some(i => i.reason.includes('uppercase'))).toBe(true);
    expect(issues.some(i => i.reason.includes('Empty parameters'))).toBe(true);
  });
});

describe('M5 Gemini Live Wire Protocol Codecs & Redaction', () => {
  it('builds AI Studio, Vertex, and local mock WebSocket URLs and scrubs ?key= secrets everywhere', () => {
    const prodAi = buildGeminiLiveWebSocketUrl({ provider: 'aistudio', apiKey: 'AIzaSecretLiveKey12345678901234567890' });
    expect(prodAi).toBe(
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=AIzaSecretLiveKey12345678901234567890'
    );

    const localMock = buildGeminiLiveWebSocketUrl({
      provider: 'aistudio',
      apiKey: 'mock-live-key',
      baseUrl: 'http://127.0.0.1:43210/v1beta'
    });
    expect(localMock).toBe(
      'ws://127.0.0.1:43210/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=mock-live-key'
    );

    const vertexUrl = buildGeminiLiveWebSocketUrl({
      provider: 'vertex',
      apiKey: 'vertex-secret',
      vertexRegion: 'europe-west4'
    });
    expect(vertexUrl).toContain(
      'wss://europe-west4-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent'
    );
    expect(buildGeminiLiveModelName({ provider: 'aistudio' })).toBe('models/gemini-3.8-live');
    expect(buildGeminiLiveModelName({ provider: 'vertex', vertexProject: 'my-proj', vertexRegion: 'us-central1' })).toBe(
      'projects/my-proj/locations/us-central1/publishers/google/models/gemini-3.8-live'
    );
    expect(buildGeminiLiveModelName({ provider: 'vertex' })).toBe('publishers/google/models/gemini-3.8-live');

    const scrubbed = scrubVoiceSecrets(`WS failed for ${localMock} with token ya29.abcdef1234567890`, ['mock-live-key']);
    expect(scrubbed).not.toContain('mock-live-key');
    expect(scrubbed).not.toContain('ya29.abcdef1234567890');
    expect(scrubbed).toContain('[REDACTED');
  });

  // Guards the wording only; whether the model follows it is for the live voice bench.
  it('tells the voice to read the page that is already open instead of navigating', () => {
    expect(buildVoiceSystemInstruction()).toContain(
      'already open, read it with read_page (or read_topic for a forum thread); open_page is only for going somewhere else.'
    );
  });

  // Guards the wording only, as above.
  it("tells the voice that 'next one' after a list means its next item", () => {
    expect(buildVoiceSystemInstruction()).toContain('means the next item of that list: go back if needed, open it');
  });

  it('encodes AUDIO-only setup frame, 16kHz PCM audio, dual scheduling toolResponse, and <80KB frame safety', () => {
    const vocab = buildCustomVocabulary('Discourse Caching Architecture Guide', 'MetaForum');
    expect(vocab).toContain('MetaForum');
    expect(vocab).toContain('Discourse');

    const setupRaw = encodeLiveSetupFrame({
      model: 'models/gemini-3.8-live',
      voiceName: 'Sulafat',
      systemInstruction: buildVoiceSystemInstruction({ answerLength: 'short', pageTitle: 'Test' }),
      customVocabulary: vocab,
      tools: [
        { name: 'end', description: 'End session', behavior: 'NON_BLOCKING' },
        {
          name: 'open_page',
          description: 'Open page',
          behavior: 'NON_BLOCKING',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: { target: { type: 'string', description: 'Target' } },
            required: ['target']
          }
        }
      ]
    });

    const setupParsed = JSON.parse(setupRaw) as { setup: Record<string, unknown> };
    const genCfg = setupParsed.setup.generationConfig as Record<string, unknown>;
    expect(genCfg.responseModalities).toEqual(['AUDIO']);
    const compression = setupParsed.setup.contextWindowCompression as Record<string, unknown>;
    expect(compression.triggerTokens).toBe('10000');
    expect((compression.slidingWindow as Record<string, unknown>).targetTokens).toBe('4000');
    expect(setupParsed.setup.outputAudioTranscription).toEqual({});
    expect(setupParsed.setup.sessionResumption).toEqual({});
    expect(setupRaw).not.toContain('additionalProperties');

    const pcm = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    const audioFrame = JSON.parse(encodeLiveAudioFrame(pcm)) as { realtimeInput: { audio: { mimeType: string; data: string } } };
    expect(audioFrame.realtimeInput.audio.mimeType).toBe('audio/pcm;rate=16000');
    const decodedAudio = decodeBase64Bytes(audioFrame.realtimeInput.audio.data);
    expect(decodedAudio).not.toBeNull();
    expect(Array.from(decodedAudio ?? [])).toEqual([1, 2, 3, 4]);
    expect(encodeBase64Bytes(new Uint8Array(0))).toBe('');

    expect(JSON.parse(encodeLiveAudioStreamEndFrame())).toEqual({ realtimeInput: { audioStreamEnd: true } });
    expect(JSON.parse(encodeLiveClientContentFrame('[Screen: test]', false))).toEqual({
      clientContent: { turns: [{ role: 'user', parts: [{ text: '[Screen: test]' }] }], turnComplete: false }
    });

    // Huge payload capped at 8,000 chars and strictly < 80,000 bytes with dual scheduling.
    const huge = 'X'.repeat(120_000);
    const capped = capSpokenResult({ spokenResult: huge }, VOICE_SPOKEN_RESULT_LIMIT);
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(VOICE_SPOKEN_RESULT_LIMIT);
    expect(String(capped.spokenResult)).toContain('…[cut]');

    const toolRespRaw = encodeLiveToolResponseFrame([
      {
        id: 'call_1',
        name: 'read_page',
        response: { spokenResult: huge },
        scheduling: 'WHEN_IDLE'
      }
    ]);
    expect(new TextEncoder().encode(toolRespRaw).byteLength).toBeLessThan(GEMINI_LIVE_MAX_TOOL_RESPONSE_BYTES);
    const toolRespParsed = JSON.parse(toolRespRaw) as {
      toolResponse: { functionResponses: Array<{ scheduling: string; response: { scheduling: string; spokenResult: string } }> };
    };
    const first = toolRespParsed.toolResponse.functionResponses[0];
    expect(first?.scheduling).toBe('WHEN_IDLE');
    expect(first?.response.scheduling).toBe('WHEN_IDLE');
    expect(first?.response.spokenResult.length).toBeLessThanOrEqual(VOICE_SPOKEN_RESULT_LIMIT);

    const briefingParsed = JSON.parse(
      encodeLiveBriefingFrame(3, 'agent answer', { status: 'answered', answer: 'Dark mode enabled.' }, 'WHEN_IDLE')
    ) as {
      toolResponse: { functionResponses: Array<{ id: string; name: string; scheduling: string; response: Record<string, unknown> }> };
    };
    expect(briefingParsed.toolResponse.functionResponses[0]?.id).toBe('b-3');
    expect(briefingParsed.toolResponse.functionResponses[0]?.name).toBe('briefing');
    expect(briefingParsed.toolResponse.functionResponses[0]?.response.kind).toBe('agent answer');
    expect(typeof briefingParsed.toolResponse.functionResponses[0]?.response.about_this).toBe('string');
  });

  it('decodes all server frame types including empty {} keep-alive, goAway, toolCallCancellation, and Vertex usage', () => {
    const empty = decodeLiveServerFrame('{}');
    expect(empty).not.toBeNull();
    if (empty) {
      expect(isLiveServerMessageEmpty(empty)).toBe(true);
    }
    expect(decodeLiveServerFrame('not-json')).toBeNull();

    const rich = decodeLiveServerFrame(
      JSON.stringify({
        setupComplete: {},
        serverContent: {
          interrupted: true,
          generationComplete: true,
          turnComplete: true,
          inputTranscription: { text: 'Hello', finished: true },
          outputTranscription: { text: 'Hi there', finished: false },
          modelTurn: {
            parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }]
          }
        },
        toolCall: { functionCalls: [{ id: 'tc-1', name: 'read_page', args: { selector: 'main' } }] },
        toolCallCancellation: { ids: ['tc-0'] },
        goAway: { timeLeft: '12.5s' },
        sessionResumptionUpdate: { newHandle: 'resume-abc', resumable: true },
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 }
      })
    );

    expect(rich?.setupComplete).toBe(true);
    expect(rich?.interrupted).toBe(true);
    expect(rich?.turnComplete).toBe(true);
    expect(rich?.audioChunksBase64).toEqual(['AAAA']);
    expect(rich?.inputTranscription).toEqual({ text: 'Hello', finished: true });
    expect(rich?.outputTranscription).toEqual({ text: 'Hi there', finished: false });
    expect(rich?.toolCalls).toEqual([{ id: 'tc-1', name: 'read_page', args: { selector: 'main' } }]);
    expect(rich?.cancelledCalls).toEqual(['tc-0']);
    expect(rich?.goAwaySeconds).toBe(12.5);
    expect(rich?.resumption).toEqual({ handle: 'resume-abc', resumable: true });
    expect(rich?.usage).toEqual({ promptTokens: 100, responseTokens: 50, totalTokens: 150 });

    const goAwayObj = decodeLiveServerFrame(JSON.stringify({ goAway: { timeLeft: { seconds: 3, nanos: 500_000_000 } } }));
    expect(goAwayObj?.goAwaySeconds).toBe(3.5);

    expect(classifyLiveClose(1000, '').isNormal).toBe(true);
    expect(classifyLiveClose(1007, 'bad schema').isRefusal).toBe(true);
    expect(classifyLiveClose(1008, 'Session expired').isSessionGone).toBe(true);
    expect(classifyLiveClose(1008, 'already connected').isAlreadyConnected).toBe(true);
    expect(classifyLiveClose(1011, 'internal').isRetryable).toBe(true);
  });

  it('D1: preserves already-qualified Vertex and AI Studio model resource names idempotently without double-prefixing', () => {
    const vertexProjectPath = 'projects/proj-alpha/locations/europe-west4/publishers/google/models/gemini-3.8-live';
    expect(buildGeminiLiveModelName({ provider: 'vertex', model: vertexProjectPath })).toBe(vertexProjectPath);

    const vertexExpressPath = 'publishers/google/models/gemini-3.8-live';
    expect(buildGeminiLiveModelName({ provider: 'vertex', model: vertexExpressPath })).toBe(vertexExpressPath);

    const aiStudioPath = 'models/gemini-3.8-live';
    expect(buildGeminiLiveModelName({ provider: 'aistudio', model: aiStudioPath })).toBe(aiStudioPath);
  });

  it('D10: scrubs ?key= and token params even inside malformed URLs with spaces', () => {
    const malformed = 'Invalid URL for "open_page": "http://bad host/?key=AIzaSySECRET_PROBE_12345&token=tok_98765"';
    const scrubbed = scrubVoiceSecrets(malformed);
    expect(scrubbed).not.toContain('AIzaSySECRET_PROBE_12345');
    expect(scrubbed).not.toContain('tok_98765');
    expect(scrubbed).toContain('[REDACTED_API_KEY]');
  });

  it('D12: strictly caps nested arrays/objects, 300 short keys, and never splits UTF-16 surrogate pairs', () => {
    const hasLoneSurrogate = (text: string): boolean => {
      for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
          if (next < 0xdc00 || next > 0xdfff) {
            return true;
          }
          i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    // 1. Nested 80k CJK array
    const nestedArray = capSpokenResult(
      { status: 'found', hits: [{ card: 1, title: 'T', excerpt: '汉'.repeat(80_000) }] },
      VOICE_SPOKEN_RESULT_LIMIT
    );
    expect(JSON.stringify(nestedArray).length).toBeLessThanOrEqual(VOICE_SPOKEN_RESULT_LIMIT);

    // 2. Nested 25k object
    const nestedObj = capSpokenResult({ status: 'found', nested: { body: 'X'.repeat(25_000) } }, VOICE_SPOKEN_RESULT_LIMIT);
    expect(JSON.stringify(nestedObj).length).toBeLessThanOrEqual(VOICE_SPOKEN_RESULT_LIMIT);

    // 3. 300 x 35-char keys
    const manyShortKeys: Record<string, unknown> = { status: 'found' };
    for (let i = 0; i < 300; i += 1) {
      manyShortKeys[`k_${String(i).padStart(3, '0')}`] = 'v'.repeat(35);
    }
    const cappedMany = capSpokenResult(manyShortKeys, VOICE_SPOKEN_RESULT_LIMIT);
    expect(JSON.stringify(cappedMany).length).toBeLessThanOrEqual(VOICE_SPOKEN_RESULT_LIMIT);

    // 4. 4-byte emoji boundaries (both even and odd alignments)
    const evenEmoji = capSpokenResult({ spokenResult: '🚀'.repeat(60_000) }, VOICE_SPOKEN_RESULT_LIMIT);
    expect(JSON.stringify(evenEmoji).length).toBeLessThanOrEqual(VOICE_SPOKEN_RESULT_LIMIT);
    expect(hasLoneSurrogate(String(evenEmoji.spokenResult))).toBe(false);

    const oddEmoji = capSpokenResult({ spokenResult: `a${'🚀'.repeat(60_000)}` }, VOICE_SPOKEN_RESULT_LIMIT);
    expect(JSON.stringify(oddEmoji).length).toBeLessThanOrEqual(VOICE_SPOKEN_RESULT_LIMIT);
    expect(hasLoneSurrogate(String(oddEmoji.spokenResult))).toBe(false);

    const frameEmoji = encodeLiveToolResponseFrame([
      { id: 'c-emoji', name: 'read_page', response: { spokenResult: `a${'🚀'.repeat(60_000)}` }, scheduling: 'WHEN_IDLE' }
    ]);
    expect(new TextEncoder().encode(frameEmoji).byteLength).toBeLessThan(GEMINI_LIVE_MAX_TOOL_RESPONSE_BYTES);
    expect(hasLoneSurrogate(frameEmoji)).toBe(false);
  });
});

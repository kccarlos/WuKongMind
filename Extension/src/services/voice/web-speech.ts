// Browser Web Speech API wrappers for dictation (SpeechRecognition / webkitSpeechRecognition)
// and on-device TTS (speechSynthesis). Never throws when unavailable; cleanly reports 'unavailable'.
// Layer: services (zero .then() chains, safe feature-detection for MV3 document/node environments).

export interface BrowserSpeechRecognitionAlternative {
  readonly transcript: string;
  readonly confidence?: number;
}

export interface BrowserSpeechRecognitionResult {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: BrowserSpeechRecognitionAlternative | undefined;
}

export interface BrowserSpeechRecognitionResultList {
  readonly length: number;
  readonly [index: number]: BrowserSpeechRecognitionResult | undefined;
}

export interface BrowserSpeechRecognitionEvent {
  readonly resultIndex?: number;
  readonly results: BrowserSpeechRecognitionResultList;
}

export interface BrowserSpeechRecognitionErrorEvent {
  readonly error: string;
  readonly message?: string;
}

export interface BrowserSpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives?: number;
  onstart: (() => void) | null;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export type BrowserSpeechRecognitionConstructor = new () => BrowserSpeechRecognitionLike;

export interface WebSpeechDictationCallbacks {
  readonly onStart?: () => void;
  readonly onInterim?: (transcript: string) => void;
  readonly onFinal?: (transcript: string) => void;
  readonly onError?: (error: string) => void;
  readonly onEnd?: (finalTranscript: string) => void;
}

export type WebSpeechOperationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'unavailable' | 'already_active' | 'failed'; readonly message: string };

export interface WebSpeechDictationOptions {
  readonly recognitionConstructor?: BrowserSpeechRecognitionConstructor | null;
  readonly lang?: string;
  readonly continuous?: boolean;
  readonly interimResults?: boolean;
}

function resolveSpeechRecognitionConstructor(
  override?: BrowserSpeechRecognitionConstructor | null
): BrowserSpeechRecognitionConstructor | null {
  if (override !== undefined) {
    return override;
  }
  const g = globalThis as unknown as {
    SpeechRecognition?: BrowserSpeechRecognitionConstructor;
    webkitSpeechRecognition?: BrowserSpeechRecognitionConstructor;
  };
  return g.SpeechRecognition ?? g.webkitSpeechRecognition ?? null;
}

export class WebSpeechDictation {
  private readonly ctor: BrowserSpeechRecognitionConstructor | null;
  private readonly defaultLang: string;
  private readonly continuous: boolean;
  private readonly interimResults: boolean;
  private recognition: BrowserSpeechRecognitionLike | null = null;
  private active = false;
  private finalTranscript = '';

  constructor(options: WebSpeechDictationOptions = {}) {
    this.ctor = resolveSpeechRecognitionConstructor(options.recognitionConstructor);
    this.defaultLang = options.lang ?? '';
    this.continuous = options.continuous ?? false;
    this.interimResults = options.interimResults ?? true;
  }

  isAvailable(): boolean {
    return typeof this.ctor === 'function';
  }

  isActive(): boolean {
    return this.active;
  }

  start(callbacks: WebSpeechDictationCallbacks = {}, lang?: string): WebSpeechOperationResult {
    if (!this.ctor) {
      return {
        ok: false,
        reason: 'unavailable',
        message: 'Browser speech recognition is unavailable in this environment.'
      };
    }
    if (this.active) {
      return {
        ok: false,
        reason: 'already_active',
        message: 'Dictation is already active.'
      };
    }

    try {
      const instance = new this.ctor();
      instance.continuous = this.continuous;
      instance.interimResults = this.interimResults;
      const targetLang = lang ?? this.defaultLang;
      if (targetLang) {
        instance.lang = targetLang;
      }

      this.finalTranscript = '';
      this.recognition = instance;
      this.active = true;

      instance.onstart = () => {
        callbacks.onStart?.();
      };

      instance.onresult = event => {
        let interim = '';
        let committed = this.finalTranscript;
        const startIdx = event.resultIndex ?? 0;
        for (let i = startIdx; i < event.results.length; i += 1) {
          const result = event.results[i];
          const alt = result?.[0];
          const text = alt?.transcript ?? '';
          if (!text) {
            continue;
          }
          if (result?.isFinal) {
            committed = committed ? `${committed} ${text.trim()}` : text.trim();
          } else {
            interim += text;
          }
        }
        if (committed !== this.finalTranscript) {
          this.finalTranscript = committed;
          callbacks.onFinal?.(this.finalTranscript);
        }
        if (interim.trim().length > 0) {
          const combined = this.finalTranscript ? `${this.finalTranscript} ${interim.trim()}` : interim.trim();
          callbacks.onInterim?.(combined);
        }
      };

      instance.onerror = event => {
        callbacks.onError?.(event.error || event.message || 'speech-recognition-error');
      };

      instance.onend = () => {
        this.active = false;
        this.recognition = null;
        callbacks.onEnd?.(this.finalTranscript);
      };

      instance.start();
      return { ok: true };
    } catch (error: unknown) {
      this.active = false;
      this.recognition = null;
      return {
        ok: false,
        reason: 'failed',
        message: error instanceof Error ? error.message : 'Failed to start speech recognition.'
      };
    }
  }

  stop(): void {
    const rec = this.recognition;
    if (!rec) {
      this.active = false;
      return;
    }
    try {
      rec.stop();
    } catch {
      this.active = false;
      this.recognition = null;
    }
  }

  abort(): void {
    const rec = this.recognition;
    this.active = false;
    this.recognition = null;
    if (!rec) {
      return;
    }
    rec.onstart = null;
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    try {
      rec.abort();
    } catch {
      // Ignore abort errors on already-stopped recognizers.
    }
  }
}

export interface BrowserSpeechUtteranceLike {
  text: string;
  lang: string;
  rate: number;
  pitch: number;
  volume: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
}

export type BrowserSpeechUtteranceConstructor = new (text?: string) => BrowserSpeechUtteranceLike;

export interface BrowserSpeechSynthesisLike {
  readonly speaking: boolean;
  readonly paused: boolean;
  speak(utterance: BrowserSpeechUtteranceLike): void;
  pause(): void;
  resume(): void;
  cancel(): void;
}

export interface WebSpeechTtsOptions {
  readonly synthesis?: BrowserSpeechSynthesisLike | null;
  readonly utteranceConstructor?: BrowserSpeechUtteranceConstructor | null;
  readonly rate?: number;
  readonly lang?: string;
}

export interface WebSpeechTtsCallbacks {
  readonly onStart?: () => void;
  readonly onChunkStart?: (index: number, total: number) => void;
  readonly onEnd?: () => void;
  readonly onError?: (error: string) => void;
}

export function clampSpeechRate(rate: number): number {
  if (!Number.isFinite(rate)) {
    return 1;
  }
  return Math.min(2, Math.max(0.5, Math.round(rate * 100) / 100));
}

export class WebSpeechTts {
  private readonly synthesis: BrowserSpeechSynthesisLike | null;
  private readonly utteranceCtor: BrowserSpeechUtteranceConstructor | null;
  private rate: number;
  private lang: string;
  private queue: string[] = [];
  private currentIndex = 0;
  private totalChunks = 0;
  private active = false;
  private pausedState = false;
  private callbacks: WebSpeechTtsCallbacks = {};
  private runToken = 0;

  constructor(options: WebSpeechTtsOptions = {}) {
    const g = globalThis as unknown as {
      speechSynthesis?: BrowserSpeechSynthesisLike;
      SpeechSynthesisUtterance?: BrowserSpeechUtteranceConstructor;
    };
    this.synthesis = options.synthesis !== undefined ? options.synthesis : (g.speechSynthesis ?? null);
    this.utteranceCtor = options.utteranceConstructor !== undefined ? options.utteranceConstructor : (g.SpeechSynthesisUtterance ?? null);
    this.rate = clampSpeechRate(options.rate ?? 1);
    this.lang = options.lang ?? '';
  }

  isAvailable(): boolean {
    return this.synthesis !== null && typeof this.utteranceCtor === 'function';
  }

  isSpeaking(): boolean {
    return this.active;
  }

  isPaused(): boolean {
    return this.pausedState;
  }

  getRate(): number {
    return this.rate;
  }

  setRate(rate: number): void {
    this.rate = clampSpeechRate(rate);
  }

  speak(
    input: string | readonly string[],
    options?: { readonly rate?: number; readonly lang?: string; readonly callbacks?: WebSpeechTtsCallbacks }
  ): WebSpeechOperationResult {
    if (!this.synthesis || !this.utteranceCtor) {
      return {
        ok: false,
        reason: 'unavailable',
        message: 'Browser speech synthesis is unavailable in this environment.'
      };
    }

    const rawChunks = typeof input === 'string' ? [input] : [...input];
    const chunks = rawChunks.map(c => c.trim()).filter(Boolean);
    if (chunks.length === 0) {
      return {
        ok: false,
        reason: 'failed',
        message: 'No speakable text provided.'
      };
    }

    this.stop();
    if (options?.rate !== undefined) {
      this.rate = clampSpeechRate(options.rate);
    }
    if (options?.lang !== undefined) {
      this.lang = options.lang;
    }
    this.callbacks = options?.callbacks ?? {};
    this.queue = chunks;
    this.currentIndex = 0;
    this.totalChunks = chunks.length;
    this.active = true;
    this.pausedState = false;
    this.runToken += 1;

    this.callbacks.onStart?.();
    this.speakNext(this.runToken);
    return { ok: true };
  }

  pause(): WebSpeechOperationResult {
    if (!this.synthesis) {
      return { ok: false, reason: 'unavailable', message: 'Speech synthesis unavailable.' };
    }
    try {
      this.synthesis.pause();
      this.pausedState = true;
      return { ok: true };
    } catch (error: unknown) {
      return { ok: false, reason: 'failed', message: error instanceof Error ? error.message : 'Pause failed.' };
    }
  }

  resume(): WebSpeechOperationResult {
    if (!this.synthesis) {
      return { ok: false, reason: 'unavailable', message: 'Speech synthesis unavailable.' };
    }
    try {
      this.synthesis.resume();
      this.pausedState = false;
      return { ok: true };
    } catch (error: unknown) {
      return { ok: false, reason: 'failed', message: error instanceof Error ? error.message : 'Resume failed.' };
    }
  }

  stop(): void {
    this.runToken += 1;
    this.queue = [];
    this.currentIndex = 0;
    this.totalChunks = 0;
    this.active = false;
    this.pausedState = false;
    if (!this.synthesis) {
      return;
    }
    try {
      this.synthesis.cancel();
    } catch {
      // Ignore cancel errors on torn-down synthesis engines.
    }
  }

  private speakNext(token: number): void {
    if (token !== this.runToken || !this.synthesis || !this.utteranceCtor) {
      return;
    }
    const nextText = this.queue.shift();
    if (nextText === undefined) {
      this.active = false;
      this.pausedState = false;
      this.callbacks.onEnd?.();
      return;
    }

    const idx = this.currentIndex;
    this.currentIndex += 1;

    try {
      const utterance = new this.utteranceCtor(nextText);
      utterance.text = nextText;
      utterance.rate = this.rate;
      if (this.lang) {
        utterance.lang = this.lang;
      }
      utterance.onstart = () => {
        if (token !== this.runToken) {
          return;
        }
        this.callbacks.onChunkStart?.(idx, this.totalChunks);
      };
      utterance.onend = () => {
        if (token !== this.runToken) {
          return;
        }
        this.speakNext(token);
      };
      utterance.onerror = event => {
        if (token !== this.runToken) {
          return;
        }
        this.active = false;
        this.pausedState = false;
        this.callbacks.onError?.(event.error || 'speech-synthesis-error');
      };
      this.synthesis.speak(utterance);
    } catch (error: unknown) {
      this.active = false;
      this.pausedState = false;
      this.callbacks.onError?.(error instanceof Error ? error.message : 'speech-synthesis-error');
    }
  }
}

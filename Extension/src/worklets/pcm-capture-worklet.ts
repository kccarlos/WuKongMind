// Static MV3-CSP-safe AudioWorkletProcessor resampling microphone input to 16 kHz mono Int16 LE PCM
// in 40 ms (640-sample / 1,280-byte) frames with peak/RMS/dBFS amplitude meters.
// Layer: worklets (ONLY sibling ./pcm-math import; ZERO DOM/chrome/fetch/Buffer globals).

import { CAPTURE_FRAME_SAMPLES, CAPTURE_TARGET_SAMPLE_RATE, Pcm16ResamplerChunker } from './pcm-math';

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
}

declare function registerProcessor(name: string, processorCtor: new () => AudioWorkletProcessor): void;
declare const sampleRate: number;

const PCM_CAPTURE_PROCESSOR_NAME = 'wukong-pcm-capture';

type WorkletControlMessage =
  | { readonly type: 'setMuted'; readonly muted: boolean }
  | { readonly type: 'flush' }
  | { readonly type: 'stop' };

function isControlMessage(value: unknown): value is WorkletControlMessage {
  return typeof value === 'object' && value !== null && 'type' in value && typeof (value as { type: unknown }).type === 'string';
}

class WukongPcmCaptureProcessor extends AudioWorkletProcessor {
  private readonly chunker: Pcm16ResamplerChunker;
  private muted = false;
  private stopped = false;

  constructor() {
    super();
    const rate = typeof sampleRate === 'number' && Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : CAPTURE_TARGET_SAMPLE_RATE;
    this.chunker = new Pcm16ResamplerChunker(rate, CAPTURE_TARGET_SAMPLE_RATE, CAPTURE_FRAME_SAMPLES);
    this.port.onmessage = (event: MessageEvent<unknown>) => {
      this.handleControlMessage(event.data);
    };
  }

  private handleControlMessage(raw: unknown): void {
    if (!isControlMessage(raw)) {
      return;
    }
    if (raw.type === 'setMuted') {
      this.muted = raw.muted === true;
      if (this.muted) {
        this.emitFlush();
        this.chunker.reset();
      }
      return;
    }
    if (raw.type === 'flush') {
      this.emitFlush();
      return;
    }
    if (raw.type === 'stop') {
      this.emitFlush();
      this.stopped = true;
    }
  }

  private emitFlush(): void {
    const flushed = this.chunker.flush();
    if (!flushed) {
      return;
    }
    this.port.postMessage(
      {
        type: 'pcm',
        buffer: flushed.buffer,
        samples: flushed.samples,
        peak: flushed.peak,
        rms: flushed.rms,
        dbfs: flushed.dbfs
      },
      [flushed.buffer]
    );
  }

  override process(inputs: Float32Array[][]): boolean {
    if (this.stopped) {
      return false;
    }
    const channel = inputs[0]?.[0];
    if (!channel || channel.length === 0) {
      return true;
    }
    if (this.muted) {
      return true;
    }

    const frames = this.chunker.push(channel);
    for (const frame of frames) {
      this.port.postMessage(
        {
          type: 'pcm',
          buffer: frame.buffer,
          samples: frame.samples,
          peak: frame.peak,
          rms: frame.rms,
          dbfs: frame.dbfs
        },
        [frame.buffer]
      );
    }
    return true;
  }
}

const WORKLET_REGISTERED_SYMBOL = Symbol.for('wukongmind.pcmCaptureWorkletRegistered.v1');

function registerCaptureProcessorOnce(): void {
  if (typeof registerProcessor !== 'function') {
    return;
  }
  const scope = globalThis as Record<PropertyKey, unknown>;
  if (scope[WORKLET_REGISTERED_SYMBOL] === true) {
    return;
  }
  try {
    registerProcessor(PCM_CAPTURE_PROCESSOR_NAME, WukongPcmCaptureProcessor);
  } catch (err: unknown) {
    const name = typeof err === 'object' && err !== null && 'name' in err ? String((err as { name: unknown }).name) : '';
    if (name !== 'NotSupportedError') {
      throw err;
    }
  }
  Object.defineProperty(globalThis, WORKLET_REGISTERED_SYMBOL, {
    value: true,
    configurable: true,
    enumerable: false,
    writable: false
  });
}

registerCaptureProcessorOnce();

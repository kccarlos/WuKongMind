// Pure Float32 -> 16 kHz mono signed Int16 LE PCM resampling, 40 ms (640-sample / 1,280-byte) framing,
// and peak/RMS/dBFS amplitude metering for the MV3 AudioWorklet.
// Layer: worklets (ZERO external imports, ZERO DOM/chrome/fetch/Buffer globals).

export const CAPTURE_TARGET_SAMPLE_RATE = 16_000;
export const CAPTURE_FRAME_MS = 40;
export const CAPTURE_FRAME_SAMPLES = 640; // 16,000 * 0.040
export const CAPTURE_FRAME_BYTES = CAPTURE_FRAME_SAMPLES * 2; // 1,280 bytes (Int16 LE)

export interface PcmFrameMeters {
  readonly peak: number; // normalized [0, 1]
  readonly rms: number; // normalized [0, 1]
  readonly dbfs: number; // [-120, 0]
}

export interface CapturedPcmFrame extends PcmFrameMeters {
  readonly buffer: ArrayBuffer;
  readonly samples: number;
}

/** Asymmetric Float32 [-1, 1] -> signed Int16 [-32768, 32767] conversion with clipping. */
export function float32ToInt16(sample: number): number {
  if (!Number.isFinite(sample)) {
    return 0;
  }
  const clamped = Math.max(-1, Math.min(1, sample));
  if (clamped < 0) {
    return Math.max(-32_768, Math.round(clamped * 32_768));
  }
  return Math.min(32_767, Math.round(clamped * 32_767));
}

/** Computes peak [0, 1], RMS [0, 1], and dBFS [-120, 0] over signed Int16 PCM samples. */
export function computeInt16Meters(samples: Int16Array, count: number = samples.length): PcmFrameMeters {
  const length = Math.min(samples.length, Math.max(0, count));
  if (length === 0) {
    return { peak: 0, rms: 0, dbfs: -120 };
  }
  let maxAbs = 0;
  let sumSquares = 0;
  for (let i = 0; i < length; i += 1) {
    const s = samples[i] ?? 0;
    const abs = s < 0 ? -s : s;
    if (abs > maxAbs) {
      maxAbs = abs;
    }
    const normalized = s / 32_768;
    sumSquares += normalized * normalized;
  }
  const peak = Math.min(1, maxAbs / 32_768);
  const meanSquare = sumSquares / length;
  const rms = Math.min(1, Math.sqrt(meanSquare));
  const dbfs = meanSquare > 0 ? Math.max(-120, 10 * Math.log10(meanSquare)) : -120;
  return { peak, rms, dbfs };
}

/** Serializes signed Int16 samples into an explicit little-endian ArrayBuffer. */
export function encodeInt16LittleEndian(samples: Int16Array, count: number = samples.length): ArrayBuffer {
  const length = Math.min(samples.length, Math.max(0, count));
  const buffer = new ArrayBuffer(length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < length; i += 1) {
    view.setInt16(i * 2, samples[i] ?? 0, true);
  }
  return buffer;
}

/**
 * Stateful linear-interpolation resampler & 640-sample (40 ms / 1,280 B) frame chunker.
 * Preserves fractional phase and boundary sample across AudioWorklet 128-sample render quanta.
 */
export class Pcm16ResamplerChunker {
  private readonly inputRate: number;
  private readonly targetRate: number;
  private readonly frameSamples: number;
  private readonly step: number;

  private readonly frameBuffer: Int16Array;
  private bufferedCount = 0;

  // Fractional read position relative to the start of the next input quantum.
  private nextPhase = 0;
  private hasPrevSample = false;
  private prevSample = 0;

  constructor(
    inputSampleRate: number,
    targetSampleRate: number = CAPTURE_TARGET_SAMPLE_RATE,
    frameSamples: number = CAPTURE_FRAME_SAMPLES
  ) {
    this.inputRate = Number.isFinite(inputSampleRate) && inputSampleRate > 0 ? inputSampleRate : targetSampleRate;
    this.targetRate = Number.isFinite(targetSampleRate) && targetSampleRate > 0 ? targetSampleRate : CAPTURE_TARGET_SAMPLE_RATE;
    this.frameSamples = Math.max(1, Math.trunc(frameSamples));
    this.step = this.inputRate / this.targetRate;
    this.frameBuffer = new Int16Array(this.frameSamples);
  }

  getBufferedSamples(): number {
    return this.bufferedCount;
  }

  reset(): void {
    this.bufferedCount = 0;
    this.nextPhase = 0;
    this.hasPrevSample = false;
    this.prevSample = 0;
  }

  push(input: Float32Array): CapturedPcmFrame[] {
    const length = input.length;
    if (length === 0) {
      return [];
    }

    const frames: CapturedPcmFrame[] = [];

    if (this.inputRate === this.targetRate) {
      for (let i = 0; i < length; i += 1) {
        this.frameBuffer[this.bufferedCount] = float32ToInt16(input[i] ?? 0);
        this.bufferedCount += 1;
        if (this.bufferedCount >= this.frameSamples) {
          frames.push(this.emitBuffer(this.frameSamples));
          this.bufferedCount = 0;
        }
      }
      this.prevSample = input[length - 1] ?? 0;
      this.hasPrevSample = true;
      return frames;
    }

    let pos = this.nextPhase;
    while (pos < length) {
      let sampleValue: number;
      if (pos < 0) {
        const frac = pos + 1; // pos in (-1, 0) interpolates between prevSample and input[0]
        const s0 = this.hasPrevSample ? this.prevSample : (input[0] ?? 0);
        const s1 = input[0] ?? 0;
        sampleValue = s0 + (s1 - s0) * frac;
      } else {
        const idx0 = Math.floor(pos);
        const frac = pos - idx0;
        const s0 = input[idx0] ?? 0;
        if (idx0 + 1 < length) {
          const s1 = input[idx0 + 1] ?? s0;
          sampleValue = s0 + (s1 - s0) * frac;
        } else if (frac === 0) {
          sampleValue = s0;
        } else {
          // Need the first sample of the next quantum to interpolate smoothly across boundary.
          break;
        }
      }

      this.frameBuffer[this.bufferedCount] = float32ToInt16(sampleValue);
      this.bufferedCount += 1;
      if (this.bufferedCount >= this.frameSamples) {
        frames.push(this.emitBuffer(this.frameSamples));
        this.bufferedCount = 0;
      }

      pos += this.step;
    }

    this.prevSample = input[length - 1] ?? 0;
    this.hasPrevSample = true;
    this.nextPhase = pos - length;
    return frames;
  }

  /** Emits any remaining buffered samples (< frameSamples) and clears the buffer. */
  flush(): CapturedPcmFrame | null {
    if (this.bufferedCount <= 0) {
      return null;
    }
    const count = this.bufferedCount;
    this.bufferedCount = 0;
    return this.emitBuffer(count);
  }

  private emitBuffer(count: number): CapturedPcmFrame {
    const meters = computeInt16Meters(this.frameBuffer, count);
    const buffer = encodeInt16LittleEndian(this.frameBuffer, count);
    return {
      buffer,
      samples: count,
      peak: meters.peak,
      rms: meters.rms,
      dbfs: meters.dbfs
    };
  }
}

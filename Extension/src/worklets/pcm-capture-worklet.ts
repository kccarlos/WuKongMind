// Standalone AudioWorklet processor stub for 16kHz PCM16 capture (expanded in M5).
// Must have ZERO external imports (bundled standalone for MV3 CSP via Vite additionalInputs).

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
}

declare function registerProcessor(name: string, processorCtor: new () => AudioWorkletProcessor): void;

class WukongPcmCaptureProcessor extends AudioWorkletProcessor {
  override process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (channel && channel.length > 0) {
      this.port.postMessage(channel);
    }
    return true;
  }
}

registerProcessor('wukong-pcm-capture', WukongPcmCaptureProcessor);

export {};

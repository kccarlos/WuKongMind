// Voice bench: the audio path in Node. A clip goes through the scripted mic, the real resampler and chunker, the real
// VoiceController and Live client, and a real local WebSocket, and is read back at the server.
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildGeminiLiveWebSocketUrl } from '@/shared/voice/live-protocol';
import { VoiceController } from '@/sidepanel/voice-controller';
import { detectTones, encodeWav, parseWav, pcmSamples, resample, toneClip } from '../bench/voice/core/audio';
import { installScriptedMic, createNodeMic, logMarks, type SpeechMark } from '../bench/voice/adapters/chrome/mic';
import { fakeClock } from '../bench/voice/core/clock';
import { createEventLog } from '../bench/voice/core/events';
import { createLiveTap } from '../bench/voice/core/live-tap';
import { type LiveUpstream, startLiveEndpoint } from '../bench/voice/servers/live-endpoint';

// Waits end when the state is reached; the limit only decides when a broken run gives up, even on a busy machine.
const PATIENT = { timeout: 20_000 };

describe('voice bench: audio', () => {
  it('reads back a WAV it wrote, past chunks it does not know', () => {
    const { samples } = toneClip('q', 'AB', 16_000);
    const wav = encodeWav(samples, 16_000);
    // An odd-sized LIST chunk (padded to even) between the format and the data, as recorders write.
    const list = new Uint8Array([...new TextEncoder().encode('LIST'), 3, 0, 0, 0, 1, 2, 3, 0]);
    const withList = new Uint8Array([...wav.subarray(0, 36), ...list, ...wav.subarray(36)]);
    expect(parseWav(withList)).toEqual({ samples, sampleRate: 16_000 });
  });

  it('refuses a WAV it cannot read instead of guessing', () => {
    const stereo = encodeWav(new Int16Array(8), 16_000);
    stereo[22] = 2;
    expect(() => parseWav(stereo)).toThrow('2 channel(s)');
    expect(() => parseWav(new Uint8Array(100))).toThrow('not a WAV file');
  });

  it('recovers tones in order, repeats included, after resampling and at another level', () => {
    const { samples, sampleRate } = toneClip('q', 'ABBCDEFGH', 48_000);
    for (const [rate, gain] of [
      [16_000, 1],
      [44_100, 0.25],
      [24_000, 2]
    ] as const) {
      const heard = resample(samples, sampleRate, rate).map(sample => sample * gain);
      expect(detectTones(heard, rate)).toBe('ABBCDEFGH');
    }
  });

  it('finds no tones in silence, noise, a chord or a click', () => {
    let seed = 1;
    const noise = Int16Array.from({ length: 16_000 }, () => {
      seed = (seed * 48_271) % 2_147_483_647;
      return (seed % 20_000) - 10_000;
    });
    expect(detectTones(new Int16Array(16_000), 16_000)).toBe('');
    expect(detectTones(noise, 16_000)).toBe('');
    const [a, b] = [toneClip('a', 'A', 16_000).samples, toneClip('b', 'E', 16_000).samples];
    expect(
      detectTones(
        a.map((sample, i) => sample + (b[i] ?? 0)),
        16_000
      )
    ).toBe('');
    expect(detectTones(a.subarray(0, 640), 16_000)).toBe(''); // 40 ms of a 120 ms tone
  });
});

describe('voice bench: audio path in Node', () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  it('carries clips from the microphone to the model behind the live endpoint, and answers back', async () => {
    const clock = fakeClock();
    const log = createEventLog('run', clock.now);
    const heard: Int16Array[] = [];
    let send: (frame: unknown) => void = () => undefined;
    const model: LiveUpstream = {
      connect: toProduct => {
        send = toProduct;
      },
      receive: frame => {
        const message = frame as { setup?: unknown; realtimeInput?: { audio?: { data: string } } };
        if (message.setup) {
          send({ setupComplete: {} });
        }
        if (message.realtimeInput?.audio) {
          heard.push(pcmSamples(Buffer.from(message.realtimeInput.audio.data, 'base64')));
        }
      },
      close: () => undefined
    };
    const endpoint = await startLiveEndpoint({ log, watchers: [createLiveTap({ log, clock })], upstream: () => model });
    cleanups.push(() => endpoint.close());
    const heardTones = (): string => detectTones(Int16Array.from(heard.flatMap(samples => [...samples])), 16_000);

    const said: string[] = [];
    const mic = createNodeMic({ clock, onMark: logMarks(log) });
    const voice = new VoiceController({
      ...mic.deps,
      queryMicPermission: async () => 'granted',
      onEvent: event => void (event.type === 'transcript' && said.push(event.text)),
      chrome: {
        runtime: {
          sendMessage: async message =>
            (message as { action?: string }).action === 'startVoice'
              ? {
                  success: true,
                  data: {
                    sessionId: 's1',
                    provider: 'aistudio',
                    // What the extension's background makes of the endpoint's base URL.
                    wsUrl: buildGeminiLiveWebSocketUrl({ provider: 'aistudio', apiKey: 'made-up-key', baseUrl: endpoint.baseUrl }),
                    model: 'fake-live',
                    settings: { idleTimeoutSeconds: 600 },
                    voiceDeclarations: [],
                    systemInstruction: '',
                    customVocabulary: [],
                    usage: { usedSeconds: 0 }
                  }
                }
              : { success: true }
        }
      }
    });
    cleanups.push(() => voice.dispose());

    // The first clip takes the way of a recorded file: WAV bytes in, WAV bytes out.
    const first = toneClip('clip-1', 'ACEG');
    await mic.load({ id: 'clip-1', ...parseWav(encodeWav(first.samples, first.sampleRate)) });
    await mic.load(toneClip('clip-2', 'HFDB'));
    await expect(mic.play('clip-1')).rejects.toThrow('nobody is listening');

    expect(await voice.startLiveSession()).toEqual({ ok: true, mode: 'live' });
    await mic.play('clip-1');
    await endpoint.whenListening(PATIENT.timeout);
    await vi.waitFor(() => expect(heardTones()).toBe('ACEG'), PATIENT);
    await mic.play('clip-2');
    await vi.waitFor(() => expect(heardTones()).toBe('ACEGHFDB'), PATIENT);

    send({ serverContent: { outputTranscription: { text: 'I heard you.' } } });
    await vi.waitFor(() => expect(said).toEqual(['I heard you.']), PATIENT);
    expect(log.events.map(e => e.type)).toEqual(['speech_start', 'speech_end', 'speech_start', 'speech_end']);
  }, 60_000);
});

describe('voice bench: the scripted mic for the browser page', () => {
  /** Runs the function from its source text in an empty world, as Playwright does, around stand-ins for Web Audio. */
  function installInFakePage(protocol: string) {
    const marks: SpeechMark[] = [];
    const heard: { samples: number; when: number }[] = [];
    const track = { readyState: 'live' };
    let endPlayback = (): void => undefined;
    class FakeAudioContext {
      currentTime = 10;
      resume = async (): Promise<void> => undefined;
      createMediaStreamDestination = () => ({ stream: { getAudioTracks: () => [track] } });
      createConstantSource = () => ({ offset: { value: 1 }, connect: () => undefined, start: () => undefined });
      createBuffer = (_channels: number, length: number, rate: number) => ({
        duration: length / rate,
        getChannelData: () => new Float32Array(length)
      });
      createBufferSource() {
        const player = {
          buffer: null as { duration: number; getChannelData(): Float32Array } | null,
          onended: () => undefined,
          connect: () => undefined,
          start: (when: number) => {
            heard.push({ samples: player.buffer?.getChannelData().length ?? 0, when });
            endPlayback = () => player.onended();
          }
        };
        return player;
      }
    }
    const realGetUserMedia = async (): Promise<string> => 'the real microphone';
    const page = {
      location: { protocol },
      navigator: { mediaDevices: { getUserMedia: realGetUserMedia as (constraints: unknown) => Promise<unknown> } },
      AudioContext: FakeAudioContext,
      atob,
      Date: { now: () => 5_000 },
      mark: async (mark: SpeechMark) => void marks.push(mark),
      __voiceBenchMic: undefined as undefined | { load(id: string, pcm: string, rate: number): void; play(id: string): Promise<void> }
    };
    runInNewContext(`(${installScriptedMic.toString()})('mark')`, page);
    return { page, marks, heard, track, endPlayback: () => endPlayback() };
  }

  it('is self-contained, plays only into an open line, and reports the start and end of the clip', async () => {
    const { page, marks, heard, track, endPlayback } = installInFakePage('chrome-extension:');
    const mic = page.__voiceBenchMic;
    mic?.load('q1', Buffer.alloc(3_200).toString('base64'), 16_000); // 1,600 samples: 100 ms
    await expect(mic?.play('q1')).rejects.toThrow('nobody is listening');

    await page.navigator.mediaDevices.getUserMedia({ audio: true });
    const playing = mic?.play('q1');
    await expect(mic?.play('q1')).rejects.toThrow('another clip is playing');
    expect(marks).toEqual([{ clipId: 'q1', edge: 'start', at: 5_050 }]);
    endPlayback();
    await playing;
    expect(marks[1]).toEqual({ clipId: 'q1', edge: 'end', at: 5_150 });
    expect(heard).toEqual([{ samples: 1_600, when: 10.05 }]);

    track.readyState = 'ended'; // the voice session ended and stopped the track
    await expect(mic?.play('q1')).rejects.toThrow('nobody is listening');
  });

  it('leaves the microphone of ordinary pages alone', async () => {
    const { page } = installInFakePage('https:');
    expect(await page.navigator.mediaDevices.getUserMedia({ audio: true })).toBe('the real microphone');
  });
});

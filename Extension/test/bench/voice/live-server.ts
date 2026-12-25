// Voice bench: remote control for the mock Gemini Live server. In manual mode the mock answers only the setup message;
// the bench plays the voice model and decides when it hears, speaks, calls a tool or is interrupted. Every call is also
// written to the event log.
import { CAPTURE_TARGET_SAMPLE_RATE } from '../../../src/worklets/pcm-math';
import type { MockAIServer } from '../../e2e/fixtures/mock-ai-server';
import { detectTones, pcmBytes, pcmSamples, toneClip } from './audio';
import type { EventLog, SaidAbout } from './events';

/** One tool result, or one briefing (`name: 'briefing'`), that the extension sent to the voice model. */
export interface ToolResponse {
  readonly id: string;
  readonly name: string;
  readonly scheduling?: string;
  readonly response: Readonly<Record<string, unknown>>;
}

export interface LiveServer {
  heard(text: string, final?: boolean): void;
  say(text: string, about: SaidAbout): void;
  callTool(id: string, name: string, args: Record<string, unknown>): void;
  interrupted(): void;
  turnComplete(): void;
  /** Everything the extension's microphone path has sent so far, 16 kHz PCM16. */
  receivedAudio(): Int16Array;
  /** The same audio, read back as tone letters. */
  receivedTones(): string;
  toolResponses(): ToolResponse[];
  /** The backend agent's reports to the voice model ("agent answer", "agent ended", "agent progress"). */
  briefings(): ToolResponse[];
}

/** Turns manual mode on. The mock's reset() turns it off again, so call this after a reset. */
export function controlLiveServer(ai: MockAIServer, log: EventLog): LiveServer {
  ai.setVoiceManual(true);
  const send = (payload: unknown): void => {
    if (!ai.sendVoiceFrame(payload)) {
      throw new Error('live server: no open voice connection');
    }
  };
  const received = (): Record<string, unknown>[] =>
    ai.wsFrames.filter(frame => frame.direction === 'in').map(frame => (frame.parsed ?? {}) as Record<string, unknown>);

  const live: LiveServer = {
    heard(text, final = true) {
      send({ serverContent: { inputTranscription: { text, finished: final } } });
      log.emit('heard', { text, final });
    },
    say(text, about) {
      const sound = Buffer.from(pcmBytes(toneClip('voice', 'A').samples)).toString('base64');
      send({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: sound } }] },
          outputTranscription: { text, finished: true }
        }
      });
      log.emit('voice_said', { text, about });
    },
    callTool(id, name, args) {
      send({ toolCall: { functionCalls: [{ id, name, args }] } });
      if (name === 'hand_off_to_agent' && args.action !== 'cancel') {
        log.emit('hand_off', { agentRunId: id, text: String(args.request ?? '') });
      }
    },
    interrupted() {
      send({ serverContent: { interrupted: true } });
      log.emit('voice_interrupted', {});
    },
    turnComplete() {
      send({ serverContent: { generationComplete: true, turnComplete: true } });
    },
    receivedAudio() {
      const chunks = received().flatMap(frame => {
        const audio = (frame.realtimeInput as { audio?: { data?: string } } | undefined)?.audio;
        return audio?.data ? [Buffer.from(audio.data, 'base64')] : [];
      });
      return pcmSamples(Buffer.concat(chunks));
    },
    receivedTones: () => detectTones(live.receivedAudio(), CAPTURE_TARGET_SAMPLE_RATE),
    toolResponses: () =>
      received().flatMap(frame => (frame.toolResponse as { functionResponses?: ToolResponse[] } | undefined)?.functionResponses ?? []),
    briefings: () => live.toolResponses().filter(item => item.name === 'briefing')
  };
  return live;
}

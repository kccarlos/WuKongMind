// Voice bench: the whole bench in Node, in seconds, without a browser and without money.
//
// Real: the bench's pages, the extension's microphone code (resampler, framing, VoiceController, Live client), its wire
// format, its list of what can be clicked on a page, the runner, the event log, the grader. Stand-ins: the browser's audio classes, the socket (in memory, so a run
// is the same every time), and a small copy of what the extension's background does with a hand-off: one run at a time,
// a new one replaces the old one, the answer goes back as a briefing when the run ends. The copy proves nothing about the
// product. For that, see the Chrome adapter.
import type { VoiceController as VoiceControllerType } from '../../../../../src/sidepanel/voice-controller';
import { VoiceController } from '../../../../../src/sidepanel/voice-controller';
import { codeMaySendOffPage } from '../../../../../src/shared/tools/action-class';
import type { AdapterContext, VoiceAdapter } from '../../core/adapter';
import type { Clip } from '../../core/audio';
import type { LiveTap } from '../../core/live-tap';
import type { FakeModelsHost } from '../../fake/models';
import type { GatedBackend } from '../../servers/backend-gate';
import { createNodeMic, logMarks } from '../chrome/mic';
import { createNodePage, type NodePage } from './page';

export interface NodeAdapterOptions extends AdapterContext {
  readonly tap: LiveTap;
  readonly models: FakeModelsHost;
  readonly backend: GatedBackend;
}

interface ToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

const SESSION = 'node-session';
const STEP_MS = 100;
/** The scripted microphone hands its sound over in blocks of this length. */
const BLOCK_MS = 40;
/** How fast the read-aloud player reads. */
const PLAYER_MS_PER_CHARACTER = 120;

/**
 * The clip up to a whole number of blocks. The microphone waits a full block for the last piece of a clip however short it
 * is; on a noisy line, which never falls silent, sound would be missing there and the recording would run ahead of the log.
 */
function filledUp(clip: Clip, noise: Clip): Clip {
  const block = (BLOCK_MS * clip.sampleRate) / 1000;
  const samples = new Int16Array(Math.ceil(clip.samples.length / block) * block);
  samples.set(clip.samples);
  for (let i = clip.samples.length; i < samples.length; i += 1) {
    samples[i] = noise.samples[i % noise.samples.length] ?? 0;
  }
  return { ...clip, samples };
}

export function createNodeAdapter({ clock, log, tap, models, backend }: NodeAdapterOptions): VoiceAdapter & { readonly page: NodePage } {
  const page = createNodePage();
  const mic = createNodeMic({ clock, onMark: logMarks(log) });
  let toProduct: ((event: unknown) => void) | undefined;
  let running: { readonly controller: AbortController; readonly callId: string } | undefined;
  let requests = 0;

  const useTool = async (call: ToolCall): Promise<string> => {
    const args = call.arguments;
    switch (call.name) {
      case 'run_js':
        if (codeMaySendOffPage(args.code)) {
          throw new Error(`the product asks before it runs this, and nobody is there to press Allow: ${String(args.code)}`);
        }
        return JSON.stringify((await page.run(String(args.code))) ?? 'done');
      case 'read_page':
        return args.mode === 'interactive' ? page.list() : page.text();
      case 'click':
        await page.click(args.ref);
        return 'clicked';
      case 'type':
        page.type(args.ref, String(args.text), args.clear === true);
        return 'typed';
      case 'select_option':
        page.choose(args.ref, String(args.option));
        return 'chosen';
      case 'http_request':
        return page.fetch(String(args.url));
      case 'inject_css':
        page.style(String(args.id), String(args.css));
        return 'applied';
      case 'navigate':
        await page.open(String(args.url));
        return `opened ${page.url}`;
      case 'script_save': {
        const style = { name: String(args.name), css: String(args.css) };
        page.saved.push(style);
        page.style(style.name, style.css);
        return 'saved';
      }
      default:
        throw new Error(`the Node stand-in has no tool ${call.name}`);
    }
  };

  /** The backend agent: ask the model, use its tools, ask again, until it answers in words. */
  const work = async (request: string, callId: string, controller: AbortController): Promise<void> => {
    const messages: unknown[] = [{ role: 'user', content: request }];
    while (!controller.signal.aborted) {
      requests += 1;
      const n = requests;
      const reply = await backend.source.next(n, { messages: [...messages] }, '', controller.signal);
      if (controller.signal.aborted) {
        return;
      }
      if (!reply.tool_calls?.length) {
        running = undefined;
        toProduct?.({
          action: 'voiceBriefing',
          sessionId: SESSION,
          kind: 'agent answer',
          scheduling: 'WHEN_IDLE',
          payload: { handOffCallId: callId, status: 'answered', answer: reply.text ?? '' }
        });
        return;
      }
      const results: unknown[] = [];
      for (const [index, call] of reply.tool_calls.entries()) {
        await clock.sleep(STEP_MS);
        if (controller.signal.aborted) {
          return;
        }
        const result = await useTool(call).then(
          content => ({ content, is_error: false }),
          (error: unknown) => {
            // A script that asks for a button that is not there is a mistake in the bench, not a bad agent.
            failure ??= error;
            return { content: String(error), is_error: true };
          }
        );
        results.push({ type: 'tool_result', tool_use_id: `toolu_relay_${n}_${index}`, ...result });
      }
      // The page is looked at once more before the next request closes the action, as in a browser.
      await clock.sleep(STEP_MS);
      messages.push({ role: 'assistant', content: reply.tool_calls }, { role: 'user', content: results });
    }
  };
  let failure: unknown;

  let playback = 0;
  /** The product's player is a second voice: talking to the assistant does not stop it, only its own end or a new text does. */
  const readAloud = async (text: string): Promise<void> => {
    playback += 1;
    const mine = playback;
    const until = clock.now() + text.length * PLAYER_MS_PER_CHARACTER;
    log.emit('sound', { channel: 'player', playing: true, text });
    while (clock.now() < until && mine === playback) {
      await clock.sleep(20);
    }
    if (mine === playback) {
      log.emit('sound', { channel: 'player', playing: false });
    }
  };

  const voiceTool = async (payload: { callId: string; name: string; args: Record<string, unknown> }): Promise<Record<string, unknown>> => {
    const { callId, name, args } = payload;
    const answer = (spokenResult: string, scheduling: string) => ({ callId, name, spokenResult, scheduling, isError: false });
    if (name === 'read_page') {
      return answer(page.text().slice(0, 8_000), 'WHEN_IDLE');
    }
    if (name === 'read_aloud') {
      void readAloud(String(args.text ?? page.text()));
      return answer('Playing.', 'WHEN_IDLE');
    }
    if (name !== 'hand_off_to_agent') {
      throw new Error(`the Node stand-in has no voice tool ${name}`);
    }
    running?.controller.abort();
    running = undefined;
    if (args.action === 'cancel') {
      return answer('Cancelled the running Agent task.', 'WHEN_IDLE');
    }
    const controller = new AbortController();
    running = { controller, callId };
    void work(String(args.request), callId, controller).catch((error: unknown) => {
      failure ??= error;
    });
    return answer('Handed off.', 'SILENT');
  };

  const socket = {
    readyState: 0,
    onopen: null as ((event: unknown) => void) | null,
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onerror: null,
    onclose: null as ((event: { code: number }) => void) | null,
    send(data: unknown): void {
      const frame = JSON.parse(String(data)) as { setup?: unknown };
      if (frame.setup) {
        queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) }));
        return;
      }
      tap.fromProduct(frame);
      models.receive(frame);
    },
    close(): void {
      socket.readyState = 3;
    }
  };

  let voice: VoiceControllerType | undefined;
  let noise: Clip | undefined;
  return {
    name: 'node',
    page,
    async open(url) {
      await page.open(url);
    },
    async visit(url) {
      await page.open(url);
    },
    async startVoice() {
      models.connect(frame => {
        tap.fromModel(frame);
        socket.onmessage?.({ data: JSON.stringify(frame) });
      });
      voice = new VoiceController({
        ...mic.deps,
        now: clock.now,
        queryMicPermission: async () => 'granted',
        webSocketFactory: () => {
          queueMicrotask(() => {
            socket.readyState = 1;
            socket.onopen?.({});
          });
          return socket;
        },
        chrome: {
          runtime: {
            sendMessage: async message => {
              const { action, payload } = message as { action: string; payload: never };
              if (action === 'startVoice') {
                return {
                  success: true,
                  data: {
                    sessionId: SESSION,
                    provider: 'aistudio',
                    wsUrl: 'ws://in-memory',
                    model: 'fake-live',
                    settings: { idleTimeoutSeconds: 600 },
                    voiceDeclarations: [],
                    systemInstruction: '',
                    customVocabulary: [],
                    usage: { usedSeconds: 0 }
                  }
                };
              }
              return action === 'voiceDispatchTool' ? { success: true, data: await voiceTool(payload) } : { success: true };
            }
          }
        }
      });
      const started = await voice.startLiveSession();
      if (!started.ok) {
        throw new Error(`the voice session did not start: ${JSON.stringify(started)}`);
      }
      toProduct = event => voice?.handleRuntimeEvent(event);
    },
    load: clip => mic.load(noise ? filledUp(clip, noise) : clip),
    background(sound) {
      noise = sound;
      return mic.background(sound);
    },
    play: clipId => mic.play(clipId),
    async readPage(expression) {
      return page.state(expression);
    },
    tick() {
      if (failure !== undefined) {
        throw failure;
      }
      tap.tick();
    },
    async close() {
      running?.controller.abort();
      playback += 1;
      await voice?.dispose();
      await page.close();
    }
  };
}

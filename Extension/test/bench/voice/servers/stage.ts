// Voice bench: everything of a run that lives outside the product: the pages, the backend model behind its gate, the
// voice behind the live endpoint, and the watchers that write the event log. The same for a fake and a paid run, and for
// every platform; only an adapter is missing.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type RelayServer, type ReplySource, startRelayServer } from '../../harness/relay-server';
import type { VoiceAdapter } from '../core/adapter';
import type { Clip } from '../core/audio';
import type { Clock } from '../core/clock';
import { createEventLog, type EventLog, ofType } from '../core/events';
import { createLiveTap, type LiveTap, type TapOptions } from '../core/live-tap';
import type { NoiseRecording } from '../core/noise';
import { type RunResult, runVariant, specOf } from '../core/run';
import type { Task, Variant } from '../core/task';
import { createRecorder, type Recorder, writeRecording } from '../diagnose/recorder';
import { type Site, startSite } from '../sites/site';
import { type GatedBackend, gateBackend, matchRuns } from './backend-gate';
import { type FrameWatcher, type LiveEndpoint, type LiveUpstream, startLiveEndpoint } from './live-endpoint';

export interface Stage {
  readonly task: Task;
  readonly variant: Variant;
  readonly clock: Clock;
  readonly log: EventLog;
  readonly tap: LiveTap;
  readonly site: Site;
  readonly relay: RelayServer;
  readonly endpoint: LiveEndpoint;
  readonly backend: GatedBackend;
  readonly recorder: Recorder;
  /** What the product has asked to have read aloud, piece by piece. */
  readonly readAloud: readonly string[];
  /** What went wrong inside the page tools of the backend agent, as the agent was told. */
  readonly toolErrors: readonly string[];
  /** An adapter sets this: resolves once the page has been read again. See `source` below. */
  whenPageRead: () => Promise<void>;
  close(): Promise<void>;
}

export interface StageOptions {
  readonly task: Task;
  readonly variant: Variant;
  readonly clock: Clock;
  /** Both get what they need to know about the run. */
  readonly voice: (run: { readonly origin: string; readonly runOf: (request: unknown) => string | undefined }) => () => LiveUpstream;
  readonly backend: (run: { readonly log: EventLog }) => ReplySource;
  readonly watchers?: readonly FrameWatcher[];
  readonly onHopeless?: (message: string) => void;
  /** For a product that reports its own playback: its adapter reads the sound there and not off the wire. */
  readonly tap?: (options: TapOptions) => LiveTap;
  /** For a product that does not begin a new conversation with each hand-off. Default: matchRuns. */
  readonly runOf?: typeof matchRuns;
}

interface ResultBlock {
  readonly type?: string;
  readonly tool_use_id?: string;
  readonly is_error?: boolean;
  readonly content?: unknown;
}

function failedTools(request: unknown): readonly (readonly [string, string])[] {
  const messages = (request as { messages?: { content?: unknown }[] } | null)?.messages ?? [];
  return messages
    .flatMap(message => (Array.isArray(message.content) ? (message.content as ResultBlock[]) : []))
    .filter(block => block.type === 'tool_result' && block.is_error)
    .map(block => [
      block.tool_use_id ?? '',
      (typeof block.content === 'string' ? block.content : JSON.stringify(block.content)).slice(0, 300)
    ]);
}

export async function startStage(options: StageOptions): Promise<Stage> {
  const { task, variant, clock } = options;
  const log = createEventLog(specOf(task, variant).id, clock.now);
  const runOf = (options.runOf ?? matchRuns)(log);
  const tap = (options.tap ?? createLiveTap)({ log, clock, about: variant.about });
  const recorder = createRecorder(clock);
  const readAloud: string[] = [];
  const toolErrors = new Map<string, string>();
  const relayDir = mkdtempSync(join(tmpdir(), 'wk-voice-relay-'));
  const undo: (() => Promise<unknown> | unknown)[] = [() => rmSync(relayDir, { recursive: true, force: true })];
  const close = async (): Promise<void> => {
    for (const step of undo.splice(0).reverse()) {
      await step();
    }
  };

  try {
    const site = await startSite();
    undo.push(() => site.close());
    const backend = gateBackend(options.backend({ log }), { log, hold: variant.hold?.reply, agentRunOf: runOf });
    const source: ReplySource = {
      async next(n, request, dir, signal) {
        for (const [id, message] of failedTools(request)) {
          toolErrors.set(id, message);
        }
        // This request closes the action before it in the log. What the action did to the page has to be seen first, or
        // nobody could tell whose change it was.
        await stage.whenPageRead();
        return backend.source.next(n, request, dir, signal);
      }
    };
    const relay = await startRelayServer(relayDir, 0, source);
    undo.push(() => relay.close());
    const endpoint = await startLiveEndpoint({
      log,
      watchers: [tap, recorder, ...(options.watchers ?? [])],
      upstream: options.voice({ origin: site.origin, runOf }),
      onReadAloud: text => readAloud.push(text),
      ...(options.onHopeless ? { onHopeless: options.onHopeless } : {})
    });
    undo.push(() => endpoint.close());
    const stage: Stage = {
      task,
      variant,
      clock,
      log,
      tap,
      site,
      relay,
      endpoint,
      backend,
      recorder,
      readAloud,
      get toolErrors() {
        return [...toolErrors.values()];
      },
      whenPageRead: async () => undefined,
      close
    };
    return stage;
  } catch (error) {
    await close();
    throw error;
  }
}

export interface PlayOptions {
  readonly clip: (id: string) => Clip | Promise<Clip>;
  /** A real recording for the noisy variants, in place of the noise that the bench makes. */
  readonly noise?: NoiseRecording;
  readonly settleMs?: number;
  readonly abort?: () => string | undefined;
}

export function playOnStage(stage: Stage, adapter: VoiceAdapter, options: PlayOptions): Promise<RunResult> {
  const { task, variant, log, clock, backend, site } = stage;
  // An absolute address stays as it is: a task may start on a site that the adapter answers itself.
  return runVariant(task, variant, { adapter, log, clock, backend, url: path => new URL(path, site.origin).href, ...options });
}

/** The sound of a finished run, next to its log. */
export function saveSound(stage: Stage, logPath: string): void {
  const [from, to] = [ofType(stage.log.events, 'run_start')[0]?.t, ofType(stage.log.events, 'run_end')[0]?.t];
  if (from !== undefined && to !== undefined) {
    writeRecording(logPath, stage.recorder.recording(from, to));
  }
}

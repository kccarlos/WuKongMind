// Voice bench: what a platform has to provide. Tasks, pages, clips, triggers, the event log and the grading rules exist
// once and import nothing from a platform; everything about Chrome or a phone sits behind this interface.
//
// Four jobs: put sound in, open a page, read the page, and record what the product said and did (into `log`). Every call
// is asynchronous and carries only plain data, so an adapter may talk to a device over a wire.
import type { Clip } from './audio';
import type { Clock } from './clock';
import type { EventLog, PageState } from './events';

export interface AdapterContext {
  readonly clock: Clock;
  /** Where the adapter records what the product said and did. The runner writes the user's side and the page's. */
  readonly log: EventLog;
}

export interface VoiceAdapter {
  readonly name: string;
  /** Opens the page in the product's browser, from a clean state: no history, no saved scripts, no earlier session. */
  open(url: string): Promise<void>;
  /** Loads an address in the same tab, as the user would. Keeps everything the product has saved. */
  visit(url: string): Promise<void>;
  /** Starts a voice session on that page. Resolves when the product is listening. */
  startVoice(): Promise<void>;
  /** Makes a clip ready, so that playing it later takes no time. */
  load(clip: Clip): Promise<void>;
  /** From now on this sound is on the line whenever no clip is playing, in a loop: the noise of the place the user is in. */
  background(sound: Clip): Promise<void>;
  /** Plays a loaded clip into the product's microphone, in real time. Resolves when it has ended. */
  play(clipId: string): Promise<void>;
  /** Evaluates a read-only JavaScript expression in the page's own world and returns its value. */
  readPage(expression: string): Promise<PageState>;
  /** Called at every tick of the runner, for adapters that have to work off a queue. */
  tick?(): void;
  close(): Promise<void>;
}

/** The backend model behind a gate. Both platforms talk to the same local relay, so this is not part of an adapter. */
export interface HeldBackend {
  /** True while a finished reply is being held back. */
  holding(): boolean;
  /** Requests that have no reply yet, a held one included. */
  open(): number;
  release(): boolean;
}

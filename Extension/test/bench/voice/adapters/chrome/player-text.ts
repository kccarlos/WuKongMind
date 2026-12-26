// Voice bench: writes the sound probe's marks to the event log, and finds out what the read-aloud player is reading. The
// page plays samples and does not know their text; the live endpoint made them and does.
import { type EventLog, ofType } from '../../core/events';
import type { SoundMark } from './sound-probe';

/** A long text is made in several pieces, one shortly after the other. Wait for them before writing down the start. */
const MORE_PIECES_MS = 500;

export interface PlayerTextOptions {
  readonly log: EventLog;
  /** Every piece the product has had made so far. */
  readonly pieces: () => readonly string[];
  readonly schedule: (run: () => void, ms: number) => void;
}

export function createPlayerText({ log, pieces, schedule }: PlayerTextOptions): { log(mark: SoundMark): void } {
  let used = 0;
  let held: SoundMark[] | undefined;

  const emit = ({ at, ...sound }: SoundMark): void => log.emit('sound', { ...sound, measured: true }, { at });
  const writeStart = (start: SoundMark): void => {
    const text = pieces().slice(used).join(' ');
    // Played again from the start: the same pieces, nothing new was made.
    const before = ofType(log.events, 'sound').findLast(e => e.data.channel === 'player' && e.data.text)?.data.text;
    used = pieces().length;
    emit({ ...start, ...(text || before ? { text: text || before } : {}) });
  };

  return {
    log(mark) {
      if (mark.channel === 'voice' || (mark.text && !held)) {
        emit(mark);
      } else if (held) {
        held.push(mark);
      } else if (mark.playing) {
        held = [];
        schedule(() => {
          const later = held ?? [];
          held = undefined;
          writeStart(mark);
          later.forEach(emit);
        }, MORE_PIECES_MS);
      } else {
        emit(mark);
      }
    }
  };
}

// Voice bench: the timeline as Chrome JSON trace events, for looking at a run in a trace viewer. Perfetto's UI and its
// trace processor read this format (perfetto.dev/docs/getting-started/other-formats). One process per run, one thread
// per lane. Nothing leaves this machine: this only writes a file.
import type { Lane, Row, Timeline } from './timeline';
import { LANES } from './timeline';

interface Common {
  readonly name: string;
  readonly pid: number;
  readonly tid: number;
  readonly args: Readonly<Record<string, unknown>>;
}
export type TraceEvent =
  | (Common & { readonly ph: 'M' })
  | (Common & { readonly ph: 'X'; readonly cat: string; readonly ts: number; readonly dur: number })
  | (Common & { readonly ph: 'i'; readonly cat: string; readonly ts: number; readonly s: 't' });

export interface ChromeTrace {
  readonly displayTimeUnit: 'ms';
  readonly traceEvents: readonly TraceEvent[];
}

const PID = 1;
const micros = (ms: number): number => Math.round(ms * 1000);

interface Slice {
  readonly at: number;
  readonly until: number;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/**
 * Slices of one thread have to nest, so what overlaps without nesting gets a further thread. That happens when a
 * stopped hand-off still waits for a reply while the next one works.
 */
function threads(slices: readonly Slice[]): Slice[][] {
  const lines: Slice[][] = [[]];
  for (const slice of [...slices].sort((a, b) => a.at - b.at || b.until - a.until)) {
    const fits = (line: readonly Slice[]): boolean =>
      line.every(other => other.until <= slice.at || (other.at <= slice.at && other.until >= slice.until));
    const line = lines.find(fits);
    if (line) {
      line.push(slice);
    } else {
      lines.push([slice]);
    }
  }
  return lines;
}

export function toChromeTrace(timeline: Timeline): ChromeTrace {
  const traceEvents: TraceEvent[] = [{ ph: 'M', name: 'process_name', pid: PID, tid: 0, args: { name: timeline.runId } }];
  let tid = 0;
  const addThread = (name: string): number => {
    tid += 1;
    traceEvents.push(
      { ph: 'M', name: 'thread_name', pid: PID, tid, args: { name } },
      { ph: 'M', name: 'thread_sort_index', pid: PID, tid, args: { sort_index: tid } }
    );
    return tid;
  };
  const add = (cat: string, slices: readonly Slice[], points: readonly Row[]): void => {
    if (slices.length + points.length === 0) {
      return;
    }
    threads(slices).forEach((line, i) => {
      const thread = addThread(i === 0 ? cat : `${cat} (${i + 1})`);
      for (const { at, until, name, args } of line) {
        traceEvents.push({ ph: 'X', cat, name, pid: PID, tid: thread, ts: micros(at), dur: micros(until) - micros(at), args });
      }
      for (const row of i === 0 ? points : []) {
        traceEvents.push({
          ph: 'i',
          s: 't',
          cat,
          name: row.text,
          pid: PID,
          tid: thread,
          ts: micros(row.at),
          args: row.word ? { user_is: row.word } : {}
        });
      }
    });
  };

  const inLane = (lane: Lane): Row[] => timeline.rows.filter(row => row.lane === lane);
  const sliceOf = (row: Row): Slice => ({
    at: row.at,
    until: row.until ?? row.at,
    name: row.text,
    args: row.word ? { user_is: row.word } : {}
  });
  for (const lane of LANES) {
    const rows = inLane(lane);
    add(
      lane,
      rows.filter(row => row.until !== undefined).map(sliceOf),
      rows.filter(row => row.until === undefined)
    );
    if (lane === 'user') {
      const tones = new Set(timeline.toneClips);
      add(
        'user words',
        timeline.words.map(word => ({
          at: word.start,
          until: word.end,
          name: word.text,
          args: {
            clip: word.clipId,
            number: word.index + 1,
            ...(tones.has(word.clipId.replace(/#\d+$/, '')) ? { note: 'a tone, not a word' } : {})
          }
        })),
        []
      );
    }
  }
  return { displayTimeUnit: 'ms', traceEvents };
}

// Voice bench: "listening" for a reader without ears. Takes one WAV, or the user's and the voice's line of a run, and
// gives text, numbers and a picture. Free, local, no model. What it cannot do is said in its own output.
import type { NoiseFacts } from '../core/noise';
import type { WordTime } from '../core/words';
import { drawSound, type Mark } from './picture';
import { levelBetween, type Line, measure, measureTurns, type SoundReport, type Span } from './sound';

export interface HeardWord extends WordTime {
  readonly clipId?: string;
}

export interface ListenInput {
  /** One line: any recording. Two: the user first, then the voice, on the same clock. */
  readonly lines: readonly [NamedLine] | readonly [NamedLine, NamedLine];
  /** Words of the first line, in ms on its clock, and where they come from. */
  readonly words?: { readonly list: readonly HeardWord[]; readonly source: string };
  /** The first line is noisy on purpose: how the log describes it, and when the user spoke, in ms on the line's clock. */
  readonly noise?: { readonly facts: NoiseFacts; readonly clips: readonly Span[] };
  /** Things from the event log worth a mark in the picture. */
  readonly events?: readonly { readonly at: number; readonly text: string }[];
  /** Only this part, in ms, for the picture; by default up to a little after the last sound. The numbers are about all of it. */
  readonly from?: number;
  readonly to?: number;
}

export interface NamedLine extends Line {
  readonly name: string;
}

export interface ListenResult {
  readonly text: string;
  /** What was found, in a few words each: for the tool log. */
  readonly findings: readonly string[];
  /** The picture, as a PNG. */
  readonly draw: () => Uint8Array;
}

const level = (db: number | undefined): string => (db === undefined ? 'zero' : `${db.toFixed(0)}`);
const ms = (value: number): string => String(Math.round(value));
const spanText = ({ start, end }: Span): string => `${ms(start)}-${ms(end)}`;
const overlaps = (a: Span, b: Span): boolean => a.start < b.end && b.start < a.end;
/** "-13 zero zero zero" as "-13 zero x3". */
const shortened = (items: readonly string[]): string =>
  items
    .flatMap((item, i) => (item === items[i - 1] ? [] : [{ item, times: items.slice(i).findIndex(other => other !== item) }]))
    .map(({ item, times }, i, all) => {
      const count = times < 0 ? items.length - all.slice(0, i).reduce((sum, group) => sum + group.times, 0) : times;
      return count > 1 ? `${item} x${count}` : item;
    })
    .join(' ');
const MOST = 12;
const some = (items: readonly string[]): string =>
  items.length > MOST ? `${items.slice(0, MOST).join(', ')} and ${items.length - MOST} more` : items.join(', ');

/** "at word 3 "去"" for a moment or a stretch, when words are known. */
function wordsAt(span: Span, words: readonly HeardWord[]): string {
  const hit = words.flatMap((word, i) =>
    overlaps(word, { start: span.start, end: Math.max(span.end, span.start + 1) }) ? [`${i + 1} "${word.text}"`] : []
  );
  return hit.length > 0 ? ` (word ${hit.length > 3 ? `${hit[0]} to ${hit.at(-1)}` : hit.join(', ')})` : '';
}

/** One line about the noise of a run, the same in `listen` and in the timeline. */
export const noiseText = ({ sound, snrDb, speechDb, noiseDb, sha256 }: NoiseFacts): string =>
  `${sound}${sha256 ? ` (file ${sha256.slice(0, 12)})` : ''}, ${snrDb} dB between speech and noise (speech ${speechDb} dBFS, noise ${noiseDb} dBFS)`;

function aboutLine(
  name: string,
  report: SoundReport,
  words: readonly HeardWord[],
  noise?: NoiseFacts
): { readonly lines: string[]; readonly findings: string[] } {
  const place = (span: Span): string => `${spanText(span)}${wordsAt(span, words)}`;
  const { clipping, noisy, clicks, levelJumps, pauses, sounding, inNoise } = report;
  const hidden = (inNoise?.clips ?? []).filter(({ clip }) => !sounding.some(span => overlaps(span, clip))).map(({ clip }) => place(clip));
  const above = (inNoise?.clips ?? []).flatMap(({ clip, db }) =>
    db === undefined ? [] : [`${db < 0 ? 'less than 0' : db.toFixed(0)} dB for ${spanText(clip)}`]
  );
  const dead = inNoise?.dead ?? [];
  const findings = [
    ...(sounding.length === 0 && !inNoise ? [`${name}: no sound at all`] : []),
    ...(hidden.length > 0 ? [`${name}: nothing rises above the noise in the clip at ${some(hidden)}`] : []),
    ...(dead.length > 0
      ? [`${name}: exactly zero at ${some(dead.map(place))}, but the noise never stops: sound was lost or came late`]
      : []),
    ...(clipping.count > 0 ? [`${name}: clipped at ${some(clipping.places.map(place))}`] : []),
    ...(noisy.length > 0 ? [`${name}: noise instead of voice at ${some(noisy.map(place))}`] : []),
    ...(clicks.length > 0 ? [`${name}: clicks at ${some(clicks.map(at => place({ start: at, end: at })))}`] : []),
    ...(levelJumps.length > 0
      ? [`${name}: level jumps at ${some(levelJumps.map(jump => `${ms(jump.at)} (${jump.db.toFixed(0)} dB)`))}`]
      : []),
    ...(Math.abs(report.dcOffset) > 0.01 ? [`${name}: DC offset ${report.dcOffset.toFixed(3)}`] : [])
  ];
  const { windowMs, db } = report.loudness;
  return {
    findings,
    lines: [
      `${name.toUpperCase()}  ${(report.ms / 1000).toFixed(3)} s at ${report.sampleRate} Hz${noise ? ', IN NOISE ON PURPOSE' : ''}`,
      ...(noise ? [`  the noise      ${noiseText(noise)}, as the log says`] : []),
      `  level          peak ${level(report.peakDb)} dBFS, average ${level(report.rmsDb)} dBFS, DC offset ${report.dcOffset.toFixed(4)}`,
      `  noise floor    ${
        report.noiseFloorDb !== undefined
          ? `about ${level(report.noiseFloorDb)} dBFS${inNoise ? ', measured where nobody speaks' : ''}`
          : report.zeroShare > 0.05
            ? 'none: the quiet parts are exactly zero (made or muted sound, not a room)'
            : 'cannot tell: nothing is clearly quieter than the rest'
      }`,
      `  loudness       dBFS per ${windowMs} ms from 0: ${shortened(db.map(level))}`,
      `  ${inNoise ? 'speech (ms)   ' : 'sound (ms)    '} ${some(sounding.map(place)) || 'none'}${inNoise ? ', as far as it is louder than the noise' : ''}`,
      ...(inNoise ? [`  over the noise ${some(above) || 'nothing'}`] : []),
      `  pauses (ms)    ${some(pauses.map(span => `${spanText(span)} = ${ms(span.end - span.start)}`)) || 'none of 200 ms or more'}`,
      `  clipping       ${clipping.count > 0 ? `${clipping.count} flat tops at ${level(clipping.levelDb)} dBFS, at ${some(clipping.places.map(place))}` : 'none'}`,
      `  ${inNoise ? 'hiss for voice' : 'noise         '} ${noisy.length > 0 ? `no voice or tone in it, at ${some(noisy.map(place))}` : 'none of 100 ms or more'}`,
      `  clicks         ${clicks.length > 0 ? some(clicks.map(at => place({ start: at, end: at }))) : 'none'}`,
      `  level jumps    ${levelJumps.length > 0 ? some(levelJumps.map(jump => `${jump.db > 0 ? '+' : ''}${jump.db.toFixed(0)} dB at ${ms(jump.at)}`)) : 'none of 15 dB or more'}`
    ]
  };
}

/** Words that should be in the sound, checked against it. */
function aboutWords(
  line: Line,
  report: SoundReport,
  { list, source }: NonNullable<ListenInput['words']>
): { lines: string[]; findings: string[] } {
  const rows = list.map((word, i) => {
    const loudness = levelBetween(line, word);
    const judged = levelBetween(report.judged, word);
    const isSilent = judged === undefined || judged < (report.inNoise?.hidesBelowDb ?? report.thresholdDb);
    const flags = [
      ...(isSilent ? [report.inNoise ? 'NOT LOUDER THAN THE NOISE' : 'NO SOUND HERE'] : []),
      ...(report.noisy.some(span => overlaps(span, word)) ? ['noise'] : []),
      ...(report.clipping.places.some(span => overlaps(span, word)) ? ['clipped'] : [])
    ];
    return {
      flags,
      isSilent,
      name: `${i + 1} "${word.text}"`,
      text: `  ${String(i + 1).padStart(3)}  ${spanText(word).padEnd(13)} ${level(loudness).padStart(5)}  ${word.clipId ? `${word.clipId}: ` : ''}"${word.text}"${flags.length > 0 ? `  <- ${flags.join(', ')}` : ''}`
    };
  });
  const silent = some(rows.filter(row => row.isSilent).map(row => row.name));
  return {
    lines: [`WORDS (${source}): number, ms, dBFS, word`, ...rows.map(row => row.text)],
    findings:
      silent === ''
        ? []
        : [
            report.inNoise
              ? `these words do not rise above the noise: ${silent}. Too soft for this noise, or cut off: the clean clip tells`
              : `no sound where these words should be: ${silent}`
          ]
  };
}

function aboutTurns(user: SoundReport, voice: SoundReport): { lines: string[]; findings: string[] } {
  const { turns, together } = measureTurns(user, voice);
  const lines = turns.map(({ user: span, talkedOver, answerAfter }) => {
    const parts = [
      ...(talkedOver
        ? [
            `the voice was talking and went on for ${ms(talkedOver.afterStart)} ms after the user had begun (${ms(talkedOver.afterEnd)} ms after they had finished)`
          ]
        : []),
      answerAfter === undefined
        ? 'no new sound of the voice before the user speaks again'
        : `the voice begins ${ms(answerAfter)} ms after the user's last sound`
    ];
    return `  user ${spanText(span)}: ${parts.join('; ')}`;
  });
  return {
    lines: [
      'BOTH LINES (ms)',
      ...lines,
      `  both at once: ${some(together.map(span => `${spanText(span)} = ${ms(span.end - span.start)}`)) || 'never'}`
    ],
    findings: turns
      .filter(turn => (turn.talkedOver?.afterStart ?? 0) >= 500)
      .map(turn => `the voice talked on for ${ms(turn.talkedOver?.afterStart ?? 0)} ms after the user cut in at ${ms(turn.user.start)}`)
  };
}

const letterOf = (i: number): string => (i < 26 ? String.fromCharCode(65 + i) : `${letterOf(Math.floor(i / 26) - 1)}${letterOf(i % 26)}`);

export function listen({ lines, words, noise, events = [], from, to }: ListenInput): ListenResult {
  const [user, voice] = lines;
  const report = measure(user, noise?.clips);
  const other = voice ? measure(voice) : undefined;
  const list = words?.list ?? [];
  const sections = [
    aboutLine(user.name, report, list, noise?.facts),
    ...(voice && other ? [aboutLine(voice.name, other, []), aboutTurns(report, other)] : []),
    ...(words && list.length > 0 ? [aboutWords(user, report, words)] : [])
  ];
  const marks: Mark[] = [
    ...list.map((word, i): Mark => ({ at: word.start, label: String(i + 1), kind: 'word' })),
    ...events.map((event, i): Mark => ({ at: event.at, label: letterOf(i), kind: 'event' }))
  ];
  const findings = sections.flatMap(section => section.findings);
  const lastSound = Math.max(
    ...[report, ...(other ? [other] : [])].flatMap(({ sounding }) => sounding.map(span => span.end)),
    ...marks.map(mark => mark.at)
  );
  const end = to ?? (Number.isFinite(lastSound) ? Math.min(report.ms, lastSound + 300) : report.ms);
  const text = [
    findings.length > 0 ? 'FOUND' : `FOUND nothing wrong with the sound itself${noise ? '; the noise is there on purpose' : ''}`,
    ...findings.map(finding => `  - ${finding}`),
    '',
    ...sections.flatMap(section => [...section.lines, '']),
    ...(list.length === 0
      ? [
          'WORDS: UNKNOWN. No word times were given and no speech recogniser is set (--transcriber), so nothing here says what was said.',
          ''
        ]
      : []),
    ...(events.length > 0
      ? [
          'MARKS in the picture (words are numbered as above)',
          ...events.map((event, i) => `  ${letterOf(i).padEnd(2)} ${ms(event.at).padStart(7)}  ${event.text}`),
          ''
        ]
      : []),
    'This is arithmetic on samples. It cannot tell how a voice sounds to a person, or what a model understood.'
  ].join('\n');
  return {
    text: `${text}\n`,
    findings,
    draw: () =>
      drawSound({
        lines: [
          { ...user, color: 'user', damaged: [...report.clipping.places, ...report.noisy] },
          ...(voice && other ? [{ ...voice, color: 'voice' as const, damaged: [...other.clipping.places, ...other.noisy] }] : [])
        ],
        marks,
        to: end,
        ...(from === undefined ? {} : { from })
      })
  };
}

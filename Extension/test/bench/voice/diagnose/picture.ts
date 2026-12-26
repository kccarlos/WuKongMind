// Voice bench: draws sound as a PNG, with nothing but Node's zlib. Per line a waveform and a spectrogram (0 to 8 kHz,
// darker is louder), one time axis below, and numbered marks across everything. The tiny font has no Chinese, so words
// are marked by number; the text report says which number is which word.
import { deflateSync } from 'node:zlib';
import type { Line, Span } from './sound';
import { spectrumAt } from './spectrum';

export interface PictureLine extends Line {
  readonly name: string;
  readonly color: 'user' | 'voice';
  /** Drawn in red on the waveform. */
  readonly damaged?: readonly Span[];
}

export interface Mark {
  /** ms on the same clock as the lines. */
  readonly at: number;
  /** Short: a number or a letter. */
  readonly label: string;
  readonly kind: 'word' | 'event';
}

export interface PictureOptions {
  readonly lines: readonly PictureLine[];
  readonly marks?: readonly Mark[];
  readonly from?: number;
  readonly to?: number;
  readonly width?: number;
}

type Rgb = readonly [number, number, number];
const INK = { paper: 0, text: 1, soft: 2, grid: 3, user: 4, voice: 5, damaged: 6, event: 7 } as const;
const COLORS: readonly Rgb[] = [
  [255, 255, 255],
  [25, 25, 25],
  [102, 102, 102],
  [226, 226, 226],
  [37, 125, 224],
  [244, 114, 48],
  [220, 60, 61],
  [25, 25, 25]
];
/** One hue from paper to dark blue. */
const RAMP_START = 8;
const RAMP_STEPS = 248;
const RAMP: readonly Rgb[] = Array.from({ length: RAMP_STEPS }, (_, i) => {
  const x = i / (RAMP_STEPS - 1);
  const [paper, middle, dark] = [
    [255, 255, 255],
    [84, 152, 228],
    [8, 32, 78]
  ] as const;
  const [a, b, share] = x < 0.5 ? [paper, middle, x * 2] : [middle, dark, x * 2 - 1];
  return [0, 1, 2].map(c => Math.round((a[c] ?? 0) + ((b[c] ?? 0) - (a[c] ?? 0)) * share)) as unknown as Rgb;
});

/** 5 x 7 dots, one byte per column, lowest bit on top. */
const FONT: Readonly<Record<string, string>> = {
  ' ': '0000000000',
  '%': '2313086462',
  '(': '001c224100',
  ')': '0041221c00',
  '+': '08083e0808',
  '-': '0808080808',
  '.': '0060600000',
  '/': '2010080402',
  ':': '0036360000',
  '0': '3e5149453e',
  '1': '00427f4000',
  '2': '4261514946',
  '3': '2141454b31',
  '4': '1814127f10',
  '5': '2745454539',
  '6': '3c4a494930',
  '7': '0171090503',
  '8': '3649494936',
  '9': '064949291e',
  A: '7e1111117e',
  B: '7f49494936',
  C: '3e41414122',
  D: '7f4141221c',
  E: '7f49494941',
  F: '7f09090901',
  G: '3e4149497a',
  H: '7f0808087f',
  I: '00417f4100',
  J: '2040413f01',
  K: '7f08142241',
  L: '7f40404040',
  M: '7f020c027f',
  N: '7f0408107f',
  O: '3e4141413e',
  P: '7f09090906',
  Q: '3e4151215e',
  R: '7f09192946',
  S: '4649494931',
  T: '01017f0101',
  U: '3f4040403f',
  V: '1f2040201f',
  W: '3f4038403f',
  X: '6314081463',
  Y: '0708700807',
  Z: '6151494543'
};
const LETTER_WIDTH = 6;

class Canvas {
  readonly pixels: Uint8Array;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8Array(width * height);
  }
  dot(x: number, y: number, color: number): void {
    if (x >= 0 && x < this.width && y >= 0 && y < this.height) {
      this.pixels[Math.round(y) * this.width + Math.round(x)] = color;
    }
  }
  box(x: number, y: number, width: number, height: number, color: number): void {
    for (let row = y; row < y + height; row += 1) {
      for (let column = x; column < x + width; column += 1) {
        this.dot(column, row, color);
      }
    }
  }
  write(text: string, x: number, y: number, color: number): void {
    [...text.toUpperCase()].forEach((letter, i) => {
      const columns = Buffer.from(FONT[letter] ?? '7f4141417f', 'hex');
      columns.forEach((bits, column) => {
        for (let row = 0; row < 7; row += 1) {
          if ((bits >> row) & 1) {
            this.dot(x + i * LETTER_WIDTH + column, y + row, color);
          }
        }
      });
    });
  }
}

const crcOf = (bytes: Uint8Array): number => {
  let crc = 0xff_ff_ff_ff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xed_b8_83_20 : crc >>> 1;
    }
  }
  return (crc ^ 0xff_ff_ff_ff) >>> 0;
};

/** An 8-bit palette PNG. */
function encodePng({ pixels, width, height }: Canvas): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const [length, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crcOf(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 3, 0, 0, 0], 8);
  const rows = Buffer.alloc((width + 1) * height); // each row begins with its filter, 0 = none
  for (let y = 0; y < height; y += 1) {
    rows.set(pixels.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('PLTE', Uint8Array.from([...COLORS, ...RAMP].flat())),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', new Uint8Array())
  ]);
}

const LEFT = 52;
const RIGHT = 12;
const MARKS = 24;
const WAVE = 90;
const SPECTRUM = 120;
const TITLE = 14;
const GAP = 8;
const AXIS = 22;
const TOP_HZ = 8_000;
const QUIET_DB = -90;
const LOUD_DB = -20;

/** A round step that gives at most ten ticks. */
const tickStep = (ms: number): number =>
  [20, 50, 100, 200, 500, 1_000, 2_000, 5_000, 10_000, 20_000].find(step => ms / step <= 10) ?? 60_000;

export function drawSound({ lines, marks = [], from = 0, to, width = 1_200 }: PictureOptions): Uint8Array {
  const end = to ?? Math.max(...lines.map(line => (line.samples.length * 1000) / line.sampleRate));
  const plot = width - LEFT - RIGHT;
  const perLine = TITLE + WAVE + GAP + SPECTRUM + GAP;
  const canvas = new Canvas(width, MARKS + perLine * lines.length + AXIS);
  const bottom = canvas.height - AXIS;
  const msAt = (x: number): number => from + ((x + 0.5) * (end - from)) / plot;
  const xAt = (ms: number): number => LEFT + Math.round(((ms - from) * plot) / (end - from));
  const step = tickStep(end - from);
  const ticks = Array.from({ length: Math.floor((end - from) / step) + 1 }, (_, i) => Math.ceil(from / step) * step + i * step).filter(
    ms => ms <= end
  );

  lines.forEach((line, index) => {
    const { samples, sampleRate, name, color, damaged = [] } = line;
    const waveTop = MARKS + index * perLine + TITLE;
    const middle = waveTop + WAVE / 2;
    const spectrumTop = waveTop + WAVE + GAP;
    canvas.write(name, LEFT + 5, waveTop - 11, INK.text);
    for (const ms of ticks) {
      canvas.box(xAt(ms), waveTop, 1, WAVE, INK.grid);
    }
    canvas.box(LEFT, middle, plot, 1, INK.grid);
    for (const [label, y] of [
      ['0 dB', waveTop],
      ['silent', middle - 3],
      ['0 dB', waveTop + WAVE - 7]
    ] as const) {
      canvas.write(label, LEFT - 6 - label.length * LETTER_WIDTH, y, INK.soft);
    }
    for (const [label, y] of [
      ['8 kHz', 0],
      ['4 kHz', SPECTRUM / 2 - 3],
      ['0', SPECTRUM - 7]
    ] as const) {
      canvas.write(label, LEFT - 6 - label.length * LETTER_WIDTH, spectrumTop + y, INK.soft);
    }
    for (let x = 0; x < plot; x += 1) {
      const [first, last] = [Math.floor((msAt(x - 0.5) * sampleRate) / 1000), Math.ceil((msAt(x + 0.5) * sampleRate) / 1000)];
      let [low, high] = [0, 0];
      for (let i = Math.max(0, first); i < Math.min(samples.length, last); i += 1) {
        low = Math.min(low, samples[i] ?? 0);
        high = Math.max(high, samples[i] ?? 0);
      }
      const isDamaged = damaged.some(span => span.start <= msAt(x + 0.5) && span.end >= msAt(x - 0.5));
      const y = Math.round(middle - (high / 32_768) * (WAVE / 2));
      canvas.box(LEFT + x, y, 1, Math.max(1, Math.round(middle - (low / 32_768) * (WAVE / 2)) - y), isDamaged ? INK.damaged : INK[color]);

      const { power, hzPerBin } = spectrumAt(line, msAt(x));
      for (let row = 0; row < SPECTRUM; row += 1) {
        const hz = ((SPECTRUM - row - 0.5) * TOP_HZ) / SPECTRUM;
        const level = 10 * Math.log10((power[Math.round(hz / hzPerBin)] ?? 0) + 1e-12);
        const share = Math.min(1, Math.max(0, (level - QUIET_DB) / (LOUD_DB - QUIET_DB)));
        canvas.dot(LEFT + x, spectrumTop + row, share === 0 ? INK.paper : RAMP_START + Math.round(share * (RAMP_STEPS - 1)));
      }
    }
    // A frame, so that silence reads as an empty plot and not as a missing one.
    for (const [top, height] of [
      [waveTop, WAVE],
      [spectrumTop, SPECTRUM]
    ] as const) {
      canvas.box(LEFT, top, plot, 1, INK.grid);
      canvas.box(LEFT, top + height - 1, plot, 1, INK.grid);
      canvas.box(LEFT, top, 1, height, INK.grid);
      canvas.box(LEFT + plot - 1, top, 1, height, INK.grid);
    }
  });

  // Two rows of labels: words above, events below.
  const free = { word: Number.NEGATIVE_INFINITY, event: Number.NEGATIVE_INFINITY };
  for (const { at, label, kind } of [...marks].filter(mark => mark.at >= from && mark.at <= end).sort((a, b) => a.at - b.at)) {
    const x = xAt(at);
    // Words are dotted and grey, events are solid and dark.
    for (let y = MARKS - 3; y < bottom; y += 1) {
      if (kind === 'event' || y % 4 < 2) {
        canvas.dot(x, y, kind === 'event' ? INK.event : INK.soft);
      }
    }
    const labelWidth = label.length * LETTER_WIDTH;
    const left = Math.min(width - labelWidth, Math.max(0, x - Math.floor(labelWidth / 2)));
    if (left > free[kind]) {
      canvas.write(label, left, kind === 'word' ? 2 : 13, kind === 'event' ? INK.text : INK.soft);
      free[kind] = left + labelWidth;
    }
  }
  for (const ms of ticks) {
    const label = step < 1_000 ? (ms / 1000).toFixed(step < 100 ? 2 : 1) : String(ms / 1000);
    canvas.box(xAt(ms), bottom - GAP + 2, 1, 5, INK.soft);
    canvas.write(
      label,
      Math.min(width - label.length * LETTER_WIDTH, xAt(ms) - Math.floor((label.length * LETTER_WIDTH) / 2)),
      bottom + 2,
      INK.soft
    );
  }
  canvas.write('seconds', LEFT, bottom + 13, INK.soft);
  return encodePng(canvas);
}

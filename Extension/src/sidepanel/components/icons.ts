// Crisp inline SVG stroke icons for WukongMind Side Panel (1.5px stroke, currentColor, aria-hidden).
// Strictly avoids <img src="brand/mark.svg"> below 40px and avoids sparkle emoji.

const SVG_NS = 'http://www.w3.org/2000/svg';

export type IconName =
  | 'page'
  | 'history'
  | 'plus'
  | 'settings'
  | 'more'
  | 'send'
  | 'stop'
  | 'mic'
  | 'micOff'
  | 'play'
  | 'pause'
  | 'close'
  | 'back'
  | 'copy'
  | 'check'
  | 'warning'
  | 'trash'
  | 'refresh'
  | 'flag'
  | 'wrench'
  | 'code'
  | 'export'
  | 'chevron'
  | 'external'
  | 'crosshair'
  | 'bookmark';

interface PathSpec {
  readonly d: string;
  readonly fill?: string;
}

const ICON_PATHS: Readonly<Record<IconName, readonly PathSpec[]>> = {
  crosshair: [
    { d: 'M12 6a6 6 0 1 0 0 12 6 6 0 0 0 0-12Z' },
    { d: 'M12 2.5v5' },
    { d: 'M12 16.5v5' },
    { d: 'M2.5 12h5' },
    { d: 'M16.5 12h5' }
  ],
  external: [{ d: 'M14 4.5h5.5V10' }, { d: 'M19.5 4.5 11 13' }, { d: 'M17.5 14v5a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1h5' }],
  page: [{ d: 'M5 3.5h8.5L18.5 8.5v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-16a1 1 0 0 1 1-1Z' }, { d: 'M13.5 3.5v5h5' }],
  plus: [{ d: 'M12 5v14' }, { d: 'M5 12h14' }],
  history: [{ d: 'M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 8.8' }, { d: 'M4.5 4.5v4.3h4.3' }, { d: 'M12 8.2v4.1l2.8 1.6' }],
  settings: [
    { d: 'M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z' },
    {
      d: 'M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3h.1a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1Z'
    }
  ],
  more: [{ d: 'M6 12h.01' }, { d: 'M12 12h.01' }, { d: 'M18 12h.01' }],
  send: [{ d: 'M12 18V6' }, { d: 'M6.5 11.5 12 6l5.5 5.5' }],
  stop: [{ d: 'M7.5 7.5h9v9h-9z', fill: 'currentColor' }],
  mic: [{ d: 'M12 4a3 3 0 0 0-3 3v4.5a3 3 0 0 0 6 0V7a3 3 0 0 0-3-3Z' }, { d: 'M6.5 11.5a5.5 5.5 0 0 0 11 0' }, { d: 'M12 17v3' }],
  micOff: [
    { d: 'M9 9v2.5a3 3 0 0 0 5.1 2.1' },
    { d: 'M15 11.5V7a3 3 0 0 0-5.4-1.8' },
    { d: 'M6.5 11.5a5.5 5.5 0 0 0 9.4 3.9' },
    { d: 'M12 17v3' },
    { d: 'M4 4l16 16' }
  ],
  play: [{ d: 'M8 6l10 6-10 6V6Z', fill: 'currentColor' }],
  pause: [{ d: 'M8 6v12' }, { d: 'M16 6v12' }],
  close: [{ d: 'M6 6l12 12' }, { d: 'M18 6 6 18' }],
  back: [{ d: 'M15 6l-6 6 6 6' }],
  copy: [{ d: 'M9 9h10v10H9z' }, { d: 'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1' }],
  check: [{ d: 'M5 12.5l4.5 4.5L19 7.5' }],
  warning: [{ d: 'M12 4 3.5 19h17L12 4Z' }, { d: 'M12 10v4' }, { d: 'M12 16.5h.01' }],
  trash: [{ d: 'M4.5 7h15' }, { d: 'M9.5 4.5h5' }, { d: 'M7 7l1 12.5a1 1 0 0 0 1 .9h6a1 1 0 0 0 1-.9L17 7' }],
  refresh: [{ d: 'M19 12a7 7 0 1 1-2-4.9L19 9' }, { d: 'M19 4.5V9h-4.5' }],
  flag: [{ d: 'M5.5 4v16' }, { d: 'M5.5 5h11l-2.2 4 2.2 4h-11' }],
  wrench: [{ d: 'M14.7 6.3a4 4 0 0 0-5.2 5.2L4.8 16.2a1.8 1.8 0 0 0 2.5 2.5l4.7-4.7a4 4 0 0 0 5.2-5.2l-2.3 2.3-2.5-2.5 2.3-2.3Z' }],
  code: [{ d: 'M8.5 8 4 12l4.5 4' }, { d: 'M15.5 8 20 12l-4.5 4' }, { d: 'M13.5 6.5 10.5 17.5' }],
  export: [{ d: 'M12 15V4.5' }, { d: 'M8 8.5 12 4.5l4 4' }, { d: 'M5 14.5v4a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-4' }],
  chevron: [{ d: 'M9 6l6 6-6 6' }],
  bookmark: [{ d: 'M7 4.5h10a.5.5 0 0 1 .5.5v14.5L12 16l-5.5 3.5V5a.5.5 0 0 1 .5-.5Z' }]
};

export function createIcon(name: IconName, doc: Document = document, size: number = 18): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', name === 'more' ? '2.4' : '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('wk-icon');

  const specs = ICON_PATHS[name];
  for (const spec of specs) {
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', spec.d);
    if (spec.fill) {
      path.setAttribute('fill', spec.fill);
    }
    svg.appendChild(path);
  }
  return svg;
}

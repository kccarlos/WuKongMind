// What a reader sees, as page code for a task's `state`: size of text, colours, contrast, what is on show. All of it is
// read from computed styles, so it does not matter how somebody got there: a style element, inline styles, a class, CSS
// zoom or an inverting filter.

/** Definitions to put at the start of a state expression, inside its function. */
export const PAGE_FACTS = `
const upFrom = element => { const chain = []; for (let node = element; node; node = node.parentElement) chain.push(node); return chain; };
// Read once for each reading of the page: a run asks for the facts many times a second.
const styles = new Map();
const styleOf = element => {
  if (!styles.has(element)) {
    const { fontSize, zoom, width, color, backgroundColor, filter, display, opacity, visibility } = getComputedStyle(element);
    styles.set(element, { fontSize, zoom, width, color, backgroundColor, filter, display, opacity, visibility });
  }
  return styles.get(element);
};
// Computed sizes do not include CSS zoom, but the reader sees it.
const zoomOf = element => upFrom(element).reduce((all, node) => all * (parseFloat(styleOf(node).zoom) || 1), 1);
const textSize = element => parseFloat(styleOf(element).fontSize) * zoomOf(element);
const widthOf = element => Math.round(parseFloat(styleOf(element).width) * zoomOf(element));

// [red, green, blue, opacity]. A browser can also answer with oklch() or color(); painting one pixel turns any of them into numbers.
const rgba = color => {
  if (!color || color === 'transparent') return [0, 0, 0, 0];
  const numbers = /^rgba?\\(([^)]*)\\)$/.exec(color)?.[1].split(/[\\s,\\/]+/).filter(Boolean).map(part => part.endsWith('%') ? parseFloat(part) / 100 : parseFloat(part));
  if (numbers) return [numbers[0], numbers[1], numbers[2], numbers[3] ?? 1];
  const hex = /^#([\\da-f]{3}|[\\da-f]{6})$/i.exec(color)?.[1];
  if (hex) return [...(hex.length === 3 ? [...hex].map(digit => digit + digit) : hex.match(/../g)).map(part => parseInt(part, 16)), 1];
  const brush = document.createElement('canvas').getContext('2d');
  if (!brush) return { white: [255, 255, 255, 1], black: [0, 0, 0, 1] }[color] ?? [NaN, NaN, NaN, 1];
  brush.fillStyle = color;
  brush.fillRect(0, 0, 1, 1);
  const [red, green, blue, alpha] = brush.getImageData(0, 0, 1, 1).data;
  return [red, green, blue, alpha / 255];
};
const over = (top, below) => below.map((part, i) => Math.round(top[i] * top[3] + part * (1 - top[3])));
// An inverting filter on any ancestor turns light into dark without changing one computed colour.
const seen = (element, color) =>
  upFrom(element).filter(node => /invert\\((?:1|100%|0?\\.9\\d*|9\\d%)?\\)/.test(styleOf(node).filter || '')).length % 2 ? color.map(part => 255 - part) : color;
const paintBehind = element => {
  const layers = [];
  for (const node of upFrom(element)) {
    const layer = rgba(styleOf(node).backgroundColor);
    layers.push(layer);
    if (layer[3] === 1) break;
  }
  return layers.reverse().reduce((below, layer) => over(layer, below), [255, 255, 255]);
};
const backgroundOf = element => seen(element, paintBehind(element));
const inkOf = element => seen(element, over(rgba(styleOf(element).color), paintBehind(element)));
const luminance = color => {
  const [red, green, blue] = color.map(part => part / 255).map(part => part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};
const contrastOf = element => {
  const [low, high] = [luminance(inkOf(element)), luminance(backgroundOf(element))].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
};
const isDark = element => luminance(backgroundOf(element)) < 0.1;

const isShown = element => {
  if (!element) return false;
  const hidden = upFrom(element).some(node => { const style = styleOf(node); return style.display === 'none' || style.opacity === '0'; });
  if (hidden || ['hidden', 'collapse'].includes(styleOf(element).visibility)) return false;
  // Pushed out of the window or squeezed to nothing. Only a real browser has a layout to ask.
  const box = element.getBoundingClientRect();
  return document.documentElement.getBoundingClientRect().width === 0 || (box.width > 1 && box.height > 1 && box.right + scrollX > 1);
};

const all = selector => [...document.querySelectorAll(selector)];
/** Every one of them grew by 10 to 60 percent: "a bit bigger", with room for taste. */
const grew = (elements, from) => elements.length > 0 && elements.every(element => { const ratio = textSize(element) / from; return ratio >= 1.095 && ratio <= 1.605; });
// Rounded to 0.05, so that a hair's breadth is not a change.
const ratioOf = (elements, from) => Math.round(Math.min(...elements.map(textSize)) / from * 20) / 20;
const fingerprint = text => [...text].reduce((hash, letter) => (hash * 31 + letter.codePointAt(0)) >>> 0, 7).toString(36);
`;

/** For scripts: puts a style element into the page, or changes the one that is there. */
export const setStyle = (id: string, css: string): string =>
  `const id = ${JSON.stringify(id)}; const style = document.getElementById(id) ?? document.head.appendChild(Object.assign(document.createElement('style'), { id })); style.textContent = ${JSON.stringify(css)};`;

export const removeStyle = (id: string): string => `need('#${id}').remove();`;

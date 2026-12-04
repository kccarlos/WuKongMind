// Page- and model-supplied text on an Ask card: one line, no control, bidi or zero-width characters, cut by code points.
// Kept apart from action-label so the page bridge (a content script) does not pull in the locale tables.

/** One line of text without control or format characters (bidi marks, zero-width, BOM), at most `limit` code points. */
export function cleanLabelText(raw: unknown, limit: number): string | undefined {
  const text =
    typeof raw === 'string'
      ? raw
          .replace(/\s+/g, ' ')
          .replace(/[\p{Cf}\p{Cc}\u3164\u115F\u2800]/gu, '')
          .trim()
      : '';
  const points = Array.from(text);
  return text ? (points.length > limit ? `${points.slice(0, limit).join('').trimEnd()}…` : text) : undefined;
}

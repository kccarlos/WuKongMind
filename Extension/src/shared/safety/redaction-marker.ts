/** Regex source for one whole redaction marker: `[REDACTED]`, `[REDACTED_API_KEY]`, `[REDACTED_COOKIE]` or `[cookie]`. */
export const WHOLE_REDACTION_MARKER = String.raw`\[(?:REDACTED(?:_API_KEY|_COOKIE)?|cookie)\]`;

/**
 * Regex source for a negative lookahead that skips a value only when it is already redacted: an optional `prefix`,
 * then a whole marker that no `valueChar` follows. `token=[REDACTED]abc123` is not skipped, so `abc123` is redacted.
 */
export function skipRedactedValue(valueChar: string, prefix = '', marker = WHOLE_REDACTION_MARKER): string {
  return `(?!${prefix}${marker}(?!${valueChar}))`;
}

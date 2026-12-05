/** Regex source for one whole redaction marker: `[REDACTED]`, `[REDACTED_API_KEY]`, `[REDACTED_COOKIE]` or `[cookie]`. */
export const WHOLE_REDACTION_MARKER = String.raw`\[(?:REDACTED(?:_API_KEY|_COOKIE)?|cookie)\]`;

/** Regex source for the URL query and fragment keys whose values are always secret. */
export const URL_SECRET_QUERY_KEYS =
  'key|api[_-]?key|apikey|x-api-key|x-goog-api-key|access_token|refresh_token|id_token|token|auth|authorization|secret|password|passwd|client_secret|session_token|oauth_token|jwt|sig|signature';

/**
 * Regex source for a negative lookahead that skips a value only when it is already redacted: an optional `prefix`,
 * then one or more whole markers that no `valueChar` follows. `token=[REDACTED]abc123` is not skipped, so `abc123`
 * is redacted; neither is `[REDACTED][REDACTED]abc123`.
 */
export function skipRedactedValue(valueChar: string, prefix = '', marker = WHOLE_REDACTION_MARKER): string {
  return `(?!${prefix}(?:${marker})+(?!${valueChar}|${marker}))`;
}

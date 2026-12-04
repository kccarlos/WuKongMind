// `suggest_next`: up to three follow-ups the model offers at the end of an answer (design-chrome-extension.md §9).
// Handled by the agent loop itself: never dispatched, never a step, and its result is kept only after the filter below.
// Layer: background (zero DOM globals, zero .then() chains).

import { validateToolArguments } from '@/shared/tools/schema-validator';
import { sortJsonValue } from '@/shared/tools/tool-definitions';
import type { NextStep, ToolDefinition } from '@/shared/types';

export const SUGGEST_NEXT_TOOL_NAME = 'suggest_next';
export const NEXT_STEP_LIMITS = Object.freeze({ maxItems: 3, maxLabelChars: 40, maxPromptChars: 1_000 });

export const SUGGEST_NEXT_TOOL_DEFINITION: ToolDefinition = sortJsonValue({
  name: SUGGEST_NEXT_TOOL_NAME,
  description:
    'Offer the user up to three next steps, shown as buttons under your answer. Call at most once, in your final message, only when a follow-up is genuinely useful.',
  additionalProperties: false,
  required: ['items'],
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        description: 'One to three suggestions.',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'label', 'prompt'],
          properties: {
            label: { type: 'string', description: "Button text in the user's voice, 40 characters or fewer." },
            prompt: { type: 'string', description: 'The full request sent when the user clicks.' },
            kind: { type: 'string', enum: ['ask', 'act'], description: '`ask` answers a question; `act` changes or navigates the page.' }
          }
        }
      }
    }
  }
});

// Full URLs, www. hosts, and bare hosts on common TLDs ("evil.com/x"). Erring towards matching only drops a suggestion.
const URL_PATTERN =
  /\bhttps?:\/\/[^\s<>"'`)\]]+|\bwww\.[^\s<>"'`)\]]+|\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|app|ai|co|me|xyz|info|site|top|link|cn|ru)\b(?:\/[^\s<>"'`)\]]*)?/gi;

// Requests to send data somewhere. Small and explicit on purpose:
// - an email address, or the words email / e-mail / upload / webhook;
// - send / post / submit / forward / share followed within a few words by "to" or "with".
const SEND_DATA_PATTERNS: readonly RegExp[] = [
  /[\w.+-]+@[\w-]+\.[\w.-]+/,
  /\b(e-?mail|upload|webhook)/i,
  /\b(send|post|submit|forward|share)\b[^.!?\n]{0,40}\b(to|with)\b/i
];

function normalizeUrl(raw: string): string | null {
  const trimmed = raw.replace(/[.,;:!?]+$/, '');
  try {
    return new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).href;
  } catch {
    return null;
  }
}

/** Every URL in `text`, normalized; unparsable ones come back as null. */
export function extractUrls(text: string): Array<string | null> {
  return (text.match(URL_PATTERN) ?? []).map(normalizeUrl);
}

/** A URL is on the page when it shares an origin with a page the run was on, or appeared verbatim in this run. */
function isOnPage(url: string | null, pageOrigins: ReadonlySet<string>, seenUrls: ReadonlySet<string>): boolean {
  return url !== null && (seenUrls.has(url) || pageOrigins.has(new URL(url).origin));
}

/** Validates `suggest_next` arguments and returns the items that pass the limits and the safety filter. */
export function parseNextSteps(
  args: Record<string, unknown>,
  pageOrigins: ReadonlySet<string>,
  seenUrls: ReadonlySet<string>
): { ok: true; steps: NextStep[] } | { ok: false; error: string } {
  const validation = validateToolArguments(args, SUGGEST_NEXT_TOOL_DEFINITION.inputSchema, { rootPath: SUGGEST_NEXT_TOOL_NAME });
  if (!validation.valid) {
    return { ok: false, error: validation.error };
  }
  const steps: NextStep[] = [];
  for (const raw of validation.value.items as NextStep[]) {
    const label = raw.label.trim();
    const prompt = raw.prompt.trim();
    const text = `${label}\n${prompt}`;
    if (
      !label
      || !prompt
      || [...label].length > NEXT_STEP_LIMITS.maxLabelChars
      || [...prompt].length > NEXT_STEP_LIMITS.maxPromptChars
      || !extractUrls(text).every(url => isOnPage(url, pageOrigins, seenUrls))
      || SEND_DATA_PATTERNS.some(pattern => pattern.test(text))
    ) {
      continue;
    }
    steps.push({ label, prompt, kind: raw.kind });
    if (steps.length === NEXT_STEP_LIMITS.maxItems) {
      break;
    }
  }
  return { ok: true, steps };
}

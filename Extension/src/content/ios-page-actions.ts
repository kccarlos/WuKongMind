// The iPhone app's page script: the extension's own page actions, built into the app as one file
// (tools/build-ios-page-actions.ts writes WukongMind/PageActions/page-actions.js; never edit that file).
// The app runs it in a content world of its own, which neither the page, nor userscripts, nor the model's run_js code
// can reach, and calls run() from there (AgentBridge+PageActions.swift). It sends nothing to the page or to the app.

import { formatScrollReceipt, NO_REFS, pageActionError, scrollVerb } from '../shared/tools/page-action-receipts';
import type { ScrollRequest } from '../shared/types/messages';
import { PageBridgeError, readInteractiveInBatches, scrollPage, setMorePrivateWords } from './page-bridge-core';

// Fields the app's own read_page also hides (AgentBridge+SensitiveFields.swift): keys, tokens and secrets.
const APP_PRIVATE_WORDS =
  /\b((api|private|secret|access) ?key|passphrase|recovery ?code)\d*\b|(?<!page ?)(tokens?|secrets?|otp|cvv|cvc|ssn)\d*\b/;

/** What the app gets back; `url` is the page's address after the action, `refScope` the document an interactive read numbered. */
export interface AppReply {
  content: string;
  summary: string;
  isError?: boolean;
  url?: string;
  refScope?: string;
}

type Args = Record<string, unknown>;

async function read({ selector, max_length }: Args): Promise<AppReply> {
  const { content, refScope } = await readInteractiveInBatches({
    ...(typeof selector === 'string' ? { selector } : {}),
    ...(typeof max_length === 'number' ? { maxChars: max_length } : {})
  });
  return { content, summary: `${content.length} chars (interactive)`, refScope };
}

async function scroll({ direction, amount, ref, scope }: Args): Promise<AppReply> {
  if (ref !== undefined && typeof scope !== 'string') {
    return NO_REFS;
  }
  const by = typeof amount === 'string' ? amount : 'page';
  const target = ref === undefined ? {} : { ref, scope };
  const result = await scrollPage({ direction, amount: by, ...target } as ScrollRequest);
  const summary = `${scrollVerb(direction, by)}${result.newContent ? ' (new content)' : ''}`;
  return { content: formatScrollReceipt(result, ref), summary, url: result.url };
}

const ACTIONS: Readonly<Record<string, { noun: string; run: (args: Args) => Promise<AppReply> }>> = {
  read: { noun: 'Read', run: read },
  scroll: { noun: 'Scroll', run: scroll }
};

/** Runs one action and answers with an AppReply as JSON. Never throws: a refusal is an answer with isError. */
export async function run(action: string, args: Args = {}): Promise<string> {
  const known = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined;
  if (!known) {
    return JSON.stringify(pageActionError(`Unknown page action: ${action}`, undefined, 'Page action'));
  }
  try {
    return JSON.stringify(await known.run(args));
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return JSON.stringify(pageActionError(message, error instanceof PageBridgeError ? error.code : undefined, known.noun));
  }
}

/** Puts run() where the app looks for it: under a symbol, so no element's id or name can stand in for it. */
export function install(scope: object = globalThis): void {
  setMorePrivateWords(APP_PRIVATE_WORDS);
  Object.defineProperty(scope, Symbol.for('wukongmind.pageActions.v1'), { value: run });
}

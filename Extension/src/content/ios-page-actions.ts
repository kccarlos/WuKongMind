// The iPhone app's page script: the extension's own page actions, built into the app as one file
// (tools/build-ios-page-actions.ts writes WukongMind/PageActions/page-actions.js; never edit that file).
// The app runs it in a content world of its own, which neither the page, nor userscripts, nor the model's run_js code
// can reach, and calls run() from there (AgentBridge+PageActions.swift). It sends nothing to the page or to the app.
//
// An action takes two calls. `judge` says what the element is and what must happen first: a step the user does
// themselves, a card, or nothing. The act then carries what was judged, and the page checks it again right before it acts.

import {
  callLeavesPageSite,
  grantIsPlaintext,
  grantSiteOfCall,
  receivingHosts,
  siteRuleKey,
  siteTargetsOfToolCall,
  type ToolActionContext,
  yourStepOf
} from '../shared/tools/action-class';
import {
  actionSummary,
  expectOf,
  formatClickReceipt,
  formatLostReceipt,
  formatScrollReceipt,
  formatSelectReceipt,
  formatTypeReceipt,
  NO_REFS,
  pageActionError,
  scrollVerb
} from '../shared/tools/page-action-receipts';
import type { YourStepKind } from '../shared/types/agent';
import type { ClickRequest, PageActionResult, ScrollRequest, SelectOptionRequest, TypeRequest } from '../shared/types/messages';
import { hideAgentCursor, restoreAgentCursor, stopAgentCursor } from './agent-cursor';
import {
  type ActionGuard,
  clickRef,
  describeClickTarget,
  describeLabel,
  describeTypeTarget,
  hideTargetOutline,
  PageBridgeError,
  readInteractiveInBatches,
  resolveRef,
  SHADOW_HOST,
  scrollPage,
  selectOptionRef,
  setMorePrivateWords,
  typeRef
} from './page-bridge-core';
import { type SendFacts, sameFacts, sendActOf, sendFactsOf } from './send-facts';

// Fields the app's own read_page also hides (AgentBridge+SensitiveFields.swift): keys, tokens and secrets.
const APP_PRIVATE_WORDS =
  /\b((api|private|secret|access) ?key|passphrase|recovery ?code)\d*\b|(?<!page ?)(tokens?|secrets?|otp|cvv|cvc|ssn)\d*\b/;

/** What must happen before an action may run. */
export interface Judgement {
  /** The user does this themselves; the call never runs. */
  step?: YourStepKind;
  /** The call could send data to another site: it asks, whatever the settings say. */
  leaves: boolean;
  /** It would send what was written, or delete something: the app asks each time, with the facts read from the page. */
  sends?: 'send' | 'delete';
  /** The hosts that could receive it. */
  receivers: string[];
  /** What an "Allow for this task" is kept under; '' when it cannot be offered. */
  grantSite: string;
  plaintext: boolean;
  /** The element's role and name, for the card. */
  label: ReturnType<typeof describeLabel>;
  /** The element as it was judged, and the page: the act names both. */
  target: string;
  pageUrl: string;
}

/** What the app gets back; `url` is the page's address after the action, `refScope` the document an interactive read numbered. */
export interface AppReply {
  content: string;
  summary: string;
  isError?: boolean;
  /** Why an action was refused. */
  code?: string;
  url?: string;
  refScope?: string;
  judgement?: Judgement;
  facts?: SendFacts;
}

type Args = Record<string, unknown>;
type Act = 'click' | 'type' | 'select_option';

const elementOf = ({ ref, scope }: Args): Element => resolveRef(ref, String(scope ?? ''), document);

const describe = (act: Act, el: Element, submit: boolean): string =>
  act === 'click' ? describeClickTarget(el) : describeTypeTarget(el, act === 'select_option' || submit);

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

function judge(args: Args): AppReply {
  const act = args.act as Act;
  if (typeof args.scope !== 'string') {
    return NO_REFS;
  }
  const el = elementOf(args);
  const pageUrl = document.location.href;
  const target = describe(act, el, args.submit === true);
  const call = { submit: args.submit === true };
  const context: ToolActionContext = {
    pageUrl,
    // The app's own view of the tab's address counts too: it is ahead of the page while a navigation starts.
    liveUrls: [pageUrl, ...(typeof args.tabUrl === 'string' && args.tabUrl ? [args.tabUrl] : [])],
    readBeyondPage: args.readBeyondPage === true,
    target
  };
  const targets = siteTargetsOfToolCall(act, call, [pageUrl]);
  const step = yourStepOf(act, call, context);
  const leaves = callLeavesPageSite(act, call, targets, context);
  const sends = act === 'select_option' || (act === 'type' && args.submit !== true) ? undefined : sendActOf(el, act === 'type');
  const judgement: Judgement = {
    ...(step ? { step } : {}),
    ...(sends ? { sends } : {}),
    leaves,
    receivers: leaves ? receivingHosts(act, context) : [],
    grantSite: grantSiteOfCall(act, call, targets, context, leaves),
    plaintext: grantIsPlaintext(act, call, targets, context),
    label: describeLabel(el),
    target,
    pageUrl
  };
  return { ...done(), judgement, ...(sends ? { facts: sendFactsOf(el) } : {}) };
}

// Judged once more in the same turn as the action: the card's answer was for this site and for this kind of element, and
// the user agreed to these facts. A page changes itself at any time, so nothing judged earlier is taken on trust.
function guardOf(act: Act, args: Args): ActionGuard {
  const submit = args.submit === true;
  const expected = args.expecting as SendFacts | undefined;
  return el => {
    const pageUrl = document.location.href;
    if (siteRuleKey(pageUrl) !== siteRuleKey(String(args.pageUrl ?? ''))) {
      throw new PageBridgeError('TARGET_CHANGED', 'The page moved to another site since it was checked: the action was not sent.');
    }
    if (yourStepOf(act, { submit }, { pageUrl, target: describe(act, el, submit) })) {
      throw new PageBridgeError(
        'SENSITIVE_FIELD',
        'This is now a password, code, payment or consent step: the user does it. The action was not sent.'
      );
    }
    if (expected && !sameFacts(expected, sendFactsOf(el))) {
      throw new PageBridgeError(
        'FACTS_CHANGED',
        'The site, the receiver or the text changed since the user saw them: the action was not sent. Read the page again.'
      );
    }
  };
}

const acting =
  <T extends PageActionResult>(
    act: Act,
    verb: string,
    send: (args: Args, guard: ActionGuard) => Promise<T>,
    format: (result: T, args: Args) => string
  ) =>
  async (args: Args): Promise<AppReply> => {
    if (typeof args.scope !== 'string') {
      return NO_REFS;
    }
    // Only a click can be tied to what the user saw: Enter and a choice act through the page's own code.
    if (args.expecting !== undefined && act !== 'click') {
      throw new PageBridgeError('FACTS_CHANGED', 'Only a click on the send button can be confirmed this way. Nothing was sent.');
    }
    const result = await send(args, guardOf(act, args));
    return { content: format(result, args), summary: actionSummary(verb, result), url: result.url };
  };

function lost({ act, expect }: Args): AppReply {
  const click = act === 'click';
  const url = document.location.href;
  const why = 'the page navigated away before the receipt came back';
  const verb = click ? 'Clicked' : act === 'type' ? 'Typed' : 'Selected';
  return { content: formatLostReceipt(why, url, { reacts: act !== 'type', ...expectOf(expect) }), summary: `${verb} (navigation)`, url };
}

const done = (): AppReply => ({ content: '', summary: '' });

const ACTIONS: Readonly<Record<string, { noun: string; run: (args: Args) => AppReply | Promise<AppReply> }>> = {
  read: { noun: 'Read', run: read },
  scroll: { noun: 'Scroll', run: scroll },
  judge: { noun: 'Page action', run: judge },
  facts: { noun: 'Page action', run: args => ({ ...done(), facts: sendFactsOf(elementOf(args)) }) },
  click: {
    noun: 'Click',
    run: acting(
      'click',
      'Clicked',
      (args, guard) => clickRef({ ...args, ...expectOf(args.expect) } as unknown as ClickRequest, document, guard),
      formatClickReceipt
    )
  },
  type: {
    noun: 'Typing',
    run: acting(
      'type',
      'Typed',
      (args, guard) => typeRef(args as unknown as TypeRequest, document, guard),
      (result, args) => formatTypeReceipt(result, args.submit === true)
    )
  },
  select_option: {
    noun: 'Selection',
    run: acting(
      'select_option',
      'Selected',
      (args, guard) => selectOptionRef(args as unknown as SelectOptionRequest, document, guard),
      result => formatSelectReceipt(result, false)
    )
  },
  lost: { noun: 'Page action', run: lost },
  // The run was stopped, or it ended: an action still on its way sends nothing, and the drawn pointer goes.
  stop: {
    noun: 'Page action',
    run: () => {
      stopAgentCursor();
      hideTargetOutline();
      return done();
    }
  },
  // Around a screenshot: the drawn pointer and outline are not part of the page.
  hide: {
    noun: 'Page action',
    run: () => {
      hideAgentCursor();
      hideTargetOutline();
      return done();
    }
  },
  show: {
    noun: 'Page action',
    run: () => {
      restoreAgentCursor(document);
      return done();
    }
  }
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
    const code = error instanceof PageBridgeError ? error.code : undefined;
    return JSON.stringify({ ...pageActionError(message, code, known.noun), ...(code ? { code } : {}) });
  }
}

/**
 * Closed shadow roots, as Chrome shows them to an extension (chrome.dom): the checks must see an element's real
 * receivers. The app asks WebKit to show this world every shadow root (iOS 27), a browser control's own included; those
 * hold typed text and are no part of the page, so only elements a page can give a root are looked into, and reading
 * still sees open roots alone. Where WebKit cannot show closed roots nothing is set, and the core then refuses to act.
 */
function seeClosedRoots(): void {
  const native = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const probe = document.createElement('div');
  const root = probe.attachShadow?.({ mode: 'closed' });
  if (!native || !root || native.call(probe) !== root) {
    return;
  }
  Object.defineProperty(Element.prototype, 'shadowRoot', {
    configurable: true,
    enumerable: true,
    get(this: Element): ShadowRoot | null {
      const own = native.call(this) as ShadowRoot | null;
      return own?.mode === 'open' ? own : null;
    }
  });
  const openOrClosedShadowRoot = (el: Element): ShadowRoot | null => (SHADOW_HOST.test(el.localName) ? native.call(el) : null);
  Object.defineProperty(globalThis, 'chrome', { value: Object.freeze({ dom: Object.freeze({ openOrClosedShadowRoot }) }) });
}

/** Puts run() where the app looks for it: under a symbol, so no element's id or name can stand in for it. */
export function install(scope: object = globalThis): void {
  setMorePrivateWords(APP_PRIVATE_WORDS);
  seeClosedRoots();
  // A page being left takes no more actions, nor when it comes back from the back/forward cache.
  globalThis.addEventListener?.('pagehide', stopAgentCursor);
  Object.defineProperty(scope, Symbol.for('wukongmind.pageActions.v1'), { value: run });
}

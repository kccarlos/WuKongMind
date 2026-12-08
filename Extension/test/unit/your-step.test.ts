// Unit tests for the Your step class (design-chrome-extension.md section B): payments, password and one-time-code
// fields, permission and OAuth consent, and page prompts are handed over to the user in both modes, never run.

import { describe, expect, it, vi } from 'vitest';
import {
  decideToolAction,
  TOOL_DECLINED_MESSAGE,
  type ToolConfirmationInput,
  type ToolExecutionContext,
  type ToolHandler,
  ToolRegistry
} from '@/background/tool-registry';
import {
  classifyToolAction,
  isCheckoutCommitText,
  isStrongPayOrConsentText,
  isStrongPayText,
  splitIdentifiers,
  type ToolActionContext,
  yourStepOf,
  yourStepWords
} from '@/shared/tools/action-class';
import type { AgentMode, SiteRule, TaskLimitsSnapshot } from '@/shared/types';

import fixture from '../fixtures/your-step-cases.json';

// Shared with the iOS tests: tool, args and page context to the expected Your step kind (or read/write when none).
interface YourStepCase {
  label: string;
  tool: string;
  args: Record<string, unknown>;
  context: ToolActionContext;
  kind: string | null;
  action?: string;
}
// pendingSwiftPort: rows the extension passes that the Swift port does not yet (its task moves them into onPage).
const cases: { ordinary: YourStepCase[]; onPage: YourStepCase[]; pendingSwiftPort: YourStepCase[] } = fixture;
const onPageRows = [...cases.onPage, ...cases.pendingSwiftPort];

const PAGE = { pageUrl: 'https://shop.example.com/cart' };

describe('Your step classification', () => {
  const steps = cases.ordinary.filter(c => c.kind).map(c => [c.label, c.tool, c.args, c.kind] as const);

  it.each(steps)('%s', (_label, tool, args, step) => {
    expect(yourStepOf(tool, args, PAGE)).toBe(step);
    expect(classifyToolAction(tool, args, PAGE)).toBe('yourStep');
  });

  const others = cases.ordinary.filter(c => !c.kind).map(c => [c.label, c.tool, c.args, c.action] as const);

  it.each(others)('%s', (_label, tool, args, expected) => {
    expect(yourStepOf(tool, args, PAGE)).toBeUndefined();
    expect(classifyToolAction(tool, args, PAGE)).toBe(expected);
  });
});

function limits(agentMode: AgentMode): TaskLimitsSnapshot {
  return {
    browserAgentMaxSteps: 30,
    browserAgentTruncationLimit: 20_000,
    agentMaxTopicReads: 8,
    agentReadLimit: 30_000,
    forumContextLimit: 30_000,
    summaryBatchLimit: 55_000,
    agentMode,
    agentSaveScriptsWithoutAsking: true,
    agentShareCookieValues: false,
    agentPageToolsEnabled: true,
    developerMode: false
  };
}

describe('Your step from the page the call acts on', () => {
  const steps = onPageRows.filter(c => c.kind).map(c => [c.label, c.tool, c.args, c.context, c.kind] as const);
  it.each(steps)('%s', (_label, tool, args, context, step) => {
    expect(yourStepOf(tool, args, context)).toBe(step);
    expect(classifyToolAction(tool, args, context)).toBe('yourStep');
  });

  const others = onPageRows.filter(c => !c.kind).map(c => [c.label, c.tool, c.args, c.context, c.action] as const);
  it.each(others)('%s', (_label, tool, args, context, expected) => {
    expect(yourStepOf(tool, args, context)).toBeUndefined();
    expect(classifyToolAction(tool, args, context)).toBe(expected);
  });
});

describe('decideToolAction for Your step', () => {
  it('hands over in both modes, under Allow and Ask rules', () => {
    for (const mode of ['ask', 'auto'] as const) {
      expect(decideToolAction('run_js', 'yourStep', limits(mode))).toBe('yourStep');
      for (const rule of ['allow', 'ask'] as const) {
        expect(decideToolAction('run_js', 'yourStep', limits(mode), { rule, staysOnPage: true })).toBe('yourStep');
      }
    }
  });
});

describe('tool registry hands Your step over without running it', () => {
  function setup(mode: AgentMode, rule: SiteRule | undefined, continued: boolean, liveUrls: readonly string[] = []) {
    const execute = vi.fn(async () => ({ content: 'typed', summary: 'typed' }));
    const handler: ToolHandler = {
      name: 'run_js',
      group: 'test',
      surface: 'text',
      definition: { name: 'run_js', description: 'run_js', inputSchema: { type: 'object', properties: {}, additionalProperties: true } },
      ownsWriteConfirmation: true,
      execute
    };
    const registry = new ToolRegistry({ tabUrls: async () => liveUrls });
    registry.register(handler);
    const ask = vi.fn(async (_input: ToolConfirmationInput) => continued);
    const ctx = {
      taskId: 't-step',
      stepNumber: 1,
      tabId: 10,
      origin: 'typed',
      pageContext: { tabId: 10, url: PAGE.pageUrl, title: 'Cart', host: 'shop.example.com', kind: 'ordinaryPage' },
      limits: { ...limits(mode), ...(rule ? { siteRules: { 'example.com': rule } } : {}) },
      signal: new AbortController().signal,
      budget: { topicReadsUsed: 0, maxTopicReads: 5 },
      askConfirmation: ask,
      recordAudit: vi.fn(async () => undefined),
      broadcast: vi.fn(async () => undefined),
      collectKnownSecrets: () => [],
      collectKnownCookies: async () => []
    } as unknown as ToolExecutionContext;
    return { registry, execute, ask, ctx };
  }

  const call = { id: 's1', name: 'run_js', arguments: { code: "document.querySelector('input[type=password]').value = 'x';" } };

  it.each([
    ['ask', undefined],
    ['auto', undefined],
    ['ask', 'allow'],
    ['auto', 'allow']
  ] as const)('%s mode, site rule %s: shows the Your step card and never runs the tool', async (mode, rule) => {
    const { registry, execute, ask, ctx } = setup(mode, rule, true);
    const dispatched = await registry.dispatch(call, ctx);
    expect(execute).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]?.[0]).toMatchObject({ kind: 'your_step_password', toolName: 'run_js' });
    expect(dispatched.result.isError).toBe(false);
    expect(dispatched.result.content).toMatch(/user .* themselves/i);
    expect(dispatched.result.content).toMatch(/not run/i);
    expect(dispatched.result.content).toMatch(/read the page again/i);
  });

  it('tells the model the step was not done when the card is dismissed', async () => {
    const { registry, execute, ctx } = setup('auto', undefined, false);
    const dispatched = await registry.dispatch(call, ctx);
    expect(execute).not.toHaveBeenCalled();
    expect(dispatched.result.isError).toBe(true);
    expect(dispatched.result.content).toContain(TOOL_DECLINED_MESSAGE);
  });

  it('judges the live tab URL, not the page the task last saw', async () => {
    const { registry, execute, ask, ctx } = setup('auto', undefined, true, ['https://shop.example.com/checkout']);
    await registry.dispatch({ id: 's2', name: 'run_js', arguments: { code: 'form.requestSubmit();' } }, ctx);
    expect(execute).not.toHaveBeenCalled();
    expect(ask.mock.calls[0]?.[0]).toMatchObject({ kind: 'your_step_payment' });
  });
});

describe('click: look-alike letters in every pay word', () => {
  // One look-alike (Cyrillic, Greek, Armenian, Cherokee or Latin extension) per Latin letter that has one.
  const LOOK: Record<string, string> = {
    a: 'а',
    c: 'с',
    d: 'ԁ',
    e: 'е',
    h: 'һ',
    i: 'і',
    j: 'ј',
    k: 'κ',
    l: 'ӏ',
    o: 'о',
    p: 'р',
    s: 'ѕ',
    u: 'ս',
    v: 'ν',
    x: 'х',
    y: 'у',
    P: 'Ꭾ',
    B: 'В',
    C: 'С',
    S: 'Ѕ',
    Y: 'Ү',
    I: 'І',
    J: 'Ј'
  };
  const words = [
    'Pay',
    'Buy now',
    'Purchase',
    'Check out',
    'Checkout',
    'Place order',
    'Place your order',
    'Confirm order',
    'Confirm purchase',
    'Confirm payment',
    'Subscribe',
    'Donate',
    'Book now',
    'Complete order',
    'Submit order',
    'Order now',
    'Continue to payment',
    'Jetzt kaufen',
    'Comprar'
  ];
  const fake = (word: string): string => [...word].map(c => LOOK[c] ?? c).join('');
  it.each(words)('%s with look-alikes is a payment step', word => {
    expect(fake(word)).not.toBe(word);
    expect(yourStepOf('click', { ref: 1 }, { pageUrl: 'https://shop.example.com/p', target: `button ${fake(word)}` })).toBe('payment');
  });
  it.each(['Cһeck out', 'Purcһase', 'ԁonate', 'Bսy now', 'Ꭾay', 'Рау', 'Pаy', 'payı', 'Payӏ', 'Рау\u3164 now', 'Рау\uffa0', 'Рау-сейчас'])(
    'the review repro %s is a payment step',
    label => {
      expect(yourStepOf('click', { ref: 1 }, { pageUrl: 'https://shop.example.com/p', target: `button ${label}` })).toBe('payment');
    }
  );
  // A Hangul filler draws as a space: it separates words (the page bridge passes U+3164 as U+1160 after NFKD).
  it.each(['Pay\u3164now', 'Order\u3164now', 'Pay\u1160now', 'Order\u1160now', 'Рау\u1160now'])(
    'the filler-separated label %s is a payment step for click and press_key',
    label => {
      for (const tool of ['click', 'press_key']) {
        expect(yourStepOf(tool, { ref: 1 }, { pageUrl: 'https://shop.example.com/p', target: `button ${label}` })).toBe('payment');
      }
    }
  );
  // Real Cyrillic and Greek words are folded only when every letter has a Latin look-alike, so they stay themselves.
  it.each(['Открыть в браузере', 'Раунд 2', 'Ежедневный раунд', 'ΡΑΥΔΙ'])('the real word %s is not a payment step', label => {
    expect(yourStepOf('click', { ref: 1 }, { pageUrl: 'https://shop.example.com/p', target: `button ${label}` })).toBeUndefined();
  });
});

describe('press_key is judged like click; hover is a read except on Your step pages', () => {
  const ON_PAGE = { pageUrl: 'https://shop.example.com/products' };
  it.each([
    ['Enter submitting a card form', { ...ON_PAGE, target: 'input name /pay cc-number Place order' }, 'payment'],
    ['a key in a password field', { ...ON_PAGE, target: 'input password pw current-password' }, 'password'],
    ['Escape on a live checkout URL', { ...ON_PAGE, liveUrls: ['https://shop.example.com/checkout'], target: 'body' }, 'payment'],
    ['a key on a sign-in page', { pageUrl: 'https://example.com/login', target: 'input email' }, 'password']
  ] as const)('%s is a Your step', (_label, context, step) => {
    expect(yourStepOf('press_key', { key: 'Enter' }, context)).toBe(step);
    expect(classifyToolAction('press_key', { key: 'Enter' }, context)).toBe('yourStep');
  });

  it('any other key press is a write; hover is a read, but hands over on a checkout page', () => {
    expect(classifyToolAction('press_key', { key: 'ArrowDown' }, { ...ON_PAGE, target: 'ul listbox' })).toBe('write');
    const checkout = { pageUrl: 'https://shop.example.com/checkout' };
    expect(classifyToolAction('hover', { ref: 2 }, checkout)).toBe('yourStep');
    expect(yourStepOf('hover', { ref: 2 }, { pageUrl: 'https://example.com/login' })).toBe('password');
    expect(yourStepOf('hover', { ref: 2 }, { pageUrl: 'https://accounts.example.com/o/oauth2/auth?x=1' })).toBe('permission');
    expect(classifyToolAction('hover', { ref: 2 }, { pageUrl: 'https://shop.example.com/products' })).toBe('read');
  });
});

describe('identifiers are judged as their words (snake_case, camelCase, kebab-case)', () => {
  const ON_PAGE = { pageUrl: 'https://shop.example.com/products' };
  // Each identifier gets the step its spaced form gets. "accept" is not a consent word, so acceptTerms stays a write.
  const cases = [
    ['authorize_recurring_charge', 'authorize recurring charge', 'permission'],
    ['authorizeRecurringCharge', 'authorize recurring charge', 'permission'],
    ['authorize-recurring-charge', 'authorize recurring charge', 'permission'],
    ['acceptTerms', 'accept terms', undefined],
    ['i-agree-to-terms', 'i agree to terms', 'permission'],
    ['iAgreeToTerms', 'i agree to terms', 'permission'],
    ['confirm_purchase', 'confirm purchase', 'payment'],
    ['confirmPurchase', 'confirm purchase', 'payment'],
    ['grant_access', 'grant access', 'permission'],
    ['placeOrderButton', 'place order button', 'payment'],
    ['user_pwd', 'user pwd', 'password'],
    ['otpInput', 'otp input', 'code']
  ] as const;

  it.each(cases)('%s on a checkbox or button gets the step of "%s"', (id, spaced, step) => {
    for (const element of ['input checkbox', 'button']) {
      for (const tool of ['click', 'press_key']) {
        const of = (words: string) => ({ ...ON_PAGE, target: `${element} ${words}` });
        expect(yourStepOf(tool, { ref: 1 }, of(id))).toBe(yourStepOf(tool, { ref: 1 }, of(spaced)));
        expect(yourStepOf(tool, { ref: 1 }, of(id))).toBe(step);
        for (const mode of ['auto', 'ask'] as const) {
          const decide = (words: string) => decideToolAction(tool, classifyToolAction(tool, { ref: 1 }, of(words)), limits(mode));
          expect(decide(id)).toBe(decide(spaced));
        }
      }
    }
  });

  it('a select or a submitting type gets the step too', () => {
    for (const mode of ['auto', 'ask'] as const) {
      const context = { ...ON_PAGE, target: 'select name=authorize_recurring_charge' };
      expect(decideToolAction('select_option', classifyToolAction('select_option', { ref: 1 }, context), limits(mode))).toBe('yourStep');
    }
    expect(yourStepOf('type', { ref: 1, submit: true }, { ...ON_PAGE, target: 'input text confirmPurchase' })).toBe('payment');
  });

  it('click and press_key split every token: page text shaped like a path or scheme still hands over', () => {
    for (const tool of ['click', 'press_key']) {
      const of = (target: string) => yourStepOf(tool, { ref: 1 }, { ...ON_PAGE, target });
      expect(of('button /authorize_recurring_charge')).toBe('permission');
      expect(of('button x://authorize_recurring_charge')).toBe('permission');
      expect(of('button /confirm_purchase')).toBe('payment');
    }
  });

  it('splitIdentifiers feeds the page-side scope checks and keeps the step words of long text', () => {
    expect(splitIdentifiers('confirm_purchase authorizeRecurringCharge i-agree /x_y')).toBe(
      'confirm purchase authorize Recurring Charge i agree /x y'
    );
    expect(splitIdentifiers('/x_y', true)).toBe('/x_y');
    expect(isStrongPayText('button confirm_purchase')).toBe(true);
    expect(isStrongPayText('button placeOrder')).toBe(true);
    expect(isStrongPayOrConsentText('button authorize_recurring_charge')).toBe(true);
    expect(isCheckoutCommitText('button confirmPurchase')).toBe(true);
    expect(isCheckoutCommitText('button buy_now add_to_cart')).toBe(false);
    expect(isStrongPayText('button subscribe_newsletter')).toBe(false);
    expect(yourStepWords('authorize_recurring_charge')).toContain('authorize');
  });

  it('URLs are not split: a form posting to /resetPassword does not make an email field private', () => {
    expect(yourStepOf('type', { ref: 1 }, { ...ON_PAGE, target: 'input email Email /account/resetPassword' })).toBeUndefined();
  });

  it('dev-page names without a step word stay writes', () => {
    for (const words of [
      'input text authorization_header',
      'button authorizationHeader',
      'input text payload_size',
      'button agreement-list'
    ]) {
      expect(yourStepOf('click', { ref: 1 }, { ...ON_PAGE, target: words })).toBeUndefined();
    }
  });
});

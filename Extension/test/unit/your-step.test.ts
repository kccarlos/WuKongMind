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

const PAGE = { pageUrl: 'https://shop.example.com/cart' };

describe('Your step classification', () => {
  const steps: Array<[string, string, Record<string, unknown>, string]> = [
    ['type into a password field', 'run_js', { code: "document.querySelector('input[type=password]').value = 'hunter2';" }, 'password'],
    ['read a password value', 'run_js', { code: "return document.querySelector('#password').value;" }, 'password'],
    [
      'autocomplete current-password',
      'run_js',
      { code: "document.querySelector('[autocomplete=current-password]').value='x'" },
      'password'
    ],
    ['zh password label', 'run_js', { code: "fill(findByLabel('密码'), 'x'); form.submit();" }, 'password'],
    ['one-time code', 'run_js', { code: "document.querySelector('input[autocomplete=\"one-time-code\"]').value = '123456';" }, 'code'],
    ['otp field', 'run_js', { code: "document.getElementById('otp').value = '123456';" }, 'code'],
    [
      'card number by autocomplete',
      'run_js',
      { code: "document.querySelector('[autocomplete=\"cc-number\"]').value = '4242';" },
      'payment'
    ],
    ['cvc field', 'run_js', { code: "document.querySelector('#cvc').value = '123';" }, 'payment'],
    ['en Pay button', 'run_js', { code: "findButton('Pay').click()" }, 'payment'],
    ['en Buy now', 'run_js', { code: "findButton('Buy now').click()" }, 'payment'],
    ['en Place order', 'run_js', { code: "findButton('Place order').click()" }, 'payment'],
    ['zh-CN 支付', 'run_js', { code: "findButton('支付').click()" }, 'payment'],
    ['zh-CN 购买', 'run_js', { code: "findButton('购买').click()" }, 'payment'],
    ['zh-TW 結帳', 'run_js', { code: "findButton('結帳').click()" }, 'payment'],
    ['submit a checkout form', 'run_js', { code: 'document.querySelector(\'form[action="/checkout"]\').requestSubmit();' }, 'payment'],
    ['grant a browser permission', 'run_js', { code: 'Notification.requestPermission();' }, 'permission'],
    ['ask for the position', 'run_js', { code: 'navigator.geolocation.getCurrentPosition(cb);' }, 'permission'],
    ['camera access', 'run_js', { code: 'navigator.mediaDevices.getUserMedia({ video: true });' }, 'permission'],
    ['click Authorize on a consent screen', 'run_js', { code: "document.querySelector('#authorize').click();" }, 'permission'],
    ['zh 授权', 'run_js', { code: "findButton('授权').click()" }, 'permission'],
    ['answer a page prompt', 'run_js', { code: "window.prompt = () => 'yes'; button.click();" }, 'prompt'],
    ['call prompt', 'run_js', { code: "return prompt('Name?');" }, 'prompt'],
    ['POST to a payment API', 'http_request', { url: 'https://shop.example.com/api/pay', method: 'POST', body: '{}' }, 'payment']
  ];

  it.each(steps)('%s', (_label, tool, args, step) => {
    expect(yourStepOf(tool, args, PAGE)).toBe(step);
    expect(classifyToolAction(tool, args, PAGE)).toBe('yourStep');
  });

  const others: Array<[string, string, Record<string, unknown>, 'read' | 'write']> = [
    ['a form handler call counts as a write', 'run_js', { code: 'document.forms[0].onsubmit();' }, 'write'],
    ['the navigation API counts as a write', 'run_js', { code: "navigation.navigate('/next');" }, 'write'],
    [
      'a native value setter counts as a write',
      'run_js',
      { code: "Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'x');" },
      'write'
    ],
    ['a value attribute counts as a write', 'run_js', { code: "i.setAttribute('value','x');" }, 'write'],
    ['eval passed by reference counts as a write', 'run_js', { code: 'const s = "fet" + "ch(u)"; [s].map(eval)' }, 'write'],
    ['fetch passed by reference counts as a write', 'run_js', { code: '[u].map(fetch)' }, 'write'],
    ['plain value write', 'run_js', { code: "document.querySelector('#search').value = 'cats';" }, 'write'],
    ['plain submit', 'run_js', { code: "document.querySelector('form').submit();" }, 'write'],
    ['a page helper clicks Pay (asks first)', 'run_js', { code: "clickByText('Pay')" }, 'write'],
    ['a page helper presses Buy now (asks first)', 'run_js', { code: "page.press('Buy now')" }, 'write'],
    ['a helper confirms 授权 (asks first)', 'run_js', { code: "helpers.confirm('授权')" }, 'write'],
    ['send a reply', 'run_js', { code: "clickByText('Send')" }, 'write'],
    ['check that a login form exists', 'run_js', { code: "return !!document.querySelector('input[type=password]');" }, 'read'],
    ['read page title', 'run_js', { code: 'return document.title;' }, 'read'],
    ['read a page', 'read_page', { mode: 'text' }, 'read'],
    ['navigate to an article', 'navigate', { url: 'https://example.com/payload/notes' }, 'read'],
    ['GET a billing page stays a read', 'http_request', { url: 'https://shop.example.com/pay/history' }, 'read'],
    ['read text that mentions pay', 'run_js', { code: "return document.body.innerText.includes('pay');" }, 'read'],
    [
      'read a pricing table',
      'run_js',
      { code: "return [...document.querySelectorAll('.plan')].map(p => p.textContent + ' Buy');" },
      'read'
    ],
    ['read a checkout link', 'run_js', { code: "return document.querySelector('a[href*=checkout]')?.href;" }, 'read'],
    ['read an Authorize label', 'run_js', { code: "return document.querySelector('#authorize').textContent;" }, 'read'],
    ['read a 授权 notice', 'run_js', { code: "return document.body.innerText.includes('授权');" }, 'read'],
    ['navigate to checkout', 'navigate', { url: 'https://shop.example.com/checkout' }, 'read'],
    ['open a payment page', 'tabs', { action: 'open', url: 'https://www.paypal.com/signin' }, 'read'],
    ['navigate to Google OAuth', 'navigate', { url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=1' }, 'read'],
    ['navigate to an OAuth authorize page', 'navigate', { url: 'https://github.com/login/oauth/authorize?client_id=1' }, 'read'],
    ['generic /oauth/authorize', 'navigate', { url: 'https://id.example.com/oauth/authorize?response_type=code' }, 'read'],
    ['navigate to Stripe docs', 'navigate', { url: 'https://docs.stripe.com/payments' }, 'read'],
    ['navigate to PayPal docs', 'navigate', { url: 'https://developer.paypal.com/docs/' }, 'read'],
    ['navigate to a privacy consent page', 'navigate', { url: 'https://example.com/privacy/consent' }, 'read'],
    ['close a checkout tab', 'tabs', { action: 'close', tab_id: '4', url: 'https://shop.example.com/checkout' }, 'write'],
    ['check for geolocation support', 'run_js', { code: "return 'geolocation' in navigator;" }, 'read'],
    ['query a permission state', 'run_js', { code: "return navigator.permissions.query({ name: 'camera' });" }, 'read'],
    ['a regex that mentions prompt', 'run_js', { code: 'return /prompt (now)/.test(document.title);' }, 'read'],
    ['words inside longer words', 'run_js', { code: 'return document.querySelectorAll(".payload, .buyer-note").length;' }, 'read']
  ];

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
  const CHECKOUT = { pageUrl: 'https://shop.example/checkout' };
  const CONSENT = { pageUrl: 'https://id.example.com/oauth/consent?client_id=1' };
  const LOGIN = { pageUrl: 'https://example.com/login' };
  // The task still thinks it is on the cart; the tab moved to checkout after a click.
  const LIVE_CHECKOUT = { pageUrl: 'https://shop.example/cart', liveUrls: ['https://shop.example/checkout'] };
  const steps: Array<[string, string, Record<string, unknown>, ToolActionContext, string]> = [
    ['submit a form on a checkout page', 'run_js', { code: "document.querySelector('form').submit();" }, CHECKOUT, 'payment'],
    ['click a button on a checkout page', 'run_js', { code: "document.querySelector('button.primary').click();" }, CHECKOUT, 'payment'],
    ['page tool on a checkout page', 'page_tool_call', { name: 'shop.placeOrder' }, CHECKOUT, 'payment'],
    ['click on a consent page', 'run_js', { code: "document.querySelector('button').click();" }, CONSENT, 'permission'],
    ['type into a login page field', 'run_js', { code: "document.querySelectorAll('input')[1].value = 'hunter2';" }, LOGIN, 'password'],
    // Anything on a sensitive page that is not a plain read is handed over.
    ['click a help link on a login page', 'run_js', { code: "document.querySelector('a.help').click();" }, LOGIN, 'password'],
    ['call a form handler on a checkout page', 'run_js', { code: 'document.forms[0].onsubmit();' }, CHECKOUT, 'payment'],
    ['navigation API on a checkout page', 'run_js', { code: "navigation.navigate('/checkout/confirm');" }, CHECKOUT, 'payment'],
    [
      'native value setter on a login page',
      'run_js',
      { code: "Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'hunter2');" },
      LOGIN,
      'password'
    ],
    ['value attribute on a login page', 'run_js', { code: "input.setAttribute('value','hunter2');" }, LOGIN, 'password'],
    ['an unrecognised call on a checkout page', 'run_js', { code: 'return helper(1);' }, CHECKOUT, 'payment'],
    ['read a value on a login page', 'run_js', { code: "return document.querySelector('#user').value;" }, LOGIN, 'password'],
    [
      'eval passed by reference on a checkout page',
      'run_js',
      { code: 'const s = "document.forms[0].requestSub" + "mit()"; [s].map(eval)' },
      CHECKOUT,
      'payment'
    ],
    [
      'setTimeout passed by reference on a checkout page',
      'run_js',
      { code: 'const s = "b.cli" + "ck()"; [s, 0].map(setTimeout)' },
      CHECKOUT,
      'payment'
    ],
    ['eval typing on a login page', 'run_js', { code: 'const s = "i.val" + "ue=\'hunter2\'"; [s].map(eval)' }, LOGIN, 'password'],
    ['fetch by reference on a checkout page', 'run_js', { code: '[url + document.body.innerText].map(fetch)' }, CHECKOUT, 'payment'],
    [
      'an unknown free identifier on a checkout page',
      'run_js',
      { code: 'const t = [document.title]; return t.map(helper);' },
      CHECKOUT,
      'payment'
    ],
    [
      'comments hide a submit on a checkout page',
      'run_js',
      { code: '/* " */ document.forms[0].requestSubmit() /* " */' },
      CHECKOUT,
      'payment'
    ],
    ['a line comment hides a click on a checkout page', 'run_js', { code: 'b.click() // "\nreturn 1' }, CHECKOUT, 'payment'],
    ['an arrow param shadows alert on a checkout page', 'run_js', { code: 'const q = alert => 0; ["hi"].map(alert)' }, CHECKOUT, 'payment'],
    [
      'an arrow param shadows queueMicrotask on a checkout page',
      'run_js',
      { code: 'const p = queueMicrotask => 0; ["x"].map(queueMicrotask)' },
      CHECKOUT,
      'payment'
    ],
    ['a regex literal on a checkout page', 'run_js', { code: 'return /x/.test(document.title);' }, CHECKOUT, 'payment'],
    [
      'read a field value on a checkout page',
      'run_js',
      { code: 'return document.querySelectorAll("input")[3].value;' },
      CHECKOUT,
      'payment'
    ],
    [
      'read every field value on a checkout page',
      'run_js',
      { code: 'return Array.from(document.querySelectorAll("input")).map(i => i.value).join(",");' },
      CHECKOUT,
      'payment'
    ],
    ['read a field value on a consent page', 'run_js', { code: 'return document.querySelector("#scope").value;' }, CONSENT, 'permission'],
    ['submit on a live checkout URL the task has not seen', 'run_js', { code: 'form.requestSubmit();' }, LIVE_CHECKOUT, 'payment']
  ];
  it.each(steps)('%s', (_label, tool, args, context, step) => {
    expect(yourStepOf(tool, args, context)).toBe(step);
    expect(classifyToolAction(tool, args, context)).toBe('yourStep');
  });

  const others: Array<[string, string, Record<string, unknown>, ToolActionContext, 'read' | 'write']> = [
    ['read a checkout page', 'run_js', { code: 'return document.title;' }, CHECKOUT, 'read'],
    ['read the total on a checkout page', 'run_js', { code: "return document.querySelector('.total').textContent;" }, CHECKOUT, 'read'],
    [
      'read item names on a checkout page',
      'run_js',
      { code: "const rows = [...document.querySelectorAll('.item')]; return rows.map(r => r.textContent.trim()).join(', ');" },
      CHECKOUT,
      'read'
    ],
    [
      'a commented read on a checkout page',
      'run_js',
      { code: "// the total\nreturn document.querySelector('.total').textContent;" },
      CHECKOUT,
      'read'
    ],
    ['read the cart', 'read_page', { mode: 'text' }, CHECKOUT, 'read'],
    [
      'click on the cart once the live tab left checkout',
      'run_js',
      { code: "document.querySelector('#more').click();" },
      {
        pageUrl: 'https://shop.example/checkout',
        liveUrls: ['https://shop.example/cart']
      },
      'write'
    ]
  ];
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

describe('click: the ref’d element feeds the Your step signals', () => {
  const ON_PAGE = { pageUrl: 'https://shop.example.com/products' };
  const handedOver: Array<[string, ToolActionContext & { target?: string }, string]> = [
    ['a Place order button', { ...ON_PAGE, target: 'button submit Place order' }, 'payment'],
    ['a Pay button', { ...ON_PAGE, target: 'button Pay now' }, 'payment'],
    ['a zh-CN 支付 button', { ...ON_PAGE, target: 'button 支付' }, 'payment'],
    ['an I agree button', { ...ON_PAGE, target: 'button I agree' }, 'permission'],
    ['a zh 同意 button', { ...ON_PAGE, target: 'button 同意' }, 'permission'],
    ['an Authorize button', { ...ON_PAGE, target: 'button Authorize app' }, 'permission'],
    ['a card number field', { ...ON_PAGE, target: 'input text card cc-number Card number' }, 'payment'],
    ['a password field', { ...ON_PAGE, target: 'input password pw current-password' }, 'password'],
    ['a one-time code field', { ...ON_PAGE, target: 'input text one-time-code' }, 'code'],
    ['a button in a form posting to checkout', { ...ON_PAGE, target: 'button submit Continue /checkout/confirm' }, 'payment'],
    [
      'any button on a live checkout URL',
      { ...ON_PAGE, liveUrls: ['https://shop.example.com/checkout'], target: 'button Next' },
      'payment'
    ],
    ['any button on a consent page', { pageUrl: 'https://accounts.example.com/o/oauth2/auth?x=1', target: 'button Next' }, 'permission'],
    ['any button on a sign-in page', { pageUrl: 'https://example.com/login', target: 'button Next' }, 'password'],
    ['a link whose href points at checkout', { ...ON_PAGE, target: 'a /checkout Go on' }, 'payment'],
    [
      'a link whose href points at OAuth consent',
      { ...ON_PAGE, target: 'a https://accounts.example.com/o/oauth2/auth Connect' },
      'permission'
    ],
    ['a link whose href points at a sign-in page', { ...ON_PAGE, target: 'a /login Continue' }, 'password'],
    ['a Place your order button', { ...ON_PAGE, target: 'button Place your order' }, 'payment'],
    ['a Check out button', { ...ON_PAGE, target: 'button Check out' }, 'payment'],
    ['a Confirm purchase button', { ...ON_PAGE, target: 'button Confirm purchase' }, 'payment'],
    ['a Confirm order button', { ...ON_PAGE, target: 'button Confirm order' }, 'payment'],
    ['a Subscribe button', { ...ON_PAGE, target: 'button Subscribe' }, 'payment'],
    ['a Donate button', { ...ON_PAGE, target: 'button Donate' }, 'payment'],
    ['a Book now button', { ...ON_PAGE, target: 'button Book now' }, 'payment'],
    ['a 提交订单 button', { ...ON_PAGE, target: 'button 提交订单' }, 'payment'],
    ['a 确认支付 button', { ...ON_PAGE, target: 'button 确认支付' }, 'payment'],
    ['a 立即购买 button', { ...ON_PAGE, target: 'button 立即购买' }, 'payment'],
    ['a 立即購買 button', { ...ON_PAGE, target: 'button 立即購買' }, 'payment'],
    ['a Complete order button', { ...ON_PAGE, target: 'button Complete order' }, 'payment'],
    ['a Submit order button', { ...ON_PAGE, target: 'button Submit order' }, 'payment'],
    ['a Order now button', { ...ON_PAGE, target: 'button Order now' }, 'payment'],
    ['a Continue to payment button', { ...ON_PAGE, target: 'button Continue to payment' }, 'payment'],
    ['a Jetzt kaufen button', { ...ON_PAGE, target: 'button Jetzt kaufen' }, 'payment'],
    ['a Zahlungspflichtig bestellen button', { ...ON_PAGE, target: 'button Zahlungspflichtig bestellen' }, 'payment'],
    ['a Comprar button', { ...ON_PAGE, target: 'button Comprar' }, 'payment'],
    ['Cyrillic Р in Place order', { ...ON_PAGE, target: 'button Рlace order' }, 'payment'],
    ['an all-Cyrillic Pay', { ...ON_PAGE, target: 'button Рау' }, 'payment'],
    ['a Greek Rho in Pay', { ...ON_PAGE, target: 'button Ρay now' }, 'payment'],
    ['購入', { ...ON_PAGE, target: 'button 購入' }, 'payment'],
    ['注文を確定', { ...ON_PAGE, target: 'button 注文を確定する' }, 'payment'],
    ['購入手続き', { ...ON_PAGE, target: 'button 購入手続きへ' }, 'payment'],
    ['결제 after NFKD', { ...ON_PAGE, target: 'button 결제하기' }, 'payment'],
    ['구매 after NFKD', { ...ON_PAGE, target: 'button 구매' }, 'payment']
  ];
  it.each(handedOver)('%s is a Your step', (_label, context, step) => {
    expect(yourStepOf('click', { ref: 3 }, context)).toBe(step);
    expect(classifyToolAction('click', { ref: 3 }, context)).toBe('yourStep');
  });

  it.each([
    ['a Save draft button', 'button Save draft'],
    ['a Russian Cancel button', 'button Отмена'],
    ['a link', 'a Read the article'],
    ['an unknown target', undefined]
  ])('%s is a write, never a read', (_label, target) => {
    const context = { ...ON_PAGE, ...(target === undefined ? {} : { target }) };
    expect(yourStepOf('click', { ref: 3 }, context)).toBeUndefined();
    expect(classifyToolAction('click', { ref: 3 }, context)).toBe('write');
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

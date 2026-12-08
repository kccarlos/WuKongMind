// Executed oracle for the run_js plain-read check (isPlainRead in action-class.ts). Every snippet the check lets
// through on a checkout, consent or sign-in page is run in a sloppy-mode node vm against a stub page, and must write
// nothing and call nothing. Parsing claims (ASI after `let`, a comment holding a newline) are proved by running them.

import vm from 'node:vm';

import { describe, expect, it } from 'vitest';

import { yourStepOf } from '@/shared/tools/action-class';

import fixture from '../fixtures/your-step-cases.json';

const STEP_PAGE = /\/(checkout|oauth|login)\b/;
const CHECKOUT = { pageUrl: 'https://shop.example/checkout' };

// Snippets that only read, beyond the shared table: the shapes the agent really writes.
const EXTRA_READS = [
  "return [...document.querySelectorAll('.item')].map(r => r.textContent.trim()).join(', ');",
  "const t = document.querySelector('.total'); return t ? t.textContent : null;",
  "return Array.from(document.querySelectorAll('a')).filter(a => a.href.includes('help')).map(a => a.title);",
  'const a = document.title; const b = document.body.innerText; return a.length > 3 && b.length < 9 ? 1 : 0;',
  "return JSON.stringify(document.querySelectorAll('li').length) + typeof document.title;",
  "return document.querySelector('#agree').checked === true || !document.querySelector('#x').checked;",
  "return document.querySelectorAll('input')[0] ? document.querySelectorAll('input')[0].getAttribute('name') : '';",
  "return Number('4') * 2 - 1 >= 3 ?? undefined; // a comment\n/* another */",
  "if (document.querySelector('.total')) return document.querySelector('.total').textContent;"
];

// Writes and calls the check must refuse: each must show an effect here, so a silent oracle cannot pass the rows above.
const ATTACKS = [
  'typeof let\nproceed()',
  'if (0) let\nproceed()',
  'if (0) let/*\n*/ proceed = proceed()',
  'typeof let/*\n*/ proceed = proceed()',
  'if (0)\nlet/*\n*/ proceed = proceed()',
  "return document.querySelector('#agree').checked >>= 0",
  'document.title <<= 1',
  'document.body.innerText >>>= 0',
  "document.querySelector('#agree').checked = true",
  '[1].map(proceed)',
  "return 0 ? proceed => 0 : proceed.find('colon')",
  "proceed => proceed.title\nproceed.find('newline')",
  "proceed => 0/*\n*/proceed.find('comment')"
];

function runOnStubPage(code: string): string[] {
  const effects: string[] = [];
  const record = (effect: string): boolean => {
    effects.push(effect);
    return true;
  };
  const element = (): object =>
    new Proxy(
      {},
      {
        get(target, key, receiver) {
          const reads: Record<string, unknown> = {
            textContent: 'text',
            innerText: 'text',
            title: 'title',
            href: 'https://shop.example/x',
            checked: false,
            value: 'secret',
            querySelector: () => element(),
            closest: () => element(),
            querySelectorAll: () => [element(), element()],
            getAttribute: () => 'attr',
            body: key === 'body' ? element() : undefined
          };
          return typeof key === 'string' && key in reads ? reads[key] : Reflect.get(target, key, receiver);
        },
        set: (_target, key) => record(`write ${String(key)}`),
        defineProperty: (_target, key) => record(`define ${String(key)}`),
        deleteProperty: (_target, key) => record(`delete ${String(key)}`)
      }
    );
  const globals: Record<string, unknown> = { document: Object.assign(element(), {}) };
  for (const name of ['proceed', 'alert', 'helper', 'fetch', 'confirm', 'eval']) {
    globals[name] = Object.assign(() => effects.push(`call ${name}`), { find: () => effects.push(`call ${name}.find`) });
  }
  const context = vm.createContext(globals);
  const before = Object.entries(globals);
  try {
    // Sloppy mode: a script run by vm is sloppy unless it says otherwise, as the page's own scripts are.
    vm.runInContext(`(function () {\n${code}\n})()`, context);
  } catch {
    // A snippet that throws did nothing the stub saw; only effects count.
  }
  for (const [name, value] of before) {
    if (context[name] !== value) {
      effects.push(`global ${name} changed`);
    }
  }
  const extra = Object.keys(context).filter(name => !(name in globals));
  return [...effects, ...extra.map(name => `global ${name} created`)];
}

describe('plain-read oracle', () => {
  const fixtureReads = [...fixture.ordinary, ...fixture.onPage, ...fixture.pendingSwiftPort]
    .filter(c => c.tool === 'run_js' && c.kind === null && c.action === 'read' && STEP_PAGE.test(c.context.pageUrl))
    .map(c => [c.label, (c.args as { code: string }).code] as const);
  const reads = [...fixtureReads, ...EXTRA_READS.map(code => [code, code] as const)];

  it('has rows to run', () => {
    expect(fixtureReads.length).toBeGreaterThan(3);
  });

  it.each(reads)('%s writes nothing and calls nothing', (_label, code) => {
    expect(yourStepOf('run_js', { code }, CHECKOUT)).toBeUndefined();
    expect(runOnStubPage(code)).toEqual([]);
  });

  it.each(ATTACKS.map(code => [code] as const))('the oracle sees an effect in %j, and the check hands it over', code => {
    expect(runOnStubPage(code)).not.toEqual([]);
    expect(yourStepOf('run_js', { code }, CHECKOUT)).toBe('payment');
  });
});

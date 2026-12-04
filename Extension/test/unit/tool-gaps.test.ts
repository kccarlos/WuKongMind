// @vitest-environment happy-dom

// Smaller tool gaps (findings 9 and 11 of the model eval): press_key reports a reaction, a 529 overload is retried once,
// the error card has a Retry button, the summarize wrapper tags are stripped, and rule 10 allows a format request.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAgentSystemPrompt } from '@/background/agent-loop';
import { handlePageBridgeMessage, readPage, resetPageBridgeState } from '@/content/page-bridge-core';
import { ProviderRegistry } from '@/services/ai';
import { ConfigStore } from '@/services/storage/config-store';
import { LOCALES, setLocale } from '@/shared/locales/i18n';
import { stripUntrustedWrapper } from '@/shared/tools/untrusted-content';
import type { AIRequest, AIStreamEvent } from '@/shared/types';
import { AIProviderError } from '@/shared/types';
import { createErrorBannerElement } from '@/sidepanel/components/ErrorBanner';
import { createFakeStorageHarness } from './_helpers/fake-storage';

afterEach(() => {
  vi.unstubAllGlobals();
  setLocale('auto');
  document.body.replaceChildren();
  resetPageBridgeState();
  vi.restoreAllMocks();
});

async function pressOn(html: string, ref: string, key: string): Promise<Record<string, unknown>> {
  // Chrome gives content scripts chrome.dom.openOrClosedShadowRoot; happy-dom only knows open roots.
  vi.stubGlobal('chrome', { dom: { openOrClosedShadowRoot: (el: Element) => el.shadowRoot } });
  document.body.innerHTML = html;
  const read = await readPage({ mode: 'interactive' }, document);
  const n = Number(
    read.content
      .split('\n')
      .find(line => line.includes(ref))
      ?.match(/\[(\d+)\]/)?.[1]
  );
  // happy-dom has no layout: give the button a box and make it the element at its centre.
  const button = document.getElementById('b') as HTMLElement;
  vi.spyOn(button, 'getBoundingClientRect').mockReturnValue({
    left: 10,
    top: 20,
    width: 100,
    height: 40,
    x: 10,
    y: 20,
    right: 110,
    bottom: 60,
    toJSON: () => ({})
  });
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => button });
  const described = await handlePageBridgeMessage(
    { action: 'pageBridge.describeRef', payload: { ref: n, scope: read.refScope, submit: false } },
    document
  );
  const target = described.success ? String(described.data) : '';
  const res = await handlePageBridgeMessage(
    { action: 'pageBridge.pressKey', payload: { ref: n, scope: read.refScope, key, target } },
    document
  );
  return (res.success ? res.data : res) as Record<string, unknown>;
}

describe('press_key reports a reaction', () => {
  it('Escape closing a dialog is a DOM reaction', async () => {
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') document.getElementById('dlg')?.remove();
    });
    const result = await pressOn('<div id="dlg" role="dialog"><button id="b">Close me</button></div><p>after</p>', 'id="b"', 'Escape');
    expect(result.reacted).toBe('dom');
  });

  it('a key nothing reacts to says none', async () => {
    const result = await pressOn('<button id="b">Quiet</button>', 'id="b"', 'a');
    expect(result.reacted).toBe('none');
  });
});

describe('stripUntrustedWrapper', () => {
  it('removes the wrapper tags a model copied from a tool result, and nothing else', () => {
    expect(stripUntrustedWrapper('<untrusted_web_content tool="read_page">\nHello world\n</untrusted_web_content>')).toBe('Hello world');
    expect(stripUntrustedWrapper('A <untrusted_web_content tool="x">B</untrusted_web_content> C')).toBe('A B C');
    expect(stripUntrustedWrapper('Plain <b>text</b>')).toBe('Plain <b>text</b>');
  });
});

describe('system rule 10', () => {
  it('still bans restating the card for a plain request, and allows a requested format through `instructions`', () => {
    const prompt = buildAgentSystemPrompt({ registeredToolNames: ['summarize_topic', 'read_page'], locale: 'en' });
    const rule = prompt.split('\n').find(line => line.startsWith('10. Summarizing:')) ?? '';
    expect(rule).toContain('Do not restate the summary card');
    expect(rule).toMatch(/format.*`instructions`/);
  });
});

function registryWith(streams: Array<() => AsyncIterable<AIStreamEvent>>, retryDelayMs = 0) {
  const harness = createFakeStorageHarness();
  const configStore = new ConfigStore({ sync: harness.sync, local: harness.local, session: harness.session, onChanged: harness.onChanged });
  let call = 0;
  const builtInAI = { streamChat: vi.fn(() => (streams[Math.min(call++, streams.length - 1)] as () => AsyncIterable<AIStreamEvent>)()) };
  const registry = new ProviderRegistry({ configStore, builtInAI: builtInAI as never, retryDelayMs });
  const run = async (signal?: AbortSignal): Promise<AIStreamEvent[]> => {
    const out: AIStreamEvent[] = [];
    const request = {
      providerId: 'chromeBuiltin',
      modelId: 'automatic',
      role: 'agent',
      systemPrompt: '',
      messages: [],
      signal
    } satisfies AIRequest;
    for await (const ev of registry.streamChat(request)) {
      out.push(ev);
    }
    return out;
  };
  return { run, builtInAI };
}

const overloaded = (): AIProviderError =>
  new AIProviderError('Anthropic overloaded: busy', { code: 'SERVER_ERROR', providerId: 'anthropic', retryable: true, status: 529 });
// biome-ignore lint/correctness/useYield: throws before yielding, like a 529 response.
const throwsOverloaded = async function* (): AsyncGenerator<AIStreamEvent> {
  throw overloaded();
};
const ok = async function* (): AsyncGenerator<AIStreamEvent> {
  yield { type: 'text_delta', text: 'Fine.' };
  yield { type: 'done' };
};

describe('overloaded provider (529) is retried once', () => {
  it('a thrown 529 before any output is retried once with a delay, and the answer comes through', async () => {
    const t = registryWith([throwsOverloaded, ok], 20);
    const started = Date.now();
    const events = await t.run();
    expect(t.builtInAI.streamChat).toHaveBeenCalledTimes(2);
    expect(events.some(e => e.type === 'text_delta')).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
  });

  it('an error event that says overloaded is retried too', async () => {
    const errorEvent = async function* (): AsyncGenerator<AIStreamEvent> {
      yield { type: 'error', error: 'Anthropic overloaded: busy', code: 'SERVER_ERROR', retryable: true };
    };
    const t = registryWith([errorEvent, ok]);
    const events = await t.run();
    expect(t.builtInAI.streamChat).toHaveBeenCalledTimes(2);
    expect(events.some(e => e.type === 'error')).toBe(false);
  });

  it('a second 529 is reported, not retried again; other errors are never retried', async () => {
    const twice = registryWith([throwsOverloaded, throwsOverloaded, ok]);
    await expect(twice.run()).rejects.toMatchObject({ status: 529 });
    expect(twice.builtInAI.streamChat).toHaveBeenCalledTimes(2);
    // biome-ignore lint/correctness/useYield: throws before yielding.
    const auth = async function* (): AsyncGenerator<AIStreamEvent> {
      throw new AIProviderError('bad key', { code: 'AUTH_ERROR', providerId: 'anthropic', retryable: false, status: 401 });
    };
    const other = registryWith([auth, ok]);
    await expect(other.run()).rejects.toMatchObject({ code: 'AUTH_ERROR' });
    expect(other.builtInAI.streamChat).toHaveBeenCalledTimes(1);
  });

  it('does not retry once text has already streamed, and a stop during the wait ends it', async () => {
    const partial = async function* (): AsyncGenerator<AIStreamEvent> {
      yield { type: 'text_delta', text: 'Half' };
      throw overloaded();
    };
    const t = registryWith([partial, ok]);
    await expect(t.run()).rejects.toMatchObject({ status: 529 });
    expect(t.builtInAI.streamChat).toHaveBeenCalledTimes(1);

    const stopper = new AbortController();
    const waiting = registryWith([throwsOverloaded, ok], 5_000);
    const pending = waiting.run(stopper.signal);
    setTimeout(() => stopper.abort(), 10);
    await expect(pending).rejects.toBeTruthy();
    expect(waiting.builtInAI.streamChat).toHaveBeenCalledTimes(1);
  });
});

describe('error banner with Retry', () => {
  it('is an alert with the message and a named Retry button that calls back once', () => {
    const onRetry = vi.fn();
    const banner = createErrorBannerElement({ message: 'Anthropic overloaded: busy', onRetry }, document);
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('Anthropic overloaded: busy');
    const button = banner.querySelector('button');
    expect(button?.textContent).toBe('Try again');
    expect(button?.getAttribute('data-testid')).toBe('error-retry');
    button?.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('has no button without a retry callback, and is localised', () => {
    expect(createErrorBannerElement({ message: 'x' }, document).querySelector('button')).toBeNull();
    setLocale('zh-CN');
    expect(createErrorBannerElement({ message: 'x', onRetry: () => undefined }, document).querySelector('button')?.textContent).toBe(
      LOCALES['zh-CN']['common.retry']
    );
  });

  it('disables itself after a click so a double click sends once', () => {
    const onRetry = vi.fn();
    const button = createErrorBannerElement({ message: 'x', onRetry }, document).querySelector('button') as HTMLButtonElement;
    button.click();
    button.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
  });
});

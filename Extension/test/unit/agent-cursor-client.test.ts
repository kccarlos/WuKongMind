import { describe, expect, it, vi } from 'vitest';
import { type ChromeToolsApi, hideAgentCursor, sendPageBridgeMessage, withAgentMarksHidden } from '@/background/tools/page-bridge-client';

const click = { action: 'pageBridge.click', payload: { ref: 1, scope: 's', target: 't' } } as const;

/** A tab whose page answers each action when `answer` says so; `log` lists what it was sent, without the pings. */
function page(answer: (action: string) => Promise<unknown> | unknown = () => undefined) {
  const log: string[] = [];
  const api: ChromeToolsApi = {
    tabs: {
      get: async () => ({ id: 1, url: 'https://example.com/' }),
      sendMessage: async (tabId: number, message: unknown) => {
        const { action, payload } = message as { action: string; payload?: { visible?: boolean; stop?: true } };
        if (action === 'pageBridge.agentCursor') log.push(`${tabId}:${payload?.stop ? 'stop' : payload?.visible ? 'show' : 'hide'}`);
        else if (action !== 'pageBridge.ping') log.push(`${tabId}:${action.replace('pageBridge.', '')}`);
        await answer(action);
        return { success: true, data: { url: 'https://example.com/' } };
      }
    }
  };
  return { api, log };
}

describe('agent pointer, background side', () => {
  it('tells the page at once when the run is stopped while an action is on its way there', async () => {
    const run = new AbortController();
    const { api, log } = page(action => (action === 'pageBridge.click' ? new Promise(() => {}) : undefined));
    const action = sendPageBridgeMessage(21, click, api, run.signal);
    await expect.poll(() => log).toEqual(['21:click']);
    run.abort();
    await expect(action).rejects.toMatchObject({ name: 'AbortError' });
    expect(log).toEqual(['21:click', '21:stop']);
  });

  it('sends no action when the run is stopped while the page is being reached', async () => {
    const run = new AbortController();
    const { api, log } = page(action => {
      if (action === 'pageBridge.ping') run.abort();
    });
    await expect(sendPageBridgeMessage(22, click, api, run.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(log).toEqual([]);
  });

  it('takes the pointer off every tab of the run that ended, and off no other run’s tab', async () => {
    const [ended, other] = [new AbortController().signal, new AbortController().signal];
    const { api, log } = page();
    await sendPageBridgeMessage(31, click, api, ended);
    await sendPageBridgeMessage(32, { action: 'pageBridge.hover', payload: { ref: 1, scope: 's' } }, api, ended);
    await sendPageBridgeMessage(33, click, api, other);
    log.length = 0;
    await hideAgentCursor(ended, api);
    await hideAgentCursor(ended, api);
    expect(log.sort()).toEqual(['31:hide', '32:hide']);
    await hideAgentCursor(other, api);
  });

  it('is hidden around a capture and shown after, until its run ends', async () => {
    const { signal } = new AbortController();
    const { api, log } = page();
    await sendPageBridgeMessage(41, { action: 'pageBridge.type', payload: { ref: 1, scope: 's', target: 't', text: 'a' } }, api, signal);
    log.length = 0;
    await withAgentMarksHidden(41, api, async () => log.push('capture'));
    expect(log).toEqual(['41:hide', 'capture', '41:show']);

    // The run ends while the picture is taken: the pointer stays away.
    log.length = 0;
    await withAgentMarksHidden(41, api, async () => hideAgentCursor(signal, api));
    expect(log).toEqual(['41:hide', '41:hide']);

    // Asked even in a tab the background knows nothing about (it may have restarted), but shown again only in a run's.
    log.length = 0;
    await withAgentMarksHidden(42, api, async () => log.push('capture'));
    expect(log).toEqual(['42:hide', 'capture']);
  });

  it('does not wait for a page that never answers', async () => {
    vi.useFakeTimers();
    try {
      const { api } = page(action => (action === 'pageBridge.agentCursor' ? new Promise(() => {}) : undefined));
      const captured = withAgentMarksHidden(51, api, async () => 'png');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await captured).toBe('png');
    } finally {
      vi.useRealTimers();
    }
  });
});

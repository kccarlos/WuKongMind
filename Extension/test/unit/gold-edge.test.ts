// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { setGoldEdge as drawEdge } from '@/content/page-bridge-core';
import { type ChromeToolsApi, sendPageBridgeMessage, setGoldEdge, withAgentMarksHidden } from '@/background/tools/page-bridge-client';

function fakeApi(sent: boolean[]): ChromeToolsApi {
  return {
    tabs: {
      get: async () => ({ id: 7, url: 'https://example.com/' }),
      sendMessage: async (_id: number, message: unknown) => {
        const m = message as { action: string; payload?: { visible: boolean } };
        if (m.action === 'pageBridge.goldEdge') {
          sent.push(m.payload?.visible === true);
        }
        return { success: true, data: { ready: true } };
      }
    }
  };
}

describe('gold edge', () => {
  it('is hidden around a capture and restored after, only for marked tabs', async () => {
    const sent: boolean[] = [];
    const api = fakeApi(sent);
    expect(await withAgentMarksHidden(7, api, async () => 'unmarked')).toBe('unmarked');
    expect(sent).toEqual([]);

    await setGoldEdge(7, true, api);
    await withAgentMarksHidden(7, api, async () => 'png');
    await setGoldEdge(7, false, api);
    await setGoldEdge(7, false, api);
    expect(sent).toEqual([true, false, true, false]);
  });

  it('draws one inert, inline-styled 2px element and removes it', () => {
    drawEdge(true);
    drawEdge(true);
    const edges = document.querySelectorAll('[data-wukong-gold-edge]');
    expect(edges).toHaveLength(1);
    const el = edges[0] as HTMLElement;
    expect(el.style.getPropertyValue('pointer-events')).toBe('none');
    expect(el.style.getPropertyValue('border')).toContain('2px solid');
    drawEdge(false);
    expect(document.querySelector('[data-wukong-gold-edge]')).toBeNull();
  });

  it('clears the target outline before a capture after a page action, whether or not the tab has the gold edge', async () => {
    const log: string[] = [];
    const api: ChromeToolsApi = {
      tabs: {
        get: async () => ({ id: 9, url: 'https://example.com/' }),
        sendMessage: async (_id: number, message: unknown) => {
          const m = message as { action: string; payload?: { visible?: boolean } };
          if (m.action !== 'pageBridge.ping') {
            log.push(m.action === 'pageBridge.goldEdge' ? `edge:${m.payload?.visible}` : m.action);
          }
          return { success: true, data: { ready: true } };
        }
      }
    };
    // No click, key press or hover on the tab yet: nothing can be drawn, so no message is sent.
    await withAgentMarksHidden(9, api, async () => log.push('capture'));
    expect(log).toEqual(['capture']);

    for (const action of ['pageBridge.click', 'pageBridge.pressKey', 'pageBridge.hover'] as const) {
      log.length = 0;
      const request = { action, payload: { ref: 1, scope: 's', target: 't', key: 'a' } } as Parameters<typeof sendPageBridgeMessage>[1];
      await sendPageBridgeMessage(9, request, api);
      await withAgentMarksHidden(9, api, async () => log.push('capture'));
      expect(log).toEqual([action, 'pageBridge.clearTargetOutline', 'capture']);
    }

    log.length = 0;
    await setGoldEdge(9, true, api);
    log.length = 0;
    await withAgentMarksHidden(9, api, async () => log.push('capture'));
    await setGoldEdge(9, false, api);
    expect(log).toEqual(['pageBridge.clearTargetOutline', 'edge:false', 'capture', 'edge:true', 'edge:false']);
  });
});

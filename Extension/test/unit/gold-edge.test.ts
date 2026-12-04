// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { setGoldEdge as drawEdge } from '@/content/page-bridge-core';
import { type ChromeToolsApi, setGoldEdge, withGoldEdgeHidden } from '@/background/tools/page-bridge-client';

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
    expect(await withGoldEdgeHidden(7, api, async () => 'unmarked')).toBe('unmarked');
    expect(sent).toEqual([]);

    await setGoldEdge(7, true, api);
    await withGoldEdgeHidden(7, api, async () => 'png');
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
});

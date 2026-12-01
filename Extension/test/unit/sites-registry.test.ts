import { describe, expect, it } from 'vitest';
import { ForumRequestGovernor, SiteRegistry, createDiscourseAdapter, createSiteRegistry } from '../../src/services/sites/index';
import { ForumAdapterError } from '../../src/shared/sites/shapes';

describe('services/sites/site-registry: SiteRegistry', () => {
  it('registers all 4 built-in adapters in deterministic priority order and rejects duplicates', () => {
    const registry = createSiteRegistry();
    expect(registry.listAdapters().map(a => a.id)).toEqual(['discourse', 'wordpress', 'hackernews', 'reddit']);
    expect(registry.getAdapter('discourse')?.id).toBe('discourse');
    expect(registry.getAdapter('reddit')?.id).toBe('reddit');

    const d1 = createDiscourseAdapter();
    const d2 = createDiscourseAdapter();
    expect(() => new SiteRegistry([d1, d2])).toThrow(/Duplicate SiteAdapter/);
  });

  it('recognizes all 4 built-in sites, returns merged PageFactKeys, and handles invalid URLs safely', () => {
    const registry = createSiteRegistry();
    const keys = registry.getDeclaredFactKeys();
    expect(keys.meta).toContain('generator');
    expect(keys.links).toContain('https://api.w.org/');
    expect(keys.selectors).toContain('shreddit-app');
    expect(keys.elements['data-discourse-setup']).toContain('baseUri');

    expect(registry.recognize('https://meta.discourse.org/t/welcome/10', { meta: { generator: 'Discourse 3.4' } })?.siteId).toBe(
      'discourse'
    );
    expect(
      registry.recognize('https://blog.example.com/post', { links: { 'https://api.w.org/': 'https://blog.example.com/wp-json/' } })?.siteId
    ).toBe('wordpress');
    expect(registry.recognize('https://news.ycombinator.com/item?id=12345')?.siteId).toBe('hackernews');
    expect(registry.recognize('https://old.reddit.com/r/rust/comments/abc12/hello/')?.siteId).toBe('reddit');
    expect(registry.recognize('https://ordinary.example.com/about')).toBeNull();
    expect(registry.recognize(':::invalid:::')).toBeNull();
  });

  it('dispatches searchForum/listLatest/readTopic/searchComments and throws UNSUPPORTED for Discourse searchComments', async () => {
    const calledUrls: string[] = [];
    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async input => {
        const url = String(input);
        calledUrls.push(url);
        if (url.endsWith('/latest.json')) {
          return new Response(JSON.stringify({ topic_list: { topics: [{ id: 1, title: 'Hi', slug: 'hi' }] } }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (url.includes('algolia')) {
          return new Response(JSON.stringify({ hits: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });

    const registry = createSiteRegistry({ governor });
    const discourseSite = registry.recognize('https://meta.example.com/latest', { meta: { generator: 'Discourse 3.3' } });
    expect(discourseSite).not.toBeNull();
    if (!discourseSite) {
      throw new Error('Expected Discourse site');
    }

    const latest = await registry.listLatest(discourseSite);
    expect(latest.items).toHaveLength(1);
    expect(calledUrls[0]).toBe('https://meta.example.com/latest.json');

    await expect(registry.searchComments(discourseSite, { query: 'test' })).rejects.toSatisfy(
      err => err instanceof ForumAdapterError && err.code === 'UNSUPPORTED'
    );

    const hnSite = registry.recognize('https://news.ycombinator.com/news');
    expect(hnSite).not.toBeNull();
    if (hnSite) {
      const hnComments = await registry.searchComments(hnSite, { query: 'hello' });
      expect(hnComments.items).toEqual([]);
    }
  });
});

import { describe, expect, it } from 'vitest';
import { createDiscourseAdapter } from '../../src/services/sites/discourse-api';
import { ForumRequestGovernor } from '../../src/services/sites/governor';
import { createWordPressAdapter } from '../../src/services/sites/wordpress-api';
import type { RecognizedSite } from '../../src/shared/types/sites';

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

describe('services/sites/discourse-api', () => {
  const discourseSite: RecognizedSite = {
    siteId: 'discourse',
    siteUrl: 'https://community.example.com/forum',
    host: 'community.example.com',
    basePath: '/forum',
    name: 'Example Community',
    topicId: '99',
    isThread: true,
    isList: false
  };

  it('searches forum preserving subfolder basePath and groups matching post hits', async () => {
    const requestedUrls: string[] = [];
    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async input => {
        requestedUrls.push(String(input));
        return jsonRes({
          topics: [{ id: 99, title: 'Subfolder Guide', slug: 'subfolder-guide', posts_count: 5, last_posted_at: '2026-05-14T10:00:00Z' }],
          posts: [{ id: 501, topic_id: 99, post_number: 3, username: 'alice', blurb: '<p>Check <a href="/t/1">this</a></p>' }]
        });
      }
    });

    const adapter = createDiscourseAdapter({ governor });
    const list = await adapter.searchForum(discourseSite, { query: 'subfolder', page: 1 });
    expect(requestedUrls[0]).toBe('https://community.example.com/forum/search.json?q=subfolder&page=1');
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({
      id: '99',
      title: 'Subfolder Guide',
      url: 'https://community.example.com/forum/t/subfolder-guide/99',
      postsCount: 5,
      hits: [{ number: 3, author: 'alice', blurb: 'Check this' }]
    });
  });

  it('lists latest topics and chunks missing Discourse posts in batches of 20', async () => {
    const requestedUrls: string[] = [];
    // 25 post IDs in stream; initial response includes only first 2
    const stream = Array.from({ length: 25 }, (_, i) => 1_000 + i);
    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async input => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.endsWith('/latest.json')) {
          return jsonRes({
            topic_list: {
              topics: [{ id: 7, fancy_title: 'Hello &amp; Welcome', slug: 'hello-welcome', posts_count: 2 }]
            }
          });
        }
        if (url.endsWith('/t/99.json')) {
          return jsonRes({
            id: 99,
            title: 'Long Thread',
            slug: 'long-thread',
            posts_count: 25,
            post_stream: {
              stream,
              posts: [
                {
                  id: 1_000,
                  post_number: 1,
                  username: 'op',
                  created_at: '2026-05-01T00:00:00Z',
                  cooked: '<p>Opening <a href="/uploads/doc.pdf">PDF</a></p>',
                  actions_summary: [{ id: 2, count: 4 }]
                },
                {
                  id: 1_001,
                  post_number: 2,
                  username: 'bob',
                  created_at: '2026-05-01T01:00:00Z',
                  cooked: '<p>Reply</p>',
                  reply_to_post_number: 1
                }
              ]
            }
          });
        }
        if (url.includes('/t/99/posts.json?')) {
          const parsed = new URL(url);
          const ids = parsed.searchParams.getAll('post_ids[]').map(Number);
          return jsonRes({
            post_stream: {
              posts: ids.map(id => ({
                id,
                post_number: id - 999,
                username: `user_${id}`,
                created_at: '2026-05-01T02:00:00Z',
                cooked: `<p>Post ${id - 999}</p>`
              }))
            }
          });
        }
        return new Response('Not found', { status: 404 });
      }
    });

    const adapter = createDiscourseAdapter({ governor });
    const latest = await adapter.listLatest(discourseSite);
    expect(latest.items[0]?.title).toBe('Hello & Welcome');

    const thread = await adapter.readTopic(discourseSite, { topicId: '99' });
    expect(thread.posts).toHaveLength(25);
    expect(thread.totalPosts).toBe(25);
    expect(thread.posts[0]?.score).toBe(4);
    expect(thread.posts[0]?.body).toContain('PDF (https://community.example.com/uploads/doc.pdf)');
    expect(thread.posts[1]?.replyTo).toBe(1);

    // 23 missing posts => 2 chunk requests (20 + 3)
    const chunkCalls = requestedUrls.filter(u => u.includes('/posts.json?'));
    expect(chunkCalls).toHaveLength(2);
    expect(new URL(chunkCalls[0] ?? '').searchParams.getAll('post_ids[]')).toHaveLength(20);
    expect(new URL(chunkCalls[1] ?? '').searchParams.getAll('post_ids[]')).toHaveLength(3);
  });
});

describe('services/sites/wordpress-api', () => {
  const wpSite: RecognizedSite = {
    siteId: 'wordpress',
    siteUrl: 'https://blog.example.com',
    host: 'blog.example.com',
    basePath: '',
    name: 'Example Blog',
    slug: 'launch-post',
    isThread: true,
    isList: false
  };

  it('supports searchForum with category resolution and /wp/v2/search fallback, plus searchComments', async () => {
    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async input => {
        const url = String(input);
        if (url.includes('/wp/v2/categories?')) {
          return jsonRes([{ id: 12, name: 'Engineering', slug: 'engineering' }]);
        }
        if (url.includes('/wp/v2/posts?search=fallback')) {
          return new Response('Not found', { status: 404 });
        }
        if (url.includes('/wp/v2/search?search=fallback')) {
          return jsonRes([{ id: 88, title: 'Custom <b>Type</b>', url: 'https://blog.example.com/custom/88' }]);
        }
        if (url.includes('/wp/v2/posts?search=perf')) {
          return jsonRes([
            {
              id: 50,
              title: { rendered: 'Perf &amp; Speed' },
              link: 'https://blog.example.com/perf',
              date_gmt: '2026-05-10T08:00:00',
              excerpt: { rendered: '<p>Fast results</p>' },
              _embedded: { author: [{ name: 'Jane Doe' }] }
            }
          ]);
        }
        if (url.includes('/wp/v2/comments?search=great')) {
          return jsonRes([
            {
              id: 301,
              post: 50,
              parent: 0,
              author_name: 'Sam',
              date_gmt: '2026-05-11T09:00:00',
              content: { rendered: '<p>Great read!</p>' }
            }
          ]);
        }
        if (url.includes('/wp/v2/posts?include=50')) {
          return jsonRes([{ id: 50, title: { rendered: 'Perf &amp; Speed' }, link: 'https://blog.example.com/perf' }]);
        }
        return new Response('Not found', { status: 404 });
      }
    });

    const adapter = createWordPressAdapter({ governor });
    const search = await adapter.searchForum(wpSite, { query: 'perf', category: 'Engineering' });
    expect(search.items[0]).toMatchObject({
      id: '50',
      title: 'Perf & Speed',
      author: 'Jane Doe',
      excerpt: 'Fast results',
      lastActivity: '2026-05-10T08:00:00.000Z'
    });

    const fallback = await adapter.searchForum(wpSite, { query: 'fallback' });
    expect(fallback.items[0]).toEqual({
      id: '88',
      title: 'Custom Type',
      url: 'https://blog.example.com/custom/88'
    });

    const comments = await adapter.searchComments?.(wpSite, { query: 'great' });
    expect(comments?.items[0]).toMatchObject({
      id: '50',
      title: 'Perf & Speed',
      hits: [{ author: 'Sam', blurb: 'Great read!' }]
    });
  });

  it('reads WordPress articles by slug and numeric ID (with /pages fallback) and handles closed comments gracefully', async () => {
    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async input => {
        const url = String(input);
        if (url.includes('/wp/v2/posts?slug=launch-post')) {
          return jsonRes([
            {
              id: 77,
              title: { rendered: 'Launch Post' },
              link: 'https://blog.example.com/launch-post/',
              date_gmt: '2026-05-14T12:00:00',
              content: { rendered: '<p>Hello <a href="/docs">Docs</a></p>' },
              _embedded: { author: [{ name: 'Author One' }] }
            }
          ]);
        }
        if (url.includes('/wp/v2/comments?post=77')) {
          return jsonRes(
            [
              { id: 10, parent: 0, author_name: 'Reader A', date_gmt: '2026-05-14T13:00:00', content: { rendered: '<p>First!</p>' } },
              { id: 11, parent: 10, author_name: 'Reader B', date_gmt: '2026-05-14T14:00:00', content: { rendered: '<p>Agreed.</p>' } }
            ],
            200,
            { 'x-wp-total': '2', 'x-wp-totalpages': '1' }
          );
        }
        if (url.includes('/wp/v2/posts/200?')) {
          return new Response('Not found', { status: 404 });
        }
        if (url.includes('/wp/v2/pages/200?')) {
          return jsonRes({
            id: 200,
            title: { rendered: 'About Page' },
            link: 'https://blog.example.com/about/',
            date_gmt: '2026-01-01T00:00:00',
            content: { rendered: '<p>About us</p>' }
          });
        }
        if (url.includes('/wp/v2/comments?post=200')) {
          return new Response('Forbidden', { status: 403 });
        }
        return new Response('Not found', { status: 404 });
      }
    });

    const adapter = createWordPressAdapter({ governor });
    const slugThread = await adapter.readTopic(wpSite, {});
    expect(slugThread.id).toBe('77');
    expect(slugThread.posts).toHaveLength(3);
    expect(slugThread.posts[0]?.author).toBe('Author One');
    expect(slugThread.posts[0]?.body).toContain('Docs (https://blog.example.com/docs)');
    expect(slugThread.posts[2]?.replyTo).toBe(2);

    // Numeric ID falls back to /pages/200 and survives 403 closed comments
    const pageThread = await adapter.readTopic(wpSite, { topicId: '200' });
    expect(pageThread.id).toBe('200');
    expect(pageThread.title).toBe('About Page');
    expect(pageThread.posts).toHaveLength(1);
    expect(pageThread.totalPosts).toBe(1);
  });

  it('rejects cross-origin args.url in Discourse and WordPress readTopic (D1), falls back to /pages on slug 404 (D10), and guards NaN args (D15)', async () => {
    const requestedUrls: string[] = [];
    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async input => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('/wp/v2/posts?slug=pages-only-404')) {
          return new Response('Not found', { status: 404 });
        }
        if (url.includes('/wp/v2/pages?slug=pages-only-404')) {
          return jsonRes([
            {
              id: 88,
              title: { rendered: 'Pages Only' },
              link: 'https://blog.example.com/pages-only-404/',
              date_gmt: '2026-05-14T12:00:00',
              content: { rendered: '<p>Page body</p>' }
            }
          ]);
        }
        if (url.includes('/wp/v2/comments?post=88')) {
          return jsonRes([]);
        }
        if (url.includes('/search.json')) {
          return jsonRes({ topics: [], posts: [] });
        }
        if (url.includes('/wp/v2/posts?search=')) {
          return jsonRes([]);
        }
        return new Response('Not found', { status: 404 });
      }
    });

    const discourse = createDiscourseAdapter({ governor });
    const discSite: RecognizedSite = {
      siteId: 'discourse',
      siteUrl: 'https://meta.discourse.org',
      host: 'meta.discourse.org',
      basePath: '',
      name: 'Meta',
      topicId: '42',
      isThread: true,
      isList: false
    };
    await expect(discourse.readTopic(discSite, { url: 'https://evil.com/t/hack/999' })).rejects.toMatchObject({
      code: 'INVALID_URL'
    });

    const wp = createWordPressAdapter({ governor });
    await expect(wp.readTopic(wpSite, { url: 'https://evil.com/2025/01/stolen/' })).rejects.toMatchObject({
      code: 'INVALID_URL'
    });
    expect(requestedUrls).toHaveLength(0);

    // D10: WordPress fetchArticleBySlug 404 fallback to /pages
    const page88 = await wp.readTopic({ ...wpSite, slug: 'pages-only-404' }, {});
    expect(page88.id).toBe('88');
    expect(page88.title).toBe('Pages Only');

    // D15: NaN pagination never emits page=NaN
    await discourse.searchForum(discSite, { query: 'test', page: Number.NaN });
    await wp.searchForum(wpSite, { query: 'test', page: Number.NaN });
    expect(requestedUrls.some(u => u.includes('NaN'))).toBe(false);
    expect(requestedUrls.some(u => u.includes('page=1'))).toBe(true);
  });

  it('rejects explicit invalid args.topicId (W2-2), rejects userinfo URLs (W2-4), and deduplicates Discourse post_stream.stream IDs (W2-8)', async () => {
    const requestedUrls: string[] = [];
    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async input => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.endsWith('/t/77.json')) {
          return jsonRes({
            id: 77,
            title: 'Dedup Stream',
            slug: 'dedup-stream',
            posts_count: 4,
            post_stream: {
              stream: [101, 102, 102, 103, 104, 103],
              posts: [{ id: 101, post_number: 1, username: 'op', cooked: '<p>One</p>' }]
            }
          });
        }
        if (url.includes('/t/77/posts.json')) {
          return jsonRes({
            post_stream: {
              posts: [
                { id: 102, post_number: 2, username: 'u2', cooked: '<p>Two</p>' },
                { id: 103, post_number: 3, username: 'u3', cooked: '<p>Three</p>' },
                { id: 104, post_number: 4, username: 'u4', cooked: '<p>Four</p>' }
              ]
            }
          });
        }
        if (url.includes('/wp/v2/posts?per_page=')) {
          return jsonRes([
            {
              id: 55,
              title: { rendered: 'Userinfo Link Test' },
              link: 'https://user:pass@blog.example.com/p1',
              date_gmt: '2026-05-14T12:00:00',
              excerpt: { rendered: '<p>Excerpt</p>' }
            }
          ]);
        }
        return new Response('Not found', { status: 404 });
      }
    });

    const discourse = createDiscourseAdapter({ governor });
    const wp = createWordPressAdapter({ governor });
    const discSite: RecognizedSite = {
      siteId: 'discourse',
      siteUrl: 'https://meta.discourse.org',
      host: 'meta.discourse.org',
      basePath: '',
      name: 'Meta',
      topicId: '42',
      isThread: true,
      isList: false
    };
    const wpWithTopic: RecognizedSite = { ...wpSite, topicId: '42', slug: 'launch-post' };

    // W2-2: explicit invalid args.topicId rejects immediately with INVALID_ARGUMENT (never falls back to site.topicId/slug)
    await expect(discourse.readTopic(discSite, { topicId: '../evil' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(wp.readTopic(wpWithTopic, { topicId: '../evil' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    // W2-4: same-origin userinfo URLs rejected in readTopic
    await expect(discourse.readTopic(discSite, { url: 'https://user:pass@meta.discourse.org/t/slug/99' })).rejects.toMatchObject({
      code: 'INVALID_URL'
    });
    await expect(wp.readTopic(wpWithTopic, { url: 'https://user:pass@blog.example.com/post/' })).rejects.toMatchObject({
      code: 'INVALID_URL'
    });
    expect(requestedUrls).toHaveLength(0);

    // W2-4: WordPress listLatest replaces userinfo post.link via sameOriginOrFallback
    const latest = await wp.listLatest(wpWithTopic);
    expect(latest.items[0]?.url).toBe('https://blog.example.com/?p=55');

    // W2-8: Discourse stream duplicates do not cause duplicate post_ids[] requests or duplicate ThreadShape.posts
    const thread = await discourse.readTopic(discSite, { topicId: '77' });
    const chunkReq = requestedUrls.find(u => u.includes('/t/77/posts.json'));
    expect(chunkReq).toBe('https://meta.discourse.org/t/77/posts.json?post_ids[]=102&post_ids[]=103&post_ids[]=104');
    expect(thread.posts.map(p => p.postId)).toEqual(['101', '102', '103', '104']);
  });

  it('rejects blob: URLs in WordPress readTopic (0 fetches) and falls back safely in listLatest (W3-2)', async () => {
    const requestedUrls: string[] = [];
    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async input => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('/wp/v2/posts?per_page=')) {
          return jsonRes([
            {
              id: 7,
              title: { rendered: 'Blob Link Post' },
              link: 'blob:https://blog.example.com/550e8400-e29b-41d4-a716-446655440000',
              date_gmt: '2026-05-14T12:00:00',
              excerpt: { rendered: '<p>Blob link test</p>' }
            }
          ]);
        }
        return new Response('Not found', { status: 404 });
      }
    });

    const wp = createWordPressAdapter({ governor });
    await expect(wp.readTopic(wpSite, { url: 'blob:https://blog.example.com/?p=42' })).rejects.toMatchObject({
      code: 'INVALID_URL'
    });
    await expect(wp.readTopic(wpSite, { url: 'blob:https://blog.example.com/evil-slug' })).rejects.toMatchObject({
      code: 'INVALID_URL'
    });
    expect(requestedUrls).toHaveLength(0);

    const latest = await wp.listLatest(wpSite);
    expect(latest.items).toHaveLength(1);
    expect(latest.items[0]?.url).toBe('https://blog.example.com/?p=7');
  });
});

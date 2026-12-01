import { describe, expect, it } from 'vitest';
import { ForumRequestGovernor } from '../../src/services/sites/governor';
import { createHackerNewsAdapter } from '../../src/services/sites/hackernews-api';
import { createRedditAdapter } from '../../src/services/sites/reddit-api';
import type { RecognizedSite } from '../../src/shared/types/sites';

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

describe('services/sites/hackernews-api', () => {
  const hnSite: RecognizedSite = {
    siteId: 'hackernews',
    siteUrl: 'https://news.ycombinator.com',
    host: 'news.ycombinator.com',
    basePath: '',
    name: 'Hacker News',
    topicId: '100',
    isThread: true,
    isList: false,
    listKind: 'top'
  };

  it('lists latest stories skipping dead/deleted items and reads bounded BFS/DFS comment trees', async () => {
    const items = new Map<number, Record<string, unknown>>([
      [
        100,
        {
          id: 100,
          type: 'story',
          by: 'pg',
          time: 1_750_000_000,
          title: 'Show HN: Test',
          url: 'https://demo.example',
          text: '<p>Hello</p>',
          score: 120,
          descendants: 4,
          kids: [101, 102]
        }
      ],
      [101, { id: 101, type: 'comment', by: 'alice', time: 1_750_000_100, parent: 100, text: '<p>Top comment 1</p>', kids: [103] }],
      [102, { id: 102, type: 'comment', deleted: true, parent: 100, kids: [104] }],
      [103, { id: 103, type: 'comment', by: 'bob', time: 1_750_000_200, parent: 101, text: '<p>Nested reply</p>', kids: [105] }],
      [104, { id: 104, type: 'comment', by: 'carol', time: 1_750_000_300, parent: 102, text: '<p>Live child under deleted</p>' }],
      [105, { id: 105, type: 'comment', by: 'deep', time: 1_750_000_400, parent: 103, text: '<p>Too deep</p>' }],
      [200, { id: 200, type: 'story', dead: true, title: 'Dead story' }]
    ]);

    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async input => {
        const url = String(input);
        if (url.endsWith('/topstories.json')) {
          return jsonRes([100, 200]);
        }
        const match = /\/item\/(\d+)\.json$/.exec(url);
        if (match?.[1]) {
          return jsonRes(items.get(Number(match[1])) ?? null);
        }
        return new Response('Not found', { status: 404 });
      }
    });

    const adapter = createHackerNewsAdapter({ governor });
    const latest = await adapter.listLatest(hnSite);
    expect(latest.items).toHaveLength(1);
    expect(latest.items[0]).toMatchObject({ id: '100', title: 'Show HN: Test', postsCount: 5, score: 120 });

    // maxDepth: 2 keeps depth 0 (101, 102) and depth 1 (103, 104), excludes depth 2 (105)
    const thread = await adapter.readTopic(hnSite, { topicId: '100', maxDepth: 2, maxComments: 10 });
    expect(thread.posts.map(p => p.postId)).toEqual(['100', '101', '103', '102', '104']);
    expect(thread.posts[0]?.body).toContain('Link: https://demo.example');
    expect(thread.posts[2]?.replyTo).toBe(2);
    expect(thread.posts[2]?.depth).toBe(1);
    expect(thread.posts[3]?.body).toBe('[deleted]');
    expect(thread.posts[4]?.replyTo).toBe(4);
  });

  it('queries Algolia search and search_by_date with 0-indexed pagination and groups comment hits', async () => {
    const requestedUrls: string[] = [];
    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async input => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('tags=story')) {
          return jsonRes({
            nbPages: 5,
            hits: [
              { objectID: '42', title: 'Rust &amp; Wasm', author: 'dev', points: 99, num_comments: 15, created_at: '2026-05-01T00:00:00Z' }
            ]
          });
        }
        return jsonRes({
          nbPages: 1,
          hits: [
            {
              objectID: '501',
              story_id: 42,
              story_title: 'Rust &amp; Wasm',
              author: 'commenter',
              comment_text: '<p>Nice benchmark</p>',
              created_at: '2026-05-02T00:00:00Z'
            }
          ]
        });
      }
    });

    const adapter = createHackerNewsAdapter({ governor });
    const stories = await adapter.searchForum(hnSite, { query: 'wasm', sort: 'new', page: 2, after: '2026-01-01' });
    expect(requestedUrls[0]).toContain('/search_by_date?');
    expect(requestedUrls[0]).toContain('page=1');
    expect(requestedUrls[0]).toContain('numericFilters=created_at_i%3E');
    expect(stories.items[0]).toMatchObject({ id: '42', title: 'Rust & Wasm', postsCount: 16 });
    expect(stories.hasMore).toBe(true);

    const comments = await adapter.searchComments?.(hnSite, { query: 'benchmark' });
    expect(comments?.items[0]).toMatchObject({
      id: '42',
      title: 'Rust & Wasm',
      hits: [{ author: 'commenter', blurb: 'Nice benchmark' }]
    });
  });
});

describe('services/sites/reddit-api', () => {
  const redditSite: RecognizedSite = {
    siteId: 'reddit',
    siteUrl: 'https://www.reddit.com',
    host: 'www.reddit.com',
    basePath: '',
    name: 'r/typescript',
    subreddit: 'typescript',
    topicId: '1wv40pf',
    isThread: true,
    isList: false
  };

  it('fetches listings, searchForum, and searchComments with raw_json=1', async () => {
    const requestedUrls: string[] = [];
    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async input => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('/new.json')) {
          return jsonRes({
            kind: 'Listing',
            data: {
              after: 't3_next',
              children: [
                {
                  kind: 't3',
                  data: {
                    id: 'abc123',
                    title: 'TS 6 &amp; Strict Mode',
                    permalink: '/r/typescript/comments/abc123/ts_6/',
                    author: 'u/alice',
                    num_comments: 10,
                    score: 42,
                    created_utc: 1_750_000_000,
                    subreddit: 'typescript',
                    subreddit_name_prefixed: 'r/typescript',
                    selftext: 'Discussion body'
                  }
                }
              ]
            }
          });
        }
        if (url.includes('type=comment')) {
          return jsonRes({
            kind: 'Listing',
            data: {
              children: [
                {
                  kind: 't1',
                  data: {
                    id: 'c1',
                    link_id: 't3_abc123',
                    link_title: 'TS 6 &amp; Strict Mode',
                    permalink: '/r/typescript/comments/abc123/ts_6/c1/',
                    author: 'bob',
                    body: 'Strict mode helps &gt; everything',
                    created_utc: 1_750_000_100
                  }
                }
              ]
            }
          });
        }
        return jsonRes({
          kind: 'Listing',
          data: {
            children: [{ kind: 't3', data: { id: 'abc123', title: 'Search Match', permalink: '/r/typescript/comments/abc123/search/' } }]
          }
        });
      }
    });

    const adapter = createRedditAdapter({ governor });
    const latest = await adapter.listLatest(redditSite);
    expect(requestedUrls[0]).toContain('https://www.reddit.com/r/typescript/new.json?raw_json=1');
    expect(latest.items[0]).toMatchObject({ id: 'abc123', title: 'TS 6 & Strict Mode', author: 'alice', postsCount: 11 });
    expect(latest.nextCursor).toBe('t3_next');

    const searched = await adapter.searchForum(redditSite, { query: 'strict' });
    expect(searched.items[0]?.id).toBe('abc123');

    const commentSearch = await adapter.searchComments?.(redditSite, { query: 'strict' });
    expect(commentSearch?.items[0]?.hits?.[0]).toEqual({ author: 'bob', blurb: 'Strict mode helps > everything' });
  });

  it('reads Reddit threads with empty-string replies, bounded morechildren expansion, orphan recovery, and deleted authors', async () => {
    const moreCalls: string[] = [];
    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async input => {
        const url = String(input);
        if (url.includes('/comments/1wv40pf.json')) {
          return jsonRes([
            {
              kind: 'Listing',
              data: {
                children: [
                  {
                    kind: 't3',
                    data: {
                      id: '1wv40pf',
                      title: 'Thread Title',
                      permalink: '/r/typescript/comments/1wv40pf/thread_title/',
                      author: 'op_user',
                      is_self: true,
                      selftext: 'Opening text &amp; details',
                      score: 50,
                      num_comments: 4,
                      created_utc: 1_750_000_000
                    }
                  }
                ]
              }
            },
            {
              kind: 'Listing',
              data: {
                children: [
                  {
                    kind: 't1',
                    data: {
                      id: 'c1',
                      parent_id: 't3_1wv40pf',
                      author: '[deleted]',
                      body: '[removed]',
                      created_utc: 1_750_000_010,
                      replies: ''
                    }
                  },
                  {
                    kind: 'more',
                    data: {
                      parent_id: 't3_1wv40pf',
                      children: ['c2', 'cspam99', 'corphan1']
                    }
                  }
                ]
              }
            }
          ]);
        }
        if (url.includes('/api/morechildren.json')) {
          moreCalls.push(url);
          return jsonRes({
            json: {
              data: {
                things: [
                  {
                    kind: 't1',
                    data: {
                      id: 'c2',
                      parent_id: 't1_c1',
                      author: 'reply_user',
                      body: 'Expanded reply',
                      created_utc: 1_750_000_020,
                      replies: ''
                    }
                  },
                  {
                    kind: 't1',
                    data: {
                      id: 'corphan1',
                      parent_id: 't1_deleted99',
                      author: 'orphan_user',
                      body: 'Orphan still recovered',
                      created_utc: 1_750_000_030,
                      replies: ''
                    }
                  }
                ]
              }
            }
          });
        }
        return new Response('Not found', { status: 404 });
      }
    });

    const adapter = createRedditAdapter({ governor });
    const thread = await adapter.readTopic(redditSite, { topicId: 't3_1WV40PF' });

    // Called morechildren ONCE even though 'cspam99' was omitted by Reddit (no infinite loop!)
    expect(moreCalls).toHaveLength(1);
    expect(thread.id).toBe('1wv40pf');
    expect(thread.posts.map(p => p.postId)).toEqual(['1wv40pf', 'c1', 'c2', 'corphan1']);
    expect(thread.posts[1]).toMatchObject({ author: '[deleted]', body: '[removed]', depth: 0 });
    expect(thread.posts[2]).toMatchObject({ author: 'reply_user', replyTo: 2, parentId: 'c1', depth: 1 });
    expect(thread.posts[3]).toMatchObject({ author: 'orphan_user', depth: 0 });
  });

  it('throws LOGIN_REQUIRED when Reddit refuses anonymous requests with 403', async () => {
    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async () => new Response('Blocked', { status: 403 })
    });
    const adapter = createRedditAdapter({ governor });
    await expect(adapter.listLatest(redditSite)).rejects.toMatchObject({
      code: 'LOGIN_REQUIRED',
      needsUserAction: true
    });
  });

  it('rejects cross-origin args.url in HN & Reddit (D1), redacts/skips HN dead comments (D8), prunes Reddit maxDepth subtrees (D4), avoids searchComments double-decoding (D6), deduplicates alternating morechildren (D16), and guards NaN args (D15)', async () => {
    const requestedUrls: string[] = [];
    const hnItems = new Map<number, Record<string, unknown>>([
      [42, { id: 42, type: 'story', by: 'pg', title: 'Story', kids: [5, 10] }],
      [5, { id: 5, type: 'comment', dead: true, by: 'spammer', parent: 42, text: 'SPAM DEAD TEXT' }],
      [10, { id: 10, type: 'comment', dead: true, by: 'troll', parent: 42, text: 'HIDDEN FLAGGED TEXT', kids: [11] }],
      [11, { id: 11, type: 'comment', by: 'good', parent: 10, text: '<p>Live child</p>' }]
    ]);

    let moreCalls = 0;
    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async input => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('hacker-news.firebaseio.com')) {
          const match = /\/item\/(\d+)\.json$/.exec(url);
          return jsonRes(match?.[1] ? (hnItems.get(Number(match[1])) ?? null) : null);
        }
        if (url.includes('hn.algolia.com')) {
          return jsonRes({ nbPages: 1, hits: [] });
        }
        if (url.includes('/comments/abc123.json')) {
          return jsonRes([
            { kind: 'Listing', data: { children: [{ kind: 't3', data: { id: 'abc123', title: 'Depth Test', author: 'op' } }] } },
            {
              kind: 'Listing',
              data: {
                children: [
                  {
                    kind: 't1',
                    data: {
                      id: 'c1',
                      parent_id: 't3_abc123',
                      author: 'u1',
                      body: 'depth 0',
                      replies: {
                        kind: 'Listing',
                        data: {
                          children: [
                            {
                              kind: 't1',
                              data: {
                                id: 'c2',
                                parent_id: 't1_c1',
                                author: 'u2',
                                body: 'depth 1',
                                replies: {
                                  kind: 'Listing',
                                  data: {
                                    children: [
                                      { kind: 't1', data: { id: 'c3', parent_id: 't1_c2', author: 'u3', body: 'depth 2', replies: '' } }
                                    ]
                                  }
                                }
                              }
                            }
                          ]
                        }
                      }
                    }
                  },
                  { kind: 't1', data: { id: 'c9', parent_id: 't1_missing', author: 'u9', body: 'true orphan', replies: '' } },
                  { kind: 'more', data: { parent_id: 't3_abc123', children: ['a1'] } }
                ]
              }
            }
          ]);
        }
        if (url.includes('/api/morechildren.json')) {
          moreCalls += 1;
          if (url.includes('children=a1')) {
            return jsonRes({ json: { data: { things: [{ kind: 'more', data: { parent_id: 't3_abc123', children: ['b2'] } }] } } });
          }
          return jsonRes({ json: { data: { things: [{ kind: 'more', data: { parent_id: 't3_abc123', children: ['a1'] } }] } } });
        }
        if (url.includes('type=comment')) {
          return jsonRes({
            kind: 'Listing',
            data: {
              children: [
                {
                  kind: 't1',
                  data: {
                    id: 'c10',
                    link_id: 't3_abc123',
                    link_title: 'Test',
                    permalink: '/r/typescript/comments/abc123/test/c10/',
                    author: 'alice',
                    body: 'Literal &amp;lt;script&amp;gt; example'
                  }
                }
              ]
            }
          });
        }
        return jsonRes({ kind: 'Listing', data: { children: [] } });
      }
    });

    const hn = createHackerNewsAdapter({ governor });
    const hnSite: RecognizedSite = {
      siteId: 'hackernews',
      siteUrl: 'https://news.ycombinator.com',
      host: 'news.ycombinator.com',
      basePath: '',
      name: 'Hacker News',
      topicId: '42',
      isThread: true,
      isList: false
    };
    const reddit = createRedditAdapter({ governor, maxMoreRequests: 10 });

    // D1: cross-origin args.url rejected immediately (never falls back to site.topicId)
    await expect(hn.readTopic(hnSite, { url: 'https://evil.com/item?id=999' })).rejects.toMatchObject({ code: 'INVALID_URL' });
    await expect(reddit.readTopic(redditSite, { url: 'https://evil-reddit.com/r/js/comments/xyz999/hack/' })).rejects.toMatchObject({
      code: 'INVALID_URL'
    });
    expect(requestedUrls).toHaveLength(0);

    // D8: HN dead leaf skipped; dead parent redacted to [dead] / [deleted]
    const hnThread = await hn.readTopic(hnSite, { topicId: '42', maxDepth: Number.NaN, maxComments: Number.NaN });
    expect(hnThread.posts.map(p => p.postId)).toEqual(['42', '10', '11']);
    expect(hnThread.posts[1]).toMatchObject({ postId: '10', author: '[deleted]', body: '[dead]' });
    expect(JSON.stringify(hnThread.posts)).not.toContain('SPAM DEAD TEXT');
    expect(JSON.stringify(hnThread.posts)).not.toContain('HIDDEN FLAGGED TEXT');

    // D4 + D16: Reddit maxDepth: 0 prunes c2 AND c3 (never resurrects c3 at depth 0), keeps true orphan c9, and dedups alternating a1<->b2 morechildren in 2 requests
    const redThread = await reddit.readTopic(redditSite, { topicId: 'abc123', maxDepth: 0, maxComments: Number.NaN });
    expect(redThread.posts.map(p => p.postId)).toEqual(['abc123', 'c1', 'c9']);
    expect(moreCalls).toBe(2);

    // D6: Reddit searchComments does NOT double-decode entities
    const commentHits = await reddit.searchComments?.(redditSite, { query: 'literal', page: Number.NaN });
    expect(commentHits?.items[0]?.hits?.[0]?.blurb).toBe('Literal &lt;script&gt; example');

    // D15: NaN page on HN & Reddit search never produces NaN in URL
    await hn.searchForum(hnSite, { query: 'test', page: Number.NaN });
    await reddit.searchForum(redditSite, { query: 'test', page: Number.NaN });
    expect(requestedUrls.some(u => u.includes('NaN'))).toBe(false);
  });

  it('rejects explicit invalid args.topicId (W2-2), rejects HN dead root items (W2-3), and orders Reddit out-of-order orphan subtrees properly (W2-7)', async () => {
    const requestedUrls: string[] = [];
    const hnItems = new Map<number, Record<string, unknown>>([
      [99, { id: 99, type: 'story', dead: true, by: 'spammer', title: 'Spam Story', text: 'SPAM ROOT TEXT', url: 'https://spam.example' }],
      [100, { id: 100, type: 'story', dead: true, by: 'troll', title: 'Dead With Kid', text: 'FLAGGED ROOT TEXT', kids: [101] }],
      [101, { id: 101, type: 'comment', by: 'good', parent: 100, text: '<p>Live kid</p>' }]
    ]);

    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      fetchImpl: async input => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('hacker-news.firebaseio.com')) {
          const match = /\/item\/(\d+)\.json$/.exec(url);
          return jsonRes(match?.[1] ? (hnItems.get(Number(match[1])) ?? null) : null);
        }
        if (url.includes('/comments/orph1.json')) {
          return jsonRes([
            { kind: 'Listing', data: { children: [{ kind: 't3', data: { id: 'orph1', title: 'Orphan Order', author: 'op' } }] } },
            {
              kind: 'Listing',
              data: {
                children: [
                  // Child o2 appears BEFORE its orphan parent o1!
                  { kind: 't1', data: { id: 'o2', parent_id: 't1_o1', author: 'child_u', body: 'orphan child', replies: '' } },
                  { kind: 't1', data: { id: 'o1', parent_id: 't1_missing', author: 'root_u', body: 'orphan root', replies: '' } }
                ]
              }
            }
          ]);
        }
        return new Response('Not found', { status: 404 });
      }
    });

    const hn = createHackerNewsAdapter({ governor });
    const reddit = createRedditAdapter({ governor });
    const hnWithTopic: RecognizedSite = {
      siteId: 'hackernews',
      siteUrl: 'https://news.ycombinator.com',
      host: 'news.ycombinator.com',
      basePath: '',
      name: 'Hacker News',
      topicId: '42',
      isThread: true,
      isList: false
    };
    const redditWithTopic: RecognizedSite = { ...redditSite, topicId: 'abc123', isThread: true, isList: false };

    // W2-2: explicit invalid args.topicId rejects immediately with INVALID_ARGUMENT (never falls back to site.topicId)
    await expect(reddit.readTopic(redditWithTopic, { topicId: 't1_xyz999' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(reddit.readTopic(redditWithTopic, { topicId: '../evil' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(hn.readTopic(hnWithTopic, { topicId: 'not_a_number' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(requestedUrls).toHaveLength(0);

    // W2-3: HN dead root items (with or without live kids) reject with NOT_FOUND and never leak flagged text
    await expect(hn.readTopic(hnWithTopic, { topicId: '99' })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(hn.readTopic(hnWithTopic, { topicId: '100' })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // W2-7: Reddit out-of-order orphan subtree emits o1 (depth 0) -> o2 (depth 1, replyTo: 2), and maxDepth: 0 excludes o2
    const fullOrphanThread = await reddit.readTopic(redditWithTopic, { topicId: 'orph1' });
    expect(fullOrphanThread.posts.map(p => ({ id: p.postId, depth: p.depth, replyTo: p.replyTo }))).toEqual([
      { id: 'orph1', depth: 0, replyTo: undefined },
      { id: 'o1', depth: 0, replyTo: undefined },
      { id: 'o2', depth: 1, replyTo: 2 }
    ]);

    const shallowOrphanThread = await reddit.readTopic(redditWithTopic, { topicId: 'orph1', maxDepth: 0 });
    expect(shallowOrphanThread.posts.map(p => ({ id: p.postId, depth: p.depth }))).toEqual([
      { id: 'orph1', depth: 0 },
      { id: 'o1', depth: 0 }
    ]);
  });
});

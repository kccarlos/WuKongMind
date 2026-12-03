import { describe, expect, it } from 'vitest';
import {
  BLOCK_SEPARATOR,
  createEmptyPageFacts,
  decodeEntities,
  discoursePostNumber,
  filterThreadPosts,
  formatListShape,
  formatThreadShape,
  htmlToText,
  isSameForumUrl,
  looseDiscourseTopicId,
  normalizeBasePath,
  normalizeRedditId,
  parseDiscourseUrl,
  parseHackerNewsUrl,
  parseRedditUrl,
  parseSiteUrl,
  parseWordPressUrl,
  recognizeBuiltInSite,
  recognizeDiscourse,
  recognizeHackerNews,
  recognizeReddit,
  recognizeWordPress,
  redditIdFromTopicId,
  resolveRelativeUrl,
  topicIdFromRedditId
} from '../../src/shared/sites/index';

describe('shared/sites/shapes: entities, htmlToText, URLs, and formatters', () => {
  it('decodes named, decimal, and hex entities in a single pass without double-decoding or throwing on invalid code points', () => {
    expect(decodeEntities('Tom &amp; Jerry &mdash; &ldquo;hi&rdquo; &#65; &#x42; &#x1F600;')).toBe('Tom & Jerry — “hi” A B 😀');
    // Single pass: &amp;#038; -> &#038; (not &)
    expect(decodeEntities('&amp;#038; &amp;lt;script&amp;gt;')).toBe('&#038; &lt;script&gt;');
    // Invalid / unknown entities remain verbatim
    expect(decodeEntities('&bogus; &#0; &#xD800; &#99999999;')).toBe('&bogus; &#0; &#xD800; &#99999999;');
  });

  it('strips scripts/styles/noscript/template/comments, resolves relative links, formats nested quotes, and never emits triple newlines', () => {
    const html = [
      '<!-- secret comment -->',
      '<style>.x { color: red; }</style>',
      '<script>alert(1)</script>',
      '<noscript>Enable JS</noscript>',
      '<template><p>Hidden template</p></template>',
      '<p>Hello <b>world</b> &amp; I &lt;3 this &mdash; 1 < 2.</p>',
      '<p><a href="/t/example/42">Topic link</a> and <a href="javascript:alert(1)">Bad link</a></p>',
      '<div class="meta">800x600 42 KB</div>',
      '<img src="/img.png" alt="Diagram"><img src="/x.png">',
      '<blockquote><p>Outer quote</p><blockquote><p>Inner quote</p></blockquote></blockquote>',
      '<ul><li>One</li><li>Two</li></ul>',
      '<script>unclosed dangling script'
    ].join('\n');

    const text = htmlToText(html, { baseUrl: 'https://forum.example.com/community', stripDiscourseMeta: true });
    expect(text).not.toContain('secret comment');
    expect(text).not.toContain('alert(1)');
    expect(text).not.toContain('color: red');
    expect(text).not.toContain('Enable JS');
    expect(text).not.toContain('Hidden template');
    expect(text).not.toContain('800x600');
    expect(text).not.toContain('unclosed dangling');
    expect(text).not.toContain('javascript:');
    expect(text).not.toContain('\n\n\n');
    expect(text).toContain('Hello world & I <3 this — 1 < 2.');
    expect(text).toContain('Topic link (https://forum.example.com/t/example/42)');
    expect(text).toContain('Bad link');
    expect(text).toContain('[image: Diagram]');
    expect(text).toContain('[image]');
    expect(text).toContain('> Outer quote');
    expect(text).toContain('>> Inner quote');
    expect(text).toContain('- One');
    expect(text).toContain('- Two');
  });

  it('normalizes base paths, site URLs, same-origin checks, and safe relative URL resolution', () => {
    expect(normalizeBasePath('forum/')).toBe('/forum');
    expect(normalizeBasePath('/a/b/')).toBe('/a/b');
    expect(normalizeBasePath('/../etc')).toBe('');
    expect(parseSiteUrl('https://example.com/forum/')).toEqual({ origin: 'https://example.com', basePath: '/forum' });
    expect(parseSiteUrl('https://user:pass@example.com/')).toBeNull();
    expect(isSameForumUrl('https://example.com/forum/t/1.json', 'https://example.com/forum')).toBe(true);
    expect(isSameForumUrl('https://example.com/other/t/1.json', 'https://example.com/forum')).toBe(false);
    expect(isSameForumUrl('https://evil.example.com/forum/t/1.json', 'https://example.com/forum')).toBe(false);
    expect(resolveRelativeUrl('/posts/1', 'https://example.com/blog')).toBe('https://example.com/posts/1');
    expect(resolveRelativeUrl('javascript:alert(1)', 'https://example.com')).toBe('');
  });

  it('formats ThreadShape with headers, replyTo prefixes, query ranking, pagination, and maxChars truncation', () => {
    const thread = {
      id: '42',
      title: 'Best coffee grinders',
      url: 'https://forum.example.com/t/42',
      posts: [
        { number: 1, author: 'Alice Smith', date: '2026-05-14T17:02:05Z', body: 'Looking for recommendations.' },
        { number: 2, author: 'bob', date: '2026-05-14T17:05:00Z', body: 'Burr grinders are great for espresso.', replyTo: 1 },
        { number: 3, author: 'carol', date: '2026-05-14T17:08:00Z', body: 'Flat burr grinders give the best espresso clarity.' },
        { number: 4, author: 'dave', date: '2026-05-14T17:09:00Z', body: 'Try pour over instead.' }
      ]
    };

    const full = formatThreadShape(thread);
    expect(full).toContain('Topic: Best coffee grinders');
    expect(full).toContain('URL: https://forum.example.com/t/42');
    expect(full).toContain('Alice Smith | 2026-05-14 17:02:05 UTC | #1');
    expect(full).toContain('[Reply to #1]\nBurr grinders are great for espresso.');
    expect(full.split(BLOCK_SEPARATOR)).toHaveLength(4);

    // Query ranking keeps OP (#1) first, then exact phrase match (#3) ahead of partial match (#2)
    const filtered = filterThreadPosts(thread.posts, 'flat burr');
    expect(filtered.map(p => p.number)).toEqual([1, 3, 2]);
    const queried = formatThreadShape(thread, { query: 'flat burr' });
    expect(queried).toContain('Showing: 2 matching posts for "flat burr", best matches first');

    // Pagination
    const paged = formatThreadShape(thread, { page: 2, pageSize: 2 });
    expect(paged).toContain('Showing: page 2 of 2');
    expect(paged).toContain('#3');
    expect(paged).toContain('#4');
    expect(paged).not.toContain('#1');

    // Truncation
    const truncated = formatThreadShape(thread, { maxChars: 80 });
    expect(truncated.length).toBeLessThanOrEqual(80);
    expect(truncated).toContain('[truncated]');
  });

  it('formats ListShape with empty message, multi-topic 3-hit cap, and single-topic 30-hit allowance', () => {
    expect(formatListShape({ items: [] })).toBe('No topics found.');

    const singleTopicHits = Array.from({ length: 12 }, (_, idx) => ({
      number: idx + 1,
      author: `u${idx + 1}`,
      blurb: `Hit ${idx + 1}`
    }));
    const single = formatListShape({
      items: [{ id: '10', title: 'Single Topic', url: 'https://example.com/t/10', postsCount: 12, hits: singleTopicHits }]
    });
    expect(single).toContain('#12 @u12: Hit 12');

    const multi = formatListShape({
      items: [
        { id: '10', title: 'Topic A', url: 'https://example.com/t/10', hits: singleTopicHits },
        { id: '11', title: 'Topic B', url: 'https://example.com/t/11', excerpt: 'Short excerpt' }
      ]
    });
    expect(multi).toContain('#3 @u3: Hit 3');
    expect(multi).not.toContain('#4 @u4');
    expect(multi).toContain('Short excerpt');
  });
});

describe('shared/sites: pure recognizers (Discourse, WordPress, Hacker News, Reddit)', () => {
  it('recognizes Discourse including subfolder installs, post numbers, /last, and loose topic parsing', () => {
    const url = new URL('https://example.org/forum/t/hello-world/123/45');
    const facts = createEmptyPageFacts(url.href, {
      meta: { generator: 'Discourse 3.4.0', 'og:site_name': 'Example Forum' },
      elements: { 'data-discourse-setup': { baseUri: '/forum' } }
    });
    const recognized = recognizeDiscourse(url, facts);
    expect(recognized).toMatchObject({
      siteId: 'discourse',
      siteUrl: 'https://example.org/forum',
      basePath: '/forum',
      name: 'Example Forum',
      topicId: '123',
      slug: 'hello-world',
      postNumber: 45,
      isThread: true,
      isList: false
    });

    expect(parseDiscourseUrl(new URL('https://example.org/forum/t/hello-world/123/last'), '/forum')).toEqual({
      kind: 'topic',
      topicId: '123',
      slug: 'hello-world'
    });
    expect(looseDiscourseTopicId(new URL('https://example.org/sub/t/slug/789/12'))).toBe('789');
    expect(discoursePostNumber(new URL('https://example.org/sub/t/slug/789/12'))).toBe(12);
    expect(recognizeDiscourse(new URL('https://example.org/blog'), createEmptyPageFacts('https://example.org/blog'))).toBeNull();
  });

  it('recognizes WordPress via api.w.org and fallbacks, rejects ?rest_route= and cross-origin, and guards 2000-char bodyClass truncation', () => {
    const url = new URL('https://blog.example.com/news/2026/05/14/release-notes/');
    const facts = createEmptyPageFacts(url.href, {
      links: { 'https://api.w.org/': 'https://blog.example.com/news/wp-json/', shortlink: 'https://blog.example.com/news/?p=555' },
      meta: { 'og:site_name': 'Example News' }
    });
    const recognized = recognizeWordPress(url, facts);
    expect(recognized).toMatchObject({
      siteId: 'wordpress',
      siteUrl: 'https://blog.example.com/news',
      basePath: '/news',
      topicId: '555',
      slug: 'release-notes',
      isThread: true,
      isList: false
    });

    // Reject plain permalink ?rest_route= and cross-origin api.w.org
    expect(
      recognizeWordPress(
        new URL('https://blog.example.com/?p=1'),
        createEmptyPageFacts('https://blog.example.com/?p=1', {
          links: { 'https://api.w.org/': 'https://blog.example.com/?rest_route=/' }
        })
      )
    ).toBeNull();
    expect(
      recognizeWordPress(
        new URL('https://blog.example.com/post'),
        createEmptyPageFacts('https://blog.example.com/post', {
          links: { 'https://api.w.org/': 'https://other.example.com/wp-json/' }
        })
      )
    ).toBeNull();

    // 2000-char truncation guard drops partial trailing postid token
    const truncatedBodyClass = `${'a '.repeat(996)}postid-12`;
    expect(truncatedBodyClass.length).toBeGreaterThanOrEqual(2000);
    const parsedTruncated = parseWordPressUrl(
      new URL('https://blog.example.com/'),
      createEmptyPageFacts('https://blog.example.com/', { bodyClass: truncatedBodyClass })
    );
    expect(parsedTruncated.topicId).toBeUndefined();
  });

  it('recognizes Hacker News item and listing routes and rejects malformed IDs or lookalike hosts', () => {
    const itemUrl = new URL('https://news.ycombinator.com/item?id=42000001');
    expect(recognizeHackerNews(itemUrl, createEmptyPageFacts(itemUrl.href))).toMatchObject({
      siteId: 'hackernews',
      topicId: '42000001',
      isThread: true,
      isList: false
    });

    const askUrl = new URL('https://news.ycombinator.com/ask');
    expect(recognizeHackerNews(askUrl, createEmptyPageFacts(askUrl.href))).toMatchObject({
      siteId: 'hackernews',
      isThread: false,
      isList: true,
      listKind: 'ask'
    });

    expect(parseHackerNewsUrl(new URL('https://news.ycombinator.com/item?id=0123'))).toEqual({ kind: 'other' });
    expect(parseHackerNewsUrl(new URL('https://news.ycombinator.com/item?id=abc'))).toEqual({ kind: 'other' });
    expect(recognizeHackerNews(new URL('https://evil-news.ycombinator.com/item?id=123'), createEmptyPageFacts(''))).toBeNull();
  });

  it('recognizes Reddit hosts, short redd.it URLs, base36 IDs, and /r/comments/comments/{id} edge case', () => {
    expect(normalizeRedditId('t3_1WV40PF')).toBe('1wv40pf');
    expect(normalizeRedditId('0')).toBeNull();
    expect(topicIdFromRedditId('1wv40pf')).toBe('4163955603');
    expect(redditIdFromTopicId('4163955603')).toBe('1wv40pf');

    // Old / sh / short redd.it all canonicalize to https://www.reddit.com
    const oldPost = recognizeReddit(
      new URL('https://old.reddit.com/r/programming/comments/1wv40pf/my_post/abc123/'),
      createEmptyPageFacts('')
    );
    expect(oldPost).toMatchObject({
      siteId: 'reddit',
      siteUrl: 'https://www.reddit.com',
      subreddit: 'programming',
      topicId: '1wv40pf',
      slug: 'my_post',
      commentId: 'abc123',
      isThread: true,
      isList: false
    });

    const shortPost = recognizeReddit(new URL('https://redd.it/1wv40pf'), createEmptyPageFacts(''));
    expect(shortPost).toMatchObject({
      siteId: 'reddit',
      siteUrl: 'https://www.reddit.com',
      topicId: '1wv40pf',
      isThread: true,
      canonicalUrl: 'https://www.reddit.com/comments/1wv40pf'
    });

    // Subreddit literally named "comments"
    const subNamedCommentsPost = parseRedditUrl(new URL('https://www.reddit.com/r/comments/comments/abc123/some_slug/'));
    expect(subNamedCommentsPost).toMatchObject({ kind: 'post', subreddit: 'comments', postId: 'abc123' });

    const subNamedCommentsList = parseRedditUrl(new URL('https://www.reddit.com/r/comments/'));
    expect(subNamedCommentsList).toMatchObject({ kind: 'listing', subreddit: 'comments', sort: 'hot' });

    // Reject http:// and CDN subdomains
    expect(parseRedditUrl(new URL('http://www.reddit.com/comments/1wv40pf'))).toBeNull();
    expect(parseRedditUrl(new URL('https://i.redd.it/abc123.png'))).toBeNull();
    expect(parseRedditUrl(new URL('https://v.redd.it/abc123'))).toBeNull();

    // Combined recognizer convenience helper
    expect(recognizeBuiltInSite('https://sh.reddit.com/r/typescript/new')?.siteId).toBe('reddit');
    expect(recognizeBuiltInSite('not-a-valid-url')).toBeNull();
  });

  it('keeps htmlToText strictly linear-time O(N) on 8000-repeat unclosed/malformed inputs and blocks nested/unclosed leaks (D2, D3)', () => {
    const cases: Array<{ label: string; input: string; opts?: { stripDiscourseMeta?: boolean } }> = [
      { label: 'meta-attrs', input: `<div ${'class="meta" '.repeat(8_000)}>`, opts: { stripDiscourseMeta: true } },
      { label: 'unclosed-meta-divs', input: '<div class="meta">'.repeat(8_000), opts: { stripDiscourseMeta: true } },
      { label: 'unclosed-comments', input: '<!--'.repeat(8_000) },
      { label: 'unclosed-anchors', input: '<a href="x">'.repeat(8_000) },
      { label: 'unclosed-scripts', input: '<script>'.repeat(8_000) },
      { label: 'unclosed-blockquotes', input: '<blockquote '.repeat(8_000) },
      { label: 'unclosed-span-attrs-32k', input: `${'<span a="1" '.repeat(32_000)}>` },
      { label: 'unclosed-span-32k', input: `${'<span '.repeat(32_000)}>` }
    ];

    for (const c of cases) {
      const started = performance.now();
      const out = htmlToText(c.input, c.opts);
      const elapsed = performance.now() - started;
      expect(elapsed, `${c.label} exceeded linear-time budget (${elapsed.toFixed(1)}ms)`).toBeLessThan(500);
      expect(typeof out).toBe('string');
    }

    // D3 nested/unclosed dangerous tags & comments
    expect(htmlToText('<noscript>outer<noscript>inner</noscript>LEAKED</noscript>safe')).toBe('safe');
    expect(htmlToText('<template>outer<template>inner</template>LEAKED</template>safe')).toBe('safe');
    expect(
      htmlToText('<div class="meta"><span class="filename">a.png</span><div>100x100</div>LEAKED_META</div><p>Real body</p>', {
        stripDiscourseMeta: true
      })
    ).toBe('Real body');
    expect(htmlToText('safe <!-- secret leaked')).toBe('safe');
    expect(htmlToText('safe <!-- secret > leaked')).toBe('safe');
    expect(htmlToText('Hello <script alert(1)')).toBe('Hello');
  });

  it('prevents double entity decoding, normalizes decoded CR, and blocks java&#0;script: scheme bypass (D6, D7)', () => {
    // D6: single-pass decoding in <a href> and <img alt>
    expect(htmlToText('<a href="https://example.com/?a=1&amp;copy;=2">link</a>')).toBe('link (https://example.com/?a=1&copy;=2)');
    expect(htmlToText('<img alt="a &amp;lt; b">')).toBe('[image: a &lt; b]');

    // D7: decoded &#13; normalized to \n (zero raw \r) and collapsed
    const crMixed = htmlToText('a&#13;\n&#13;\n&#13;\nb');
    expect(crMixed).not.toContain('\r');
    expect(crMixed).toBe('a\n\nb');
    const crOnly = htmlToText('a&#13;&#13;&#13;b');
    expect(crOnly).not.toContain('\r');
    expect(crOnly).toBe('a\n\nb');

    // D7: java&#0;script: never resolved against baseUrl
    const nullEntityHref = htmlToText('<a href="java&#0;script:alert(1)">Click</a>', { baseUrl: 'https://example.com/forum' });
    expect(nullEntityHref).toBe('Click');
    expect(resolveRelativeUrl('java&#0;script:alert(1)', 'https://example.com/forum')).toBe('');
  });

  it('hardens WordPress canonical/shortlink (D9), Reddit t1_ URL rejection (D13), and Discourse prototype safety (D14)', () => {
    // D9: WordPress rejects javascript: canonicalUrl and cross-origin shortlink
    const wpUrl = new URL('https://blog.example.com/post/');
    const wpSite = recognizeWordPress(
      wpUrl,
      createEmptyPageFacts(wpUrl.href, {
        links: {
          'https://api.w.org/': 'https://blog.example.com/wp-json/',
          canonical: 'javascript:alert(1)',
          shortlink: 'https://evil.com/?p=999'
        }
      })
    );
    expect(wpSite).not.toBeNull();
    expect(wpSite?.canonicalUrl).toBeUndefined();
    expect(wpSite?.topicId).toBeUndefined();

    // D13: Reddit rejects t1_ comment fullname prefixes in post/topic URLs
    expect(parseRedditUrl(new URL('https://redd.it/t1_1abc2de'))).toEqual({ kind: 'other' });
    expect(parseRedditUrl(new URL('https://www.reddit.com/r/js/comments/t1_1abc2de/title/'))).toEqual({ kind: 'other', subreddit: 'js' });

    // D14: Discourse ignores inherited prototype baseUri on data-discourse-setup
    const discUrl = new URL('https://forum.example.com/t/hello/42');
    const inheritedSetup = Object.create({ baseUri: '/evil' }) as Record<string, string>;
    const discSite = recognizeDiscourse(
      discUrl,
      createEmptyPageFacts(discUrl.href, {
        meta: { generator: 'Discourse 3.4.0' },
        elements: { 'data-discourse-setup': inheritedSetup }
      })
    );
    expect(discSite).not.toBeNull();
    expect(discSite?.basePath).toBe('');
    expect(discSite?.siteUrl).toBe('https://forum.example.com');
  });

  it('rejects same-origin userinfo in isSameForumUrl (W2-4), respects attribute quote boundaries (W2-5), and validates/normalizes http(s) hrefs (W2-6)', () => {
    // W2-4: isSameForumUrl rejects userinfo URLs on both target and site
    expect(isSameForumUrl('https://user:pass@meta.discourse.org/t/slug/1', 'https://meta.discourse.org')).toBe(false);
    expect(isSameForumUrl('https://user@meta.discourse.org/t/slug/1', 'https://meta.discourse.org')).toBe(false);
    expect(isSameForumUrl('https://meta.discourse.org/t/slug/1', 'https://user:pass@meta.discourse.org')).toBe(false);
    expect(isSameForumUrl('https://meta.discourse.org/t/slug/1', 'https://meta.discourse.org')).toBe(true);

    // W2-5: quote-aware HTML attribute tokenizer prevents spoofing and false .meta deletion
    const linkText = htmlToText('<a title=" href=https://evil.com" href="https://good.com/page">link</a>');
    expect(linkText).toBe('link (https://good.com/page)');
    expect(linkText).not.toContain('evil.com');

    expect(htmlToText('<img title=" alt=SPOOF" alt="Real Alt" src="x.png">')).toBe('[image: Real Alt]');
    expect(htmlToText('<div title=" class=\'meta\'">Important body</div>', { stripDiscourseMeta: true })).toBe('Important body');
    expect(htmlToText('<div class="meta-info">Keep me</div>', { stripDiscourseMeta: true })).toBe('Keep me');

    // W2-6: http(s) hrefs validated via URL parser (no raw CR/LF, invalid http:// rejected, userinfo rejected)
    const lfLink = htmlToText('<a href="https://example.com/a&#10;b">Click</a>');
    expect(lfLink).not.toContain('\n');
    expect(lfLink).toBe('Click (https://example.com/ab)');

    const crLink = htmlToText('<a href="https://example.com/a&#13;b">Click</a>');
    expect(crLink).not.toContain('\r');
    expect(crLink).not.toContain('\n');
    expect(crLink).toBe('Click (https://example.com/ab)');

    expect(htmlToText('<a href="http://">Click</a>')).toBe('Click');
    expect(htmlToText('<a href="https://user:pass@example.com/p">Click</a>')).toBe('Click');
    expect(resolveRelativeUrl('https://user:pass@example.com/p', 'https://example.com')).toBe('');
  });

  it('prevents V8 TurboFan toLowerCase() loop-sinking (W3-1), rejects blob: URLs in isSameForumUrl & WP shortlinks (W3-2), and strips userinfo WP canonicalUrl (W3-3)', () => {
    // W3-1: Warm up V8 TurboFan on convertSimpleTagsLinear and confirm 32k inputs stay strictly O(N).
    const warmup = `${'<span a="1" '.repeat(2_000)}>`;
    for (let i = 0; i < 10; i += 1) {
      htmlToText(JSON.parse(JSON.stringify(warmup)) as string);
    }

    const warmedCases: Array<{ label: string; input: string }> = [
      { label: 'warmed-span-attrs-32k', input: `${'<span a="1" '.repeat(32_000)}>` },
      { label: 'warmed-span-32k', input: `${'<span '.repeat(32_000)}>` },
      { label: 'warmed-td-32k', input: `${'<td '.repeat(32_000)}>` },
      { label: 'warmed-close-li-32k', input: `${'</li '.repeat(32_000)}>` }
    ];
    for (const c of warmedCases) {
      const flat = JSON.parse(JSON.stringify(c.input)) as string;
      const started = performance.now();
      const out = htmlToText(flat);
      const elapsed = performance.now() - started;
      expect(elapsed, `${c.label} took ${elapsed.toFixed(1)}ms after TurboFan warmup`).toBeLessThan(150);
      expect(typeof out).toBe('string');
    }

    // W3-2: isSameForumUrl must reject blob: URLs even though WHATWG URL.origin matches the inner https: origin.
    expect(isSameForumUrl('blob:https://blog.example.com/550e8400-e29b-41d4-a716-446655440000', 'https://blog.example.com')).toBe(false);
    expect(isSameForumUrl('blob:https://blog.example.com/?p=42', 'https://blog.example.com')).toBe(false);
    expect(isSameForumUrl('https://blog.example.com/?p=42', 'https://blog.example.com')).toBe(true);

    // W3-2: recognizeWordPress rejects blob: and userinfo shortlinks as well as blob: api.w.org links.
    const wpRoot = new URL('https://blog.example.com/');
    const wpBlobShortlink = recognizeWordPress(
      wpRoot,
      createEmptyPageFacts(wpRoot.href, {
        links: {
          'https://api.w.org/': 'https://blog.example.com/wp-json/',
          shortlink: 'blob:https://blog.example.com/?p=999'
        }
      })
    );
    expect(wpBlobShortlink).not.toBeNull();
    expect(wpBlobShortlink?.topicId).toBeUndefined();

    const wpUserinfoShortlink = recognizeWordPress(
      wpRoot,
      createEmptyPageFacts(wpRoot.href, {
        links: {
          'https://api.w.org/': 'https://blog.example.com/wp-json/',
          shortlink: 'https://user:pass@blog.example.com/?p=999'
        }
      })
    );
    expect(wpUserinfoShortlink).not.toBeNull();
    expect(wpUserinfoShortlink?.topicId).toBeUndefined();

    const wpBlobApi = recognizeWordPress(
      wpRoot,
      createEmptyPageFacts(wpRoot.href, {
        links: { 'https://api.w.org/': 'blob:https://blog.example.com/wp-json/' }
      })
    );
    expect(wpBlobApi).toBeNull();

    // W3-3: recognizeWordPress rejects userinfo in <link rel="canonical">.
    const wpPostUrl = new URL('https://blog.example.com/post/');
    const wpUserinfoCanonical = recognizeWordPress(
      wpPostUrl,
      createEmptyPageFacts(wpPostUrl.href, {
        links: {
          'https://api.w.org/': 'https://blog.example.com/wp-json/',
          canonical: 'https://user:pass@blog.example.com/post/'
        }
      })
    );
    expect(wpUserinfoCanonical).not.toBeNull();
    expect(wpUserinfoCanonical?.canonicalUrl).toBeUndefined();
  });
});

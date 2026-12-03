import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { type IncomingMessage, type ServerResponse, createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { type AddressInfo, type Socket, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type RecordedRequest,
  closeHttpServerCleanly,
  extractQueryMap,
  normalizeHeaders,
  parseJsonSafe,
  readRequestBody
} from './mock-web-server';

interface CachedSelfSignedCert {
  readonly key: string;
  readonly cert: string;
}

let cachedSelfSignedCert: CachedSelfSignedCert | null = null;

function getMockForumTlsCert(): CachedSelfSignedCert {
  if (cachedSelfSignedCert) {
    return cachedSelfSignedCert;
  }
  const certDir = mkdtempSync(join(tmpdir(), 'wk-mock-forum-cert-'));
  try {
    const keyPath = join(certDir, 'key.pem');
    const certPath = join(certDir, 'cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '2',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:www.reddit.com,DNS:old.reddit.com,DNS:hn.algolia.com,DNS:news.ycombinator.com,DNS:localhost,IP:127.0.0.1'
      ],
      { stdio: 'ignore' }
    );
    cachedSelfSignedCert = {
      key: readFileSync(keyPath, 'utf8'),
      cert: readFileSync(certPath, 'utf8')
    };
    return cachedSelfSignedCert;
  } finally {
    rmSync(certDir, { recursive: true, force: true });
  }
}

export interface ForumFaultRule {
  readonly pathPattern: RegExp | string;
  readonly status: number;
  readonly retryAfterSeconds?: number;
  readonly delayMs?: number;
  readonly body?: string;
  readonly contentType?: string;
  remaining?: number;
}

export type RedditAuthMode = 'ok' | '403' | 'login-html';

export interface MockForumServer {
  readonly port: number;
  readonly origin: string;
  readonly requests: readonly RecordedRequest[];
  url(path: string): string;
  injectFault(rule: ForumFaultRule): void;
  clearFaults(): void;
  setRedditAuthMode(mode: RedditAuthMode): void;
  setResponseDelay(delayMs: number): void;
  reset(): void;
  close(): Promise<void>;
}

const DISCOURSE_POSTS = [
  {
    id: 1001,
    post_number: 1,
    username: 'alice',
    cooked: '<p>Opening post asking how prompt caching works in extensions.</p>',
    rawText: 'Opening post asking how prompt caching works in extensions.',
    created_at: '2026-05-10T10:00:00.000Z',
    rawDate: '2026-05-10 10:00:00 UTC',
    like_count: 5,
    actions_summary: [{ id: 2, count: 5 }]
  },
  {
    id: 1002,
    post_number: 2,
    username: 'bob',
    cooked: '<p>Keep tools and system prompt byte-identical and put page context in the user turn.</p>',
    rawText: 'Keep tools and system prompt byte-identical and put page context in the user turn.',
    created_at: '2026-05-10T10:15:00.000Z',
    rawDate: '2026-05-10 10:15:00 UTC',
    like_count: 12,
    accepted_answer: true,
    actions_summary: [{ id: 2, count: 12 }]
  },
  {
    id: 1003,
    post_number: 3,
    username: 'carol',
    cooked: '<p>+1 thanks!</p>',
    rawText: '+1 thanks!',
    created_at: '2026-05-10T10:30:00.000Z',
    rawDate: '2026-05-10 10:30:00 UTC',
    like_count: 1,
    actions_summary: [{ id: 2, count: 1 }]
  }
] as const;

const DISCOURSE_TOPICS = [
  {
    id: 101,
    title: 'Mock Discourse Discussion on Caching',
    fancy_title: 'Mock Discourse Discussion on Caching',
    slug: 'mock-discourse-discussion-on-caching',
    posts_count: 3,
    highest_post_number: 3,
    last_posted_at: '2026-05-10T10:30:00.000Z',
    bumped_at: '2026-05-10T10:30:00.000Z',
    excerpt: 'Opening post asking how prompt caching works in extensions.',
    pinned: false,
    like_count: 18,
    has_accepted_answer: true
  },
  {
    id: 102,
    title: 'MV3 User Scripts Isolation Tips',
    fancy_title: 'MV3 User Scripts Isolation Tips',
    slug: 'mv3-user-scripts-isolation-tips',
    posts_count: 2,
    highest_post_number: 2,
    last_posted_at: '2026-05-11T09:00:00.000Z',
    bumped_at: '2026-05-11T09:00:00.000Z',
    excerpt: 'Configuring per-script worldId values avoids cross-script global collisions.',
    pinned: false,
    like_count: 9,
    has_accepted_answer: false
  }
] as const;

function delay(ms: number): Promise<void> {
  return new Promise(resolveDelay => {
    setTimeout(resolveDelay, ms);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

function sendHtml(res: ServerResponse, status: number, html: string, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(html);
}

function sendText(res: ServerResponse, status: number, text: string, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(text);
}

function matchesFault(pathname: string, rule: ForumFaultRule): boolean {
  if (typeof rule.pathPattern === 'string') {
    return pathname.startsWith(rule.pathPattern);
  }
  return rule.pathPattern.test(pathname);
}

function buildDiscourseTopicHtml(baseUri: string): string {
  const articles = DISCOURSE_POSTS.map(
    post => `<article data-post-id="${post.id}" data-post-number="${post.post_number}"><div class="cooked">${post.cooked}</div></article>`
  ).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Mock Discourse Discussion on Caching</title>
  <meta name="generator" content="Discourse 3.4.0 - https://github.com/discourse/discourse" />
  <meta name="discourse-base-uri" content="${baseUri}" />
  <meta property="og:site_name" content="Mock Discourse Forum" />
</head>
<body>
  <div id="data-discourse-setup" data-base-uri="${baseUri}"></div>
  <div id="data-preloaded" data-preloaded="{&quot;currentUser&quot;:&quot;{\\&quot;username\\&quot;:\\&quot;mock_user\\&quot;}&quot;}"></div>
  <span class="current-user">mock_user</span>
  <main>
    <h1>Mock Discourse Discussion on Caching</h1>
    ${articles}
  </main>
</body>
</html>`;
}

function buildDiscourseRawText(): string {
  return DISCOURSE_POSTS.map(post => `${post.username} | ${post.rawDate} | #${post.post_number}\n${post.rawText}`).join(
    '\n\n-------------------------\n\n'
  );
}

function buildWordPressPosts(origin: string, wpPrefix: string) {
  const base = `${origin}${wpPrefix}`;
  return [
    {
      id: 42,
      title: { rendered: 'Mock WordPress Article' },
      link: `${base}/2026/05/mock-wp-post/`,
      date_gmt: '2026-05-14T17:02:05',
      modified_gmt: '2026-05-14T18:00:00',
      content: { rendered: '<p>Full WordPress article body with details on browser automation.</p>' },
      excerpt: { rendered: '<p>Short WordPress excerpt.</p>' },
      author: 1,
      categories: [7],
      _embedded: {
        author: [{ id: 1, name: 'WP Author' }]
      }
    },
    {
      id: 43,
      title: { rendered: 'Second WordPress Engineering Post' },
      link: `${base}/2026/05/second-wp-post/`,
      date_gmt: '2026-05-13T11:30:00',
      modified_gmt: '2026-05-13T12:00:00',
      content: { rendered: '<p>Notes on REST API pagination and rate limits.</p>' },
      excerpt: { rendered: '<p>Pagination notes.</p>' },
      author: 1,
      categories: [7],
      _embedded: {
        author: [{ id: 1, name: 'WP Author' }]
      }
    }
  ];
}

const WP_COMMENTS = [
  {
    id: 201,
    post: 42,
    parent: 0,
    author_name: 'Reader One',
    date_gmt: '2026-05-14T19:00:00',
    content: { rendered: '<p>First reader comment.</p>' }
  },
  {
    id: 202,
    post: 42,
    parent: 201,
    author_name: 'Reader Two',
    date_gmt: '2026-05-14T19:15:00',
    content: { rendered: '<p>Nested reply to Reader One.</p>' }
  }
] as const;

function buildWordPressPostHtml(origin: string, wpPrefix: string): string {
  const base = `${origin}${wpPrefix}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Mock WordPress Article — Mock WordPress Blog</title>
  <link rel="https://api.w.org/" href="${base}/wp-json/" />
  <link rel="shortlink" href="${base}/?p=42" />
  <meta property="og:site_name" content="Mock WordPress Blog" />
</head>
<body class="single single-post postid-42">
  <article id="post-42">
    <h1>Mock WordPress Article</h1>
    <div class="entry-content"><p>Full WordPress article body with details on browser automation.</p></div>
  </article>
</body>
</html>`;
}

function buildHnStoryHtml(): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Show HN: Mock Local Extension Architecture | Hacker News</title></head>
<body>
  <table id="hnmain">
    <tr class="athing submission" id="42001">
      <td class="title"><span class="titleline"><a href="https://example.com/hn-story">Mock HN Story Title</a></span></td>
    </tr>
  </table>
</body>
</html>`;
}

function buildHnFrontpageHtml(): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Hacker News</title></head>
<body>
  <table id="hnmain">
    <tr><td><a href="/item?id=42001">Show HN: Mock Local Extension Architecture</a></td></tr>
  </table>
</body>
</html>`;
}

const HN_ITEM_42001 = {
  id: 42001,
  type: 'story',
  author: 'pg_mock',
  title: 'Show HN: Mock Local Extension Architecture',
  text: '<p>We built a mock HN story for E2E verification.</p>',
  url: 'https://example.com/hn-story',
  points: 185,
  created_at_i: 1747200000,
  children: [
    {
      id: 42002,
      type: 'comment',
      author: 'commenter1',
      text: '<p>Top-level HN comment discussing MV3 isolation.</p>',
      created_at_i: 1747200600,
      children: [
        {
          id: 42003,
          type: 'comment',
          author: 'commenter2',
          text: '<p>Nested reply referencing item 42002.</p>',
          created_at_i: 1747201200,
          children: []
        }
      ]
    }
  ]
} as const;

const REDDIT_POST_LISTING = {
  kind: 'Listing',
  data: {
    children: [
      {
        kind: 't3',
        data: {
          id: '1abc2de',
          title: 'Mock Reddit Post Title',
          selftext: 'Opening Reddit post body.',
          author: 'op_user',
          subreddit: 'testing',
          subreddit_name_prefixed: 'r/testing',
          permalink: '/r/testing/comments/1abc2de/mock_reddit_post/',
          num_comments: 4,
          created_utc: 1750000000,
          score: 88,
          is_self: true,
          link_flair_text: 'Discussion'
        }
      }
    ]
  }
} as const;

const REDDIT_COMMENTS_LISTING = {
  kind: 'Listing',
  data: {
    children: [
      {
        kind: 't1',
        data: {
          id: 'c1',
          parent_id: 't3_1abc2de',
          author: 'u1',
          body: 'Top level Reddit comment.',
          created_utc: 1750000300,
          score: 25,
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
                    body: 'Direct reply to c1.',
                    created_utc: 1750000600,
                    score: 11,
                    replies: {
                      kind: 'Listing',
                      data: {
                        children: [
                          {
                            kind: 'more',
                            data: {
                              parent_id: 't1_c2',
                              children: []
                            }
                          }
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
      {
        kind: 'more',
        data: {
          parent_id: 't3_1abc2de',
          children: ['c3', 'c4']
        }
      }
    ]
  }
} as const;

function buildRedditShredditSearchHtml(type: string, cursor: string | null): string {
  if (type === 'comments') {
    return `<div data-testid="search-sdui-comment-unit" data-faceplate-tracking-context="{&quot;comment&quot;:{&quot;id&quot;:&quot;t1_c1&quot;},&quot;post&quot;:{&quot;id&quot;:&quot;t3_1abc2de&quot;,&quot;title&quot;:&quot;Mock Reddit Post Title&quot;},&quot;subreddit&quot;:{&quot;name&quot;:&quot;testing&quot;}}">
  <div data-testid="search-comment-content">
    <a label="u1 details" href="/user/u1">u1</a>
    <faceplate-timeago ts="2026-06-15T15:11:00.000000+0000"></faceplate-timeago>
    <a href="/r/testing/comments/1abc2de/mock_reddit_post/c1/">permalink</a>
    <div id="search-comment-c1-post-rtjson-content"><p>Top level Reddit comment.</p></div>
  </div>
</div>`;
  }

  const nextPartial =
    cursor === 'p2'
      ? ''
      : '\n<faceplate-partial src="/svc/shreddit/search/?q=mock&amp;type=posts&amp;sort=relevance&amp;cursor=p2"></faceplate-partial>';

  return `<div data-testid="search-post-unit" data-faceplate-tracking-context="{&quot;post&quot;:{&quot;id&quot;:&quot;t3_1abc2de&quot;,&quot;title&quot;:&quot;Mock Reddit Post Title&quot;,&quot;score&quot;:88,&quot;number_of_comments&quot;:4},&quot;subreddit&quot;:{&quot;name&quot;:&quot;testing&quot;},&quot;profile&quot;:{&quot;name&quot;:&quot;op_user&quot;}}">
  <a data-testid="post-title" href="/r/testing/comments/1abc2de/mock_reddit_post/">Mock Reddit Post Title</a>
  <faceplate-timeago ts="2026-06-15T15:06:00.000000+0000"></faceplate-timeago>
  <div data-testid="search-counter-row">
    <faceplate-number number="88"></faceplate-number> votes
    <faceplate-number number="4"></faceplate-number> comments
  </div>
</div>${nextPartial}`;
}

export async function startMockForumServer(): Promise<MockForumServer> {
  const requests: RecordedRequest[] = [];
  const faults: ForumFaultRule[] = [];
  let nextRequestId = 1;
  let redditAuthMode: RedditAuthMode = 'ok';
  let responseDelayMs = 0;
  let origin = '';

  const checkRedditGate = (res: ServerResponse): boolean => {
    if (redditAuthMode === '403') {
      sendJson(res, 403, { message: 'Forbidden', error: 403 });
      return true;
    }
    if (redditAuthMode === 'login-html') {
      sendHtml(
        res,
        200,
        '<!doctype html><html><body><form action="/login"><input type="password" name="password">Log in to Reddit</form></body></html>'
      );
      return true;
    }
    return false;
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? '/';
    const isTls = Boolean((req.socket as { encrypted?: boolean }).encrypted);
    const fallbackOrigin = origin ? (isTls ? origin.replace(/^http:/, 'https:') : origin) : `${isTls ? 'https' : 'http'}://127.0.0.1`;
    const parsedUrl = new URL(rawUrl, fallbackOrigin);
    const pathname = parsedUrl.pathname;
    const body = await readRequestBody(req);

    requests.push({
      id: nextRequestId++,
      timestamp: Date.now(),
      method: req.method ?? 'GET',
      url: rawUrl,
      pathname,
      query: extractQueryMap(parsedUrl.searchParams),
      headers: normalizeHeaders(req.headers),
      rawHeaders: [...req.rawHeaders],
      body,
      json: parseJsonSafe(body)
    });

    const activeFault = faults.find(rule => matchesFault(pathname, rule) && (rule.remaining === undefined || rule.remaining > 0));
    const effectiveDelay = activeFault?.delayMs ?? responseDelayMs;
    if (effectiveDelay > 0) {
      await delay(effectiveDelay);
    }

    if (activeFault) {
      if (activeFault.remaining !== undefined) {
        activeFault.remaining -= 1;
      }
      const headers: Record<string, string> = {
        'Content-Type': activeFault.contentType ?? 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      };
      if (activeFault.retryAfterSeconds !== undefined) {
        headers['Retry-After'] = String(activeFault.retryAfterSeconds);
      }
      res.writeHead(activeFault.status, headers);
      res.end(activeFault.body ?? JSON.stringify({ error: `Mock fault ${activeFault.status}` }));
      return;
    }

    if (pathname === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    // --- Discourse routes (root or /discourse sub-path) ---
    const isDiscourseSubpath = pathname === '/discourse' || pathname.startsWith('/discourse/');
    const discoursePath = isDiscourseSubpath ? pathname.slice('/discourse'.length) || '/' : pathname;
    const discourseBaseUri = isDiscourseSubpath ? '/discourse' : '';

    if (/^\/t\/[^/]+\/\d+(?:\/\d+)?$/.test(discoursePath)) {
      sendHtml(res, 200, buildDiscourseTopicHtml(discourseBaseUri));
      return;
    }

    const discourseTopicJsonMatch = /^\/t\/(\d+)\.json$/.exec(discoursePath);
    if (discourseTopicJsonMatch) {
      const topicId = Number(discourseTopicJsonMatch[1]);
      const usernameFilter = parsedUrl.searchParams.get('username_filters');
      const filteredPosts = usernameFilter
        ? DISCOURSE_POSTS.filter(p => p.username.toLowerCase() === usernameFilter.toLowerCase())
        : [...DISCOURSE_POSTS];

      sendJson(res, 200, {
        id: topicId,
        title: 'Mock Discourse Discussion on Caching',
        fancy_title: 'Mock Discourse Discussion on Caching',
        slug: 'mock-discourse-discussion-on-caching',
        posts_count: filteredPosts.length,
        highest_post_number: 3,
        details: { created_by: { username: 'alice' } },
        accepted_answer: { post_number: 2, username: 'bob' },
        post_stream: {
          stream: DISCOURSE_POSTS.map(p => p.id),
          posts: filteredPosts
        }
      });
      return;
    }

    if (/^\/t\/\d+\/posts\.json$/.test(discoursePath)) {
      const requestedIds = new Set(parsedUrl.searchParams.getAll('post_ids[]').map(v => Number(v)));
      const posts = requestedIds.size > 0 ? DISCOURSE_POSTS.filter(p => requestedIds.has(p.id)) : [...DISCOURSE_POSTS];
      sendJson(res, 200, { post_stream: { posts } });
      return;
    }

    if (/^\/raw\/\d+$/.test(discoursePath)) {
      const page = Number(parsedUrl.searchParams.get('page') ?? '1');
      if (page > 1) {
        sendText(res, 404, '');
        return;
      }
      sendText(res, 200, buildDiscourseRawText());
      return;
    }

    if (discoursePath === '/latest.json' || discoursePath === '/top.json') {
      sendJson(res, 200, { topic_list: { topics: DISCOURSE_TOPICS } });
      return;
    }

    if (discoursePath === '/search.json') {
      const q = (parsedUrl.searchParams.get('q') ?? '').trim().toLowerCase();
      const matchedTopics = DISCOURSE_TOPICS.filter(t => !q || t.title.toLowerCase().includes(q) || t.excerpt.toLowerCase().includes(q));
      const matchedPosts = DISCOURSE_POSTS.filter(p => !q || p.rawText.toLowerCase().includes(q)).map(p => ({
        id: p.id,
        topic_id: 101,
        post_number: p.post_number,
        username: p.username,
        blurb: p.rawText,
        created_at: p.created_at
      }));
      sendJson(res, 200, { topics: matchedTopics, posts: matchedPosts });
      return;
    }

    if (discoursePath === '/site/basic-info.json') {
      sendJson(res, 200, { title: 'Mock Discourse Forum', favicon_url: '/favicon.ico' });
      return;
    }

    if (discoursePath === '/about.json') {
      sendJson(res, 200, { about: { title: 'Mock Discourse Forum' } });
      return;
    }

    // --- WordPress routes (root or /wp sub-path) ---
    const isWpSubpath = pathname === '/wp' || pathname.startsWith('/wp/');
    const wpPath = isWpSubpath ? pathname.slice('/wp'.length) || '/' : pathname;
    const wpPrefix = isWpSubpath ? '/wp' : '';

    if (wpPath === '/2026/05/mock-wp-post/' || (wpPath === '/' && parsedUrl.searchParams.get('p') === '42')) {
      sendHtml(res, 200, buildWordPressPostHtml(origin, wpPrefix));
      return;
    }

    if (wpPath === '/wp-json/' || wpPath === '/wp-json') {
      sendJson(res, 200, {
        name: 'Mock WordPress Blog',
        namespaces: ['oembed/1.0', 'wp/v2'],
        home: `${origin}${wpPrefix}`,
        site_icon_url: ''
      });
      return;
    }

    if (wpPath === '/wp-json/wp/v2/posts') {
      const allPosts = buildWordPressPosts(origin, wpPrefix);
      const search = (parsedUrl.searchParams.get('search') ?? '').trim().toLowerCase();
      const include = parsedUrl.searchParams.get('include');
      let filtered = allPosts.filter(p => {
        if (!search) {
          return true;
        }
        return p.title.rendered.toLowerCase().includes(search) || p.content.rendered.toLowerCase().includes(search);
      });
      if (include) {
        const ids = new Set(include.split(',').map(v => Number(v.trim())));
        filtered = filtered.filter(p => ids.has(p.id));
      }
      const perPage = Math.max(1, Number(parsedUrl.searchParams.get('per_page') ?? '10') || 10);
      const page = Math.max(1, Number(parsedUrl.searchParams.get('page') ?? '1') || 1);
      const total = filtered.length;
      const totalPages = Math.max(1, Math.ceil(total / perPage));
      if (page > totalPages) {
        sendJson(res, 400, { code: 'rest_post_invalid_page_number', message: 'Page number out of range.' });
        return;
      }
      const start = (page - 1) * perPage;
      const slice = filtered.slice(start, start + perPage);
      sendJson(res, 200, slice, {
        'X-WP-Total': String(total),
        'X-WP-TotalPages': String(totalPages)
      });
      return;
    }

    const wpSinglePostMatch = /^\/wp-json\/wp\/v2\/posts\/(\d+)$/.exec(wpPath);
    if (wpSinglePostMatch) {
      const id = Number(wpSinglePostMatch[1]);
      const found = buildWordPressPosts(origin, wpPrefix).find(p => p.id === id);
      if (!found) {
        sendJson(res, 404, { code: 'rest_post_invalid_id', message: 'Invalid post ID.' });
        return;
      }
      sendJson(res, 200, found);
      return;
    }

    const wpSinglePageMatch = /^\/wp-json\/wp\/v2\/pages\/(\d+)$/.exec(wpPath);
    if (wpSinglePageMatch) {
      const id = Number(wpSinglePageMatch[1]);
      if (id === 99) {
        sendJson(res, 200, {
          id: 99,
          title: { rendered: 'Mock WP Page' },
          link: `${origin}${wpPrefix}/mock-wp-page/`,
          date_gmt: '2026-05-14T10:00:00',
          modified_gmt: '2026-05-14T10:00:00',
          content: { rendered: '<p>Standalone WordPress page content.</p>' },
          excerpt: { rendered: '<p>Standalone WordPress page.</p>' },
          author: 1
        });
        return;
      }
      sendJson(res, 404, { code: 'rest_post_invalid_id', message: 'Invalid page ID.' });
      return;
    }

    if (wpPath === '/wp-json/wp/v2/comments') {
      const postFilter = parsedUrl.searchParams.get('post');
      const search = (parsedUrl.searchParams.get('search') ?? '').trim().toLowerCase();
      const order = parsedUrl.searchParams.get('order') === 'desc' ? 'desc' : 'asc';
      const filtered = WP_COMMENTS.filter(c => {
        if (postFilter && c.post !== Number(postFilter)) {
          return false;
        }
        if (search && !c.content.rendered.toLowerCase().includes(search) && !c.author_name.toLowerCase().includes(search)) {
          return false;
        }
        return true;
      });
      const ordered = order === 'desc' ? [...filtered].reverse() : [...filtered];
      const perPage = Math.max(1, Number(parsedUrl.searchParams.get('per_page') ?? '100') || 100);
      const page = Math.max(1, Number(parsedUrl.searchParams.get('page') ?? '1') || 1);
      const total = ordered.length;
      const totalPages = Math.max(1, Math.ceil(total / perPage));
      if (page > totalPages) {
        sendJson(res, 400, { code: 'rest_comment_invalid_page_number', message: 'Page out of range.' });
        return;
      }
      const start = (page - 1) * perPage;
      sendJson(res, 200, ordered.slice(start, start + perPage), {
        'X-WP-Total': String(total),
        'X-WP-TotalPages': String(totalPages)
      });
      return;
    }

    if (wpPath === '/wp-json/wp/v2/categories') {
      const search = (parsedUrl.searchParams.get('search') ?? '').trim().toLowerCase();
      const categories = [{ id: 7, name: 'Engineering', slug: 'engineering' }].filter(
        c => !search || c.name.toLowerCase().includes(search) || c.slug.includes(search)
      );
      sendJson(res, 200, categories);
      return;
    }

    // --- Hacker News + Algolia routes ---
    if (pathname === '/item') {
      sendHtml(res, 200, buildHnStoryHtml());
      return;
    }

    if (pathname === '/hn') {
      sendHtml(res, 200, buildHnFrontpageHtml());
      return;
    }

    const hnItemMatch = /^\/api\/v1\/items\/(\d+)$/.exec(pathname);
    if (hnItemMatch) {
      const id = Number(hnItemMatch[1]);
      if (id === 42001) {
        sendJson(res, 200, HN_ITEM_42001);
        return;
      }
      sendJson(res, 404, { error: 'Item not found' });
      return;
    }

    if (pathname === '/api/v1/search' || pathname === '/api/v1/search_by_date') {
      const tags = parsedUrl.searchParams.get('tags') ?? 'story';
      const query = (parsedUrl.searchParams.get('query') ?? '').trim().toLowerCase();
      const page = Math.max(0, Number(parsedUrl.searchParams.get('page') ?? '0') || 0);

      if (tags.includes('comment')) {
        const allComments = [
          {
            objectID: '42002',
            story_id: 42001,
            story_title: 'Show HN: Mock Local Extension Architecture',
            parent_id: 42001,
            comment_text: 'Top-level HN comment discussing MV3 isolation.',
            author: 'commenter1',
            created_at: '2025-05-14T05:30:00Z',
            created_at_i: 1747200600
          }
        ];
        const hits = allComments.filter(h => !query || h.comment_text.toLowerCase().includes(query));
        sendJson(res, 200, { hits: page === 0 ? hits : [], nbHits: hits.length, page, nbPages: 1 });
        return;
      }

      const allStories = [
        {
          objectID: '42001',
          title: 'Show HN: Mock Local Extension Architecture',
          story_text: 'We built a mock HN story for E2E verification.',
          author: 'pg_mock',
          points: 185,
          num_comments: 2,
          created_at: '2025-05-14T05:20:00Z',
          created_at_i: 1747200000
        }
      ];
      const hits = allStories.filter(h => !query || h.title.toLowerCase().includes(query) || h.story_text.toLowerCase().includes(query));
      sendJson(res, 200, { hits: page === 0 ? hits : [], nbHits: hits.length, page, nbPages: 1 });
      return;
    }

    // --- Reddit routes ---
    if (/^\/r\/[^/]+\/comments\/[a-z0-9]+(?:\/[^/]*)?\/?$/i.test(pathname)) {
      if (checkRedditGate(res)) {
        return;
      }
      sendHtml(
        res,
        200,
        '<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Mock Reddit Post Title : testing</title></head><body><main><h1>Mock Reddit Post Title</h1><p>Opening Reddit post body.</p></main></body></html>'
      );
      return;
    }

    if (/^\/comments\/[a-z0-9]+\/_\/[a-z0-9]+\.json$/i.test(pathname)) {
      if (checkRedditGate(res)) {
        return;
      }
      sendJson(res, 200, [
        REDDIT_POST_LISTING,
        {
          kind: 'Listing',
          data: {
            children: [
              {
                kind: 't1',
                data: {
                  id: 'c2',
                  parent_id: 't1_c1',
                  author: 'u2',
                  body: 'Direct reply to c1.',
                  created_utc: 1750000600,
                  score: 11,
                  replies: {
                    kind: 'Listing',
                    data: {
                      children: [
                        {
                          kind: 't1',
                          data: {
                            id: 'c5',
                            parent_id: 't1_c2',
                            author: 'u5',
                            body: 'Continued deep reply under c2.',
                            created_utc: 1750001500,
                            score: 4,
                            replies: ''
                          }
                        }
                      ]
                    }
                  }
                }
              }
            ]
          }
        }
      ]);
      return;
    }

    if (/^\/comments\/[a-z0-9]+\.json$/i.test(pathname)) {
      if (checkRedditGate(res)) {
        return;
      }
      sendJson(res, 200, [REDDIT_POST_LISTING, REDDIT_COMMENTS_LISTING]);
      return;
    }

    if (pathname === '/api/morechildren.json') {
      if (checkRedditGate(res)) {
        return;
      }
      sendJson(res, 200, {
        json: {
          errors: [],
          data: {
            things: [
              {
                kind: 't1',
                data: {
                  id: 'c3',
                  parent_id: 't3_1abc2de',
                  author: 'u3',
                  body: 'Expanded via morechildren #1.',
                  created_utc: 1750000900,
                  score: 7
                }
              },
              {
                kind: 't1',
                data: {
                  id: 'c4',
                  parent_id: 't1_c3',
                  author: 'u4',
                  body: 'Expanded via morechildren #2.',
                  created_utc: 1750001200,
                  score: 3
                }
              }
            ]
          }
        }
      });
      return;
    }

    if (/^\/(?:new|hot|top|rising)\.json$/i.test(pathname) || /^\/r\/[^/]+\/(?:new|hot|top|rising)\.json$/i.test(pathname)) {
      if (checkRedditGate(res)) {
        return;
      }
      sendJson(res, 200, REDDIT_POST_LISTING);
      return;
    }

    if (pathname === '/svc/shreddit/search/' || /^\/svc\/shreddit\/r\/[^/]+\/search\/$/i.test(pathname)) {
      if (checkRedditGate(res)) {
        return;
      }
      const type = parsedUrl.searchParams.get('type') ?? 'posts';
      const cursor = parsedUrl.searchParams.get('cursor');
      sendHtml(res, 200, buildRedditShredditSearchHtml(type, cursor));
      return;
    }

    sendJson(res, 404, { error: `Mock forum route not found: ${pathname}` });
  };

  const tlsCert = getMockForumTlsCert();
  const httpServer = createHttpServer((req, res) => {
    void handleRequest(req, res);
  });
  const httpsServer = createHttpsServer(tlsCert, (req, res) => {
    void handleRequest(req, res);
  });
  const activeSockets = new Set<Socket>();

  const tcpServer = createNetServer(socket => {
    activeSockets.add(socket);
    socket.once('close', () => {
      activeSockets.delete(socket);
    });
    socket.on('error', () => {
      // Ignore transient client disconnects during test teardown.
    });
    socket.once('readable', () => {
      const firstByte = socket.read(1) as Buffer | null;
      if (!firstByte || firstByte.length === 0) {
        return;
      }
      socket.unshift(firstByte);
      if (firstByte[0] === 0x16) {
        httpsServer.emit('connection', socket);
      } else {
        httpServer.emit('connection', socket);
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    tcpServer.once('error', rejectListen);
    tcpServer.listen(0, '127.0.0.1', () => {
      tcpServer.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const address = tcpServer.address() as AddressInfo;
  const port = address.port;
  origin = `http://127.0.0.1:${port}`;

  return {
    port,
    origin,
    requests,
    url(path: string): string {
      return `${origin}${path.startsWith('/') ? path : `/${path}`}`;
    },
    injectFault(rule: ForumFaultRule): void {
      faults.push({ ...rule });
    },
    clearFaults(): void {
      faults.length = 0;
    },
    setRedditAuthMode(mode: RedditAuthMode): void {
      redditAuthMode = mode;
    },
    setResponseDelay(delayMs: number): void {
      responseDelayMs = Math.max(0, delayMs);
    },
    reset(): void {
      requests.length = 0;
      faults.length = 0;
      nextRequestId = 1;
      redditAuthMode = 'ok';
      responseDelayMs = 0;
    },
    async close(): Promise<void> {
      for (const socket of activeSockets) {
        socket.destroy();
      }
      activeSockets.clear();
      httpServer.closeIdleConnections?.();
      httpServer.closeAllConnections?.();
      httpsServer.closeIdleConnections?.();
      httpsServer.closeAllConnections?.();
      await Promise.all([
        new Promise<void>((resolveClose, rejectClose) => {
          if (!tcpServer.listening) {
            resolveClose();
            return;
          }
          tcpServer.close(err => {
            if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
              rejectClose(err);
            } else {
              resolveClose();
            }
          });
        }),
        closeHttpServerCleanly(httpServer),
        closeHttpServerCleanly(httpsServer)
      ]);
    }
  };
}

// An invented forum that behaves like Discourse as far as a reader can tell: a topic page shows 20 posts and loads the
// next ones while you scroll, and the JSON gives 20 posts and the ids of all the others.
import type { SiteResponse } from '../site';
import { type Post, TOPICS, type Topic } from './thread';

const CHUNK = 20;
const SITE_NAME = '柴米油卡论坛';

const json = (value: unknown): SiteResponse => ({ status: 200, type: 'application/json; charset=utf-8', body: JSON.stringify(value) });
const escaped = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const cooked = (text: string): string =>
  text
    .split('\n')
    .map(line => `<p>${escaped(line)}</p>`)
    .join('');

const postJson = (topic: Topic, post: Post) => ({
  id: post.id,
  topic_id: topic.id,
  topic_slug: topic.slug,
  post_number: post.number,
  username: post.author,
  created_at: post.at,
  cooked: cooked(post.text),
  reply_to_post_number: post.replyTo ?? null,
  actions_summary: post.likes > 0 ? [{ id: 2, count: post.likes }] : []
});

const summaryJson = (topic: Topic) => ({
  id: topic.id,
  title: topic.title,
  fancy_title: escaped(topic.title),
  slug: topic.slug,
  posts_count: topic.posts.length,
  highest_post_number: topic.posts.length,
  created_at: topic.posts[0]?.at,
  last_posted_at: topic.posts.at(-1)?.at
});

/** Twenty posts with this floor among them, a few before it for context. */
function around(topic: Topic, floor: number): readonly Post[] {
  const from = Math.max(0, Math.min(floor - 6, topic.posts.length - CHUNK));
  return topic.posts.slice(from, from + CHUNK);
}

function shown(topic: Topic, url: URL, floor: string | undefined): readonly Post[] {
  const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
  return floor ? around(topic, Number(floor)) : topic.posts.slice((page - 1) * CHUNK, page * CHUNK);
}

function search(query: string) {
  const words = query.split(/\s+/).filter(Boolean);
  const inTopic = words.find(word => word.startsWith('topic:'))?.slice('topic:'.length);
  const terms = words.filter(word => !/^\w+:/.test(word)).map(word => word.toLowerCase());
  const hits = (terms.length > 0 ? TOPICS : [])
    .filter(topic => !inTopic || String(topic.id) === inTopic)
    .map(topic => {
      const found = topic.posts.filter(post => {
        const text = `${post.number === 1 ? topic.title : ''} ${post.text}`.toLowerCase();
        return terms.every(term => text.includes(term));
      });
      const ordered = words.includes('order:latest') ? found.toReversed() : found;
      // Across the whole site a topic counts once; asked about one topic, its posts are listed.
      return { topic, posts: ordered.slice(0, inTopic ? CHUNK : 1) };
    })
    .filter(({ posts }) => posts.length > 0);
  return hits;
}

const dayOf = (at: string): string => {
  const [year, month, day] = at.slice(0, 10).split('-').map(Number);
  return `${year} 年 ${month} 月 ${day} 日`;
};

const page = (title: string, body: string): SiteResponse => ({
  status: 200,
  type: 'text/html; charset=utf-8',
  body: `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Discourse 3.4.0">
<meta property="og:site_name" content="${SITE_NAME}">
<title>${escaped(title)} - ${SITE_NAME}</title>
<link rel="stylesheet" href="/forum/forum.css">
</head>
<body>
<header><a class="logo" href="/latest">${SITE_NAME}</a> <form action="/search"><input type="search" name="q" aria-label="搜索" placeholder="搜索"></form></header>
<main>${body}</main>
<footer>论坛、银行、卡和人都是编的，只用来做测试。</footer>
<script src="/forum/forum.js"></script>
</body>
</html>
`
});

/** The page's script builds the same markup for the posts it loads; see forum.js. */
const article = (post: Post): string => `<article class="post" id="post_${post.number}" data-post-id="${post.id}">
<div class="names"><b>${escaped(post.author)}</b> <a href="#post_${post.number}">${post.number} 楼</a> <time datetime="${post.at}">${dayOf(post.at)}</time>${
  post.replyTo ? ` <span class="reply-to">回复 ${post.replyTo} 楼</span>` : ''
}</div>
<div class="cooked">${cooked(post.text)}</div>
<button type="button" class="like">赞 <span>${post.likes}</span></button>
</article>`;

const topicPage = (topic: Topic, posts: readonly Post[]): SiteResponse => {
  const address = `/t/${topic.slug}/${topic.id}`;
  return page(
    topic.title,
    `<h1>${escaped(topic.title)}</h1>
<p class="jump">共 ${topic.posts.length} 楼 · <a href="${address}">第一楼</a> · <a href="${address}/${topic.posts.length}">最新</a></p>
<button type="button" id="load-earlier">加载前面的</button>
<div id="posts" data-topic-id="${topic.id}" data-stream="${topic.posts.map(post => post.id).join(',')}">${posts.map(article).join('\n')}</div>
<button type="button" id="load-more">加载更多</button>
<form id="reply"><textarea name="text" aria-label="回复" placeholder="写点什么"></textarea> <button type="submit">回复</button></form>`
  );
};

const listPage = (title: string, rows: readonly { topic: Topic; post?: Post }[]): SiteResponse =>
  page(
    title,
    `<h1>${escaped(title)}</h1>
<ul class="topics">${rows
      .map(({ topic, post }) => {
        const address = `/t/${topic.slug}/${topic.id}${post ? `/${post.number}` : ''}`;
        const about = post
          ? `${post.number} 楼：${escaped(post.text)}`
          : `${topic.posts.length} 楼，最后回复 ${dayOf(topic.posts.at(-1)?.at ?? '')}`;
        return `<li><a href="${address}">${escaped(topic.title)}</a><p>${about}</p></li>`;
      })
      .join('')}</ul>`
  );

export function forum(url: URL): SiteResponse | undefined {
  const { pathname, searchParams } = url;
  if (pathname === '/latest.json') {
    return json({ topic_list: { topics: TOPICS.map(summaryJson) } });
  }
  if (pathname === '/latest') {
    return listPage(
      '最新主题',
      TOPICS.map(topic => ({ topic }))
    );
  }
  if (pathname === '/search.json' || pathname === '/search') {
    const query = searchParams.get('q') ?? '';
    const hits = search(query);
    return pathname === '/search'
      ? listPage(
          `搜索：${query}`,
          hits.flatMap(({ topic, posts }) => posts.map(post => ({ topic, post })))
        )
      : json({
          topics: hits.map(({ topic }) => summaryJson(topic)),
          posts: hits.flatMap(({ topic, posts }) => posts.map(post => ({ ...postJson(topic, post), blurb: post.text.slice(0, 200) })))
        });
  }

  // /t/ID, /t/slug/ID, each with an optional floor and an optional .json; and /t/ID/posts.json with ids.
  const [, id, floor, tail] =
    /^\/t\/(?:[^/]*[^/\d][^/]*\/)?(\d+)(?:\/(\d+))?(\/posts\.json|\.json)?\/?$/.exec(decodeURIComponent(pathname)) ?? [];
  const topic = TOPICS.find(t => String(t.id) === id);
  if (!topic) {
    return undefined;
  }
  if (tail === '/posts.json') {
    const wanted = new Set(searchParams.getAll('post_ids[]').map(Number));
    const posts = topic.posts.filter(post => wanted.size === 0 || wanted.has(post.id)).slice(0, CHUNK);
    return json({ id: topic.id, post_stream: { posts: posts.map(post => postJson(topic, post)) } });
  }
  const posts = shown(topic, url, floor);
  return tail
    ? json({
        ...summaryJson(topic),
        chunk_size: CHUNK,
        post_stream: { posts: posts.map(post => postJson(topic, post)), stream: topic.posts.map(post => post.id) }
      })
    : topicPage(topic, posts);
}

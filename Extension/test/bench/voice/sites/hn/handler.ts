// The bench's own Hacker News. The same stories are served in two ways: as pages below /hn/ of the bench's site, and
// under the addresses of the real site and its two public APIs, for products with a reader built in. An adapter that
// routes those three hosts here never touches the real ones.
import type { SiteResponse } from '../site';
import { type Comment, countComments, FRONT_PAGE, FRESH, STORIES, type Story } from './data';

const HOUR_MS = 3_600_000;
const FRONT_HOST = 'news.ycombinator.com';
const API_HOST = 'hacker-news.firebaseio.com';
const SEARCH_HOST = 'hn.algolia.com';

const html = (body: string): SiteResponse => ({ status: 200, type: 'text/html; charset=utf-8', body });
const json = (value: unknown): SiteResponse => ({ status: 200, type: 'application/json; charset=utf-8', body: JSON.stringify(value) });
const notFound: SiteResponse = { status: 404, type: 'text/plain; charset=utf-8', body: 'not found' };

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;
const age = (hours: number): string => (hours < 1 ? plural(Math.round(hours * 60), 'minute') : plural(Math.round(hours), 'hour'));

const storyOf = (id: number): Story | undefined => STORIES.find(story => story.id === id);
const newest = (): Story[] => [...STORIES].sort((a, b) => a.hoursAgo - b.hoursAgo);
const isAsk = (story: Story): boolean => story.title.startsWith('Ask HN');
const isShow = (story: Story): boolean => story.title.startsWith('Show HN');

/** A comment with its place in the tree. The discussion begins after its story and grows from there. */
interface Placed {
  readonly comment: Comment;
  readonly story: Story;
  readonly parent: number;
  readonly depth: number;
  readonly hoursAgo: number;
}

function placed(story: Story): Placed[] {
  const total = countComments(story.comments);
  const result: Placed[] = [];
  const walk = (comments: readonly Comment[], parent: number, depth: number): void => {
    for (const comment of comments) {
      result.push({ comment, story, parent, depth, hoursAgo: story.hoursAgo * (1 - (result.length + 1) / (total + 1)) });
      walk(comment.replies ?? [], comment.id, depth + 1);
    }
  };
  walk(story.comments, story.id, 0);
  return result;
}

const allComments = (): Placed[] => STORIES.flatMap(placed);

// ---------------------------------------------------------------- the pages

/** Where the links of a page lead: file names on the bench's site, the usual paths on the real host. */
interface Links {
  readonly front: string;
  readonly newest: string;
  readonly item: string;
}
const LOCAL: Links = { front: 'index.html', newest: 'newest.html', item: 'item.html' };
const REAL: Links = { front: 'news', newest: 'newest', item: 'item' };

const STYLE = `
body { margin: 0; background: #fff; color: #222; font: 14px/1.4 Verdana, Geneva, sans-serif; }
#hnmain { width: 85%; min-width: 600px; margin: 8px auto; background: #f5f5f2; border-collapse: collapse; }
#hnmain > tbody > tr > td { padding: 6px 10px; }
.pagetop { background: #dcdcd6; }
.hnname a { font-weight: bold; }
a { color: #222; text-decoration: none; }
a:hover { text-decoration: underline; }
.rank, .subtext, .subtext a, .comhead, .comhead a { color: #777; font-size: 12px; }
.rank { min-width: 24px; text-align: right; }
.spacer { height: 8px; }
.toptext { max-width: 760px; margin: 10px 0; }
.commtext { max-width: 760px; margin: 2px 0 14px; }
.reply { font-size: 12px; }
`;

const page = (links: Links, title: string, body: string): SiteResponse =>
  html(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<table id="hnmain">
<tr><td class="pagetop"><b class="hnname"><a href="${links.front}">Hacker News</a></b> <a href="${links.newest}">new</a></td></tr>
<tr><td>
${body}
</td></tr>
</table>
</body>
</html>
`);

const subline = (links: Links, story: Story): string => {
  const count = countComments(story.comments);
  const href = `${links.item}?id=${story.id}`;
  return `<span class="subline"><span class="score" id="score_${story.id}">${plural(story.points, 'point')}</span> by <span class="hnuser">${story.by}</span> <span class="age"><a href="${href}">${age(story.hoursAgo)} ago</a></span> | <a href="${href}">${count ? plural(count, 'comment') : 'discuss'}</a></span>`;
};

const titleLine = (links: Links, story: Story): string =>
  `<span class="titleline"><a href="${links.item}?id=${story.id}">${escapeHtml(story.title)}</a></span>`;

function listPage(links: Links, title: string, stories: readonly Story[]): SiteResponse {
  const rows = stories.map(
    (
      story,
      i
    ) => `<tr class="athing submission" id="${story.id}"><td class="title"><span class="rank">${i + 1}.</span></td><td class="title">${titleLine(links, story)}</td></tr>
<tr><td></td><td class="subtext">${subline(links, story)}</td></tr>
<tr class="spacer"></tr>`
  );
  return page(links, title, `<table class="itemlist">\n${rows.join('\n')}\n</table>`);
}

const INDENT_PX = 40;

function itemPage(links: Links, id: number): SiteResponse {
  const story = storyOf(id);
  if (!story) {
    return page(links, 'Hacker News', 'No such item.');
  }
  const rows = placed(story).map(
    ({ comment, depth, hoursAgo }) =>
      `<tr class="athing comtr" id="${comment.id}"><td class="ind" indent="${depth}"><div style="width:${depth * INDENT_PX}px"></div></td><td class="default"><div class="comhead"><span class="hnuser">${comment.by}</span> <span class="age">${age(hoursAgo)} ago</span></div><div class="comment"><div class="commtext c00">${escapeHtml(comment.text)}</div></div></td></tr>`
  );
  return page(
    links,
    `${story.title} | Hacker News`,
    `<table class="fatitem">
<tr class="athing submission" id="${story.id}"><td class="title">${titleLine(links, story)}</td></tr>
<tr><td class="subtext">${subline(links, story)}</td></tr>
<tr><td><div class="toptext">${escapeHtml(story.text)}</div></td></tr>
</table>
<table class="comment-tree">
${rows.join('\n')}
</table>`
  );
}

// ---------------------------------------------------------------- the two APIs

/** The Firebase API: lists of ids, and one item at a time. */
function respondApi(path: string, seconds: (hoursAgo: number) => number): SiteResponse {
  const ids = (stories: readonly Story[]): SiteResponse => json(stories.map(story => story.id));
  switch (path) {
    case '/v0/topstories.json':
    case '/v0/beststories.json':
      return ids(FRONT_PAGE);
    case '/v0/newstories.json':
      return ids(newest());
    case '/v0/askstories.json':
      return ids(FRONT_PAGE.filter(isAsk));
    case '/v0/showstories.json':
      return ids(FRONT_PAGE.filter(isShow));
    case '/v0/jobstories.json':
      return ids([]);
  }
  const id = Number(/^\/v0\/item\/(\d+)\.json$/.exec(path)?.[1]);
  if (!id) {
    return notFound;
  }
  const story = storyOf(id);
  if (story) {
    return json({
      id,
      type: 'story',
      by: story.by,
      time: seconds(story.hoursAgo),
      title: story.title,
      text: escapeHtml(story.text),
      score: story.points,
      descendants: countComments(story.comments),
      kids: story.comments.map(comment => comment.id)
    });
  }
  const found = allComments().find(item => item.comment.id === id);
  return json(
    found
      ? {
          id,
          type: 'comment',
          by: found.comment.by,
          time: seconds(found.hoursAgo),
          text: escapeHtml(found.comment.text),
          parent: found.parent,
          kids: (found.comment.replies ?? []).map(comment => comment.id)
        }
      : null
  );
}

/** The Algolia API: a whole discussion at once, and search over stories and comments. */
function respondSearch(url: URL, seconds: (hoursAgo: number) => number): SiteResponse {
  const path = url.pathname.replace(/^\/api\/v1/, '');
  const itemId = Number(/^\/items\/(\d+)$/.exec(path)?.[1]);
  if (itemId) {
    const story = storyOf(itemId);
    if (!story) {
      return notFound;
    }
    const at = new Map(placed(story).map(item => [item.comment.id, item.hoursAgo]));
    const tree = (comments: readonly Comment[], parent: number): unknown[] =>
      comments.map(comment => ({
        id: comment.id,
        type: 'comment',
        author: comment.by,
        created_at_i: seconds(at.get(comment.id) ?? 0),
        text: escapeHtml(comment.text),
        parent_id: parent,
        story_id: story.id,
        children: tree(comment.replies ?? [], comment.id)
      }));
    return json({
      id: story.id,
      type: 'story',
      author: story.by,
      created_at_i: seconds(story.hoursAgo),
      title: story.title,
      text: escapeHtml(story.text),
      url: null,
      points: story.points,
      children: tree(story.comments, story.id)
    });
  }
  if (path !== '/search' && path !== '/search_by_date') {
    return notFound;
  }

  const tags = (url.searchParams.get('tags') ?? 'story').split(',');
  const words = (url.searchParams.get('query') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (text: string): boolean => words.every(word => text.toLowerCase().includes(word));
  const limits = [...(url.searchParams.get('numericFilters') ?? '').matchAll(/created_at_i([<>])(\d+)/g)];
  const inTime = (time: number): boolean => limits.every(([, sign, limit]) => (sign === '>' ? time > Number(limit) : time < Number(limit)));
  const inStory = Number(tags.find(tag => /^story_\d+$/.test(tag))?.slice('story_'.length));

  const stories = STORIES.filter(
    story =>
      (!tags.includes('front_page') || !FRESH.includes(story))
      && (!tags.includes('ask_hn') || isAsk(story))
      && (!tags.includes('show_hn') || isShow(story))
      && !tags.includes('job')
      && (!inStory || story.id === inStory)
      && matches(`${story.title} ${story.text}`)
  ).map(story => ({
    objectID: String(story.id),
    title: story.title,
    author: story.by,
    points: story.points,
    num_comments: countComments(story.comments),
    story_text: escapeHtml(story.text),
    created_at_i: seconds(story.hoursAgo)
  }));
  const comments = allComments()
    .filter(({ comment, story }) => (!inStory || story.id === inStory) && matches(comment.text))
    .map(({ comment, story, parent, hoursAgo }) => ({
      objectID: String(comment.id),
      author: comment.by,
      comment_text: escapeHtml(comment.text),
      story_id: story.id,
      story_title: story.title,
      parent_id: parent,
      created_at_i: seconds(hoursAgo)
    }));

  const all: { created_at_i: number }[] = (tags.includes('comment') ? comments : stories).filter(hit => inTime(hit.created_at_i));
  const hits = path === '/search_by_date' ? all.sort((a, b) => b.created_at_i - a.created_at_i) : all;
  const size = Number(url.searchParams.get('hitsPerPage')) || 20;
  const at = Number(url.searchParams.get('page')) || 0;
  return json({
    hits: hits.slice(at * size, (at + 1) * size),
    nbHits: hits.length,
    page: at,
    nbPages: Math.ceil(hits.length / size),
    hitsPerPage: size
  });
}

/** Answers the bench's own pages below /hn/ and the three hosts; everything else is somebody else's. */
export function respondHackerNews(url: URL, now: number = Date.now()): SiteResponse | undefined {
  const seconds = (hoursAgo: number): number => Math.floor((now - hoursAgo * HOUR_MS) / 1000);
  const id = Number(url.searchParams.get('id'));
  switch (url.hostname) {
    case API_HOST:
      return respondApi(url.pathname, seconds);
    case SEARCH_HOST:
      return respondSearch(url, seconds);
    case FRONT_HOST:
      switch (url.pathname) {
        case '/':
        case '/news':
        case '/front':
        case '/best':
          return listPage(REAL, 'Hacker News', FRONT_PAGE);
        case '/newest':
          return listPage(REAL, 'New Links | Hacker News', newest());
        case '/ask':
          return listPage(REAL, 'Ask | Hacker News', FRONT_PAGE.filter(isAsk));
        case '/show':
          return listPage(REAL, 'Show | Hacker News', FRONT_PAGE.filter(isShow));
        case '/item':
          return itemPage(REAL, id);
        default:
          return notFound;
      }
  }
  switch (url.pathname) {
    case '/hn/':
    case '/hn/index.html':
      return listPage(LOCAL, 'Hacker News', FRONT_PAGE);
    case '/hn/newest.html':
      return listPage(LOCAL, 'New Links | Hacker News', newest());
    case '/hn/item.html':
      return itemPage(LOCAL, id);
    default:
      return undefined;
  }
}

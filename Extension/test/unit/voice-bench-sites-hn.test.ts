// The bench's own Hacker News, read by the product's real reader and as pages. No network: every request ends here.
import { describe, expect, it } from 'vitest';
import { ForumRequestGovernor } from '../../src/services/sites/governor';
import { createHackerNewsAdapter } from '../../src/services/sites/hackernews-api';
import { recognizeHackerNews } from '../../src/shared/sites/hackernews';
import type { RecognizedSite } from '../../src/shared/types/sites';
import { createNodePage } from '../bench/voice/adapters/node/page';
import { countComments, FRESH, FRONT_PAGE, STORIES } from '../bench/voice/sites/hn/data';
import { respondHackerNews } from '../bench/voice/sites/hn/handler';
import { respond } from '../bench/voice/sites/site';

const NOW = Date.parse('2026-01-15T12:00:00Z');
const get = (url: string) => respondHackerNews(new URL(url), NOW);
const getJson = (url: string) => JSON.parse(get(url)?.body ?? 'null');

const fetchImpl: typeof fetch = async input => {
  const answer = get(String(input));
  return new Response(answer?.body, { status: answer?.status ?? 404, headers: { 'content-type': answer?.type ?? 'text/plain' } });
};
const reader = createHackerNewsAdapter({ governor: new ForumRequestGovernor({ minIntervalMs: 0, fetchImpl }) });
const siteAt = (url: string): RecognizedSite => {
  const site = recognizeHackerNews(new URL(url), {} as never);
  if (!site) {
    throw new Error(`not recognised: ${url}`);
  }
  return site;
};
const FRONT = siteAt('https://news.ycombinator.com/');
const KEYBOARD = FRONT_PAGE[1];

describe('voice bench: our Hacker News', () => {
  it('gives every story and comment its own number', () => {
    const commentIds = (story: number): number[] =>
      [...(get(`http://x/hn/item.html?id=${story}`)?.body.matchAll(/comtr" id="(\d+)"/g) ?? [])].map(([, id]) => Number(id));
    const ids = STORIES.flatMap(story => [story.id, ...commentIds(story.id)]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(STORIES.reduce((sum, story) => sum + 1 + countComments(story.comments), 0));
  });

  it('is read by the product as a discussion, comments and replies included', async () => {
    const topic = await reader.readTopic(siteAt('https://news.ycombinator.com/item?id=7102'), {});
    expect(topic).toMatchObject({ id: '7102', title: KEYBOARD?.title, totalPosts: 9, hasMore: false });
    expect(topic.posts[2]).toMatchObject({ author: 'sawdustkeys', replyTo: 2, depth: 1 });
    expect(topic.posts.map(post => post.body).join(' ')).toMatch(/beeswax.*Pear wood.*38 decibels.*two million/s);
    await expect(reader.readTopic(FRONT, { topicId: '9999' })).rejects.toThrow();
  });

  it('lists the newest first when asked by date, and those are not the hot ones', async () => {
    const latest = await reader.listLatest(FRONT);
    expect(latest.items.slice(0, FRESH.length).map(item => item.id)).toEqual(FRESH.map(story => String(story.id)));
    expect(getJson('https://hn.algolia.com/api/v1/search?tags=front_page').hits.map((hit: { objectID: string }) => hit.objectID)).toEqual(
      FRONT_PAGE.map(story => String(story.id))
    );
    expect(getJson('https://hacker-news.firebaseio.com/v0/topstories.json')).toEqual(FRONT_PAGE.map(story => story.id));
  });

  it('finds stories and comments by their words', async () => {
    const stories = await reader.searchForum(FRONT, { query: 'keyboard' });
    expect(stories.items.map(item => item.id)).toEqual(['7102']);
    const comments = await reader.searchComments?.(FRONT, { query: 'beeswax' });
    expect(comments?.items).toMatchObject([{ id: '7102', hits: [{ author: 'sawdustkeys' }] }]);
    expect((await reader.searchForum(FRONT, { query: 'keyboard', before: '2026-01-10' })).items).toEqual([]);
  });

  it('answers single items like the first API', () => {
    expect(getJson('https://hacker-news.firebaseio.com/v0/item/7102.json')).toMatchObject({ type: 'story', descendants: 8, score: 487 });
    expect(getJson('https://hacker-news.firebaseio.com/v0/item/71022.json')).toMatchObject({ type: 'comment', parent: 71021 });
    expect(getJson('https://hacker-news.firebaseio.com/v0/item/1.json')).toBeNull();
  });

  it('serves the same pages here and under the real address, with links that stay where they are', async () => {
    expect(get('https://news.ycombinator.com/')?.body).toContain('href="item?id=7103"');
    expect(get('https://news.ycombinator.com/item?id=7103')?.body).toContain('bird feeder');
    const page = createNodePage();
    await page.open('http://bench.test/hn/index.html');
    expect(page.state(`({ rows: document.querySelectorAll('tr.athing.submission').length })`)).toEqual({ rows: 10 });
    await page.run(`document.querySelectorAll('.titleline a')[2].click()`);
    expect(page.url).toBe('http://bench.test/hn/item.html?id=7103');
    await page.close();
  });

  it('leaves everything else to others', () => {
    expect(get('https://news.ycombinator.com/login')?.status).toBe(404);
    expect(get('http://bench.test/docs/index.html')).toBeUndefined();
    expect(respond(new URL('http://bench.test/docs/index.html')).status).toBe(200);
  });
});

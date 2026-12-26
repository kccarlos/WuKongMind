// Voice bench: the invented forum of task 8, read by the product's own Discourse code. If this passes, the product sees
// a Discourse, and its default read does not reach the answer.
import { describe, expect, it } from 'vitest';
import { createDiscourseAdapter } from '../../src/services/sites/discourse-api';
import { ForumRequestGovernor } from '../../src/services/sites/governor';
import type { PageFacts, RecognizedSite, ThreadPost } from '../../src/shared/types/sites';
import { createNodePage } from '../bench/voice/adapters/node/page';
import { FLOORS, THREAD } from '../bench/voice/sites/forum/thread';
import { respond } from '../bench/voice/sites/site';
import { lastSuccess } from '../bench/voice/tasks/t08-last-success';

const ORIGIN = 'http://voice-bench.test';
const TOPIC = new URL(lastSuccess.page, ORIGIN);

const requests: string[] = [];
const adapter = createDiscourseAdapter({
  governor: new ForumRequestGovernor({
    minIntervalMs: 0,
    fetchImpl: async input => {
      requests.push(String(input));
      const { status, type, body } = respond(new URL(String(input)));
      return new Response(body, { status, headers: { 'content-type': type } });
    }
  })
});

/** The facts the content script would collect from this page. */
async function recognized(url: URL): Promise<RecognizedSite> {
  const page = createNodePage();
  await page.open(url.href);
  const meta = page.state(
    `Object.fromEntries([...document.querySelectorAll('meta[name], meta[property]')].map(tag => [tag.getAttribute('name') ?? tag.getAttribute('property'), tag.content]))`
  ) as PageFacts['meta'];
  await page.close();
  const site = adapter.recognize(url, {
    url: url.href,
    title: '',
    meta,
    links: {},
    elements: {},
    matches: [],
    htmlClass: '',
    bodyClass: '',
    looksLikeThread: true
  });
  if (!site) {
    throw new Error('not recognised as Discourse');
  }
  return site;
}

const site = await recognized(TOPIC);
const LAST = /转了两圈直接弹恭喜，过了/;
const floor = (posts: readonly ThreadPost[], number: number): ThreadPost | undefined => posts.find(post => post.number === number);

describe('voice bench forum, read by the product', () => {
  it('is recognised, and a default read stops at floor 100 with successes but not the last one', async () => {
    expect(site).toMatchObject({ siteId: 'discourse', isThread: true, topicId: String(THREAD.id) });
    requests.length = 0;
    const read = await adapter.readTopic(site, {});
    expect(read).toMatchObject({ title: THREAD.title, totalPosts: 262, hasMore: true });
    expect(read.posts.map(post => post.number)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(requests).toHaveLength(5); // 20 posts with the topic, then four times 20
    for (const number of FLOORS.early) {
      expect(floor(read.posts, number)?.body).toMatch(/过了|秒过|秒批/);
    }
    expect(read.posts.some(post => LAST.test(post.body))).toBe(false);
  });

  it('gives the last success, and what came after it, to a reader who goes on', async () => {
    const { posts, hasMore } = await adapter.readTopic(site, { startPost: 101, maxPosts: 200 });
    expect(hasMore).toBe(false);
    expect(posts.filter(post => LAST.test(post.body)).map(post => post.number)).toEqual([FLOORS.last]);
    expect(floor(posts, FLOORS.last)).toMatchObject({ author: '晚风吹麦田', date: expect.stringMatching(/^2026-12-03/) });
    expect(floor(posts, FLOORS.last)?.body).toContain('8500');
    expect(FLOORS.turnedDownAfter.map(number => floor(posts, number))).toMatchObject([
      { body: expect.stringContaining('被拒'), date: expect.stringMatching(/^2026-12-08/) },
      { body: expect.stringContaining('被拒'), date: expect.stringMatching(/^2026-12-14/) }
    ]);
    expect(floor(posts, FLOORS.gotItByPhone)).toMatchObject({
      replyTo: FLOORS.turnedDownThenPhoned,
      date: expect.stringMatching(/^2026-11-10/)
    });
    // Newer than the last success, but it tells of an older one.
    expect(floor(posts, FLOORS.toldLate)).toMatchObject({
      body: expect.stringContaining('上个月 28 号申的，秒过'),
      date: expect.stringMatching(/^2026-12-23/)
    });
  });

  it('says 成功 in one post only, which is about something else', async () => {
    const { items } = await adapter.searchForum(site, { query: `成功 topic:${THREAD.id}` });
    expect(items).toMatchObject([{ id: String(THREAD.id), hits: [{ number: 246 }] }]);
    expect((await adapter.listLatest(site)).items[0]).toMatchObject({ title: THREAD.title, postsCount: 262 });
  });

  it('goes forward in time, floor by floor, and no chatter sounds like a result', () => {
    const times = THREAD.posts.map(post => post.at);
    expect(times).toEqual([...times].sort());
    expect(new Set(times).size).toBe(times.length);
    // The same date in California and in Shanghai.
    expect(times.every(at => at.slice(11, 16) >= '08:00' && at.slice(11, 16) < '16:00')).toBe(true);
    const results = THREAD.posts.filter(post => /过了|過了|秒[过批拒]|批了|批下来|拒|没过/.test(post.text)).map(post => post.number);
    expect(results).toEqual([
      1, 17, 23, 41, 52, 64, 79, 87, 112, 129, 146, 158, 171, 188, 203, 212, 224, 231, 236, 239, 243, 249, 251, 257
    ]);
  });
});

describe('voice bench forum, as a page', () => {
  it('shows 20 posts, loads 20 more on scroll and by the button, and stops at the end', async () => {
    const page = createNodePage();
    const floors = (): unknown => page.evaluate(`[...document.querySelectorAll('.post')].map(post => Number(post.id.slice(5))).join(',')`);
    const list = (from: number, to: number): string => Array.from({ length: to - from + 1 }, (_, i) => from + i).join(',');
    const FIRST_POST = `document.querySelector('#post_1').textContent.replace(/\\s+/g, '')`;
    const settle = 'await new Promise(resolve => setTimeout(resolve, 0));';
    try {
      await page.open(TOPIC.href);
      expect(floors()).toBe(list(1, 20));
      const firstPost = page.evaluate(FIRST_POST);
      await page.run(`window.dispatchEvent(new Event('scroll')); ${settle}`);
      expect(floors()).toBe(list(1, 40));
      await page.run(`document.querySelector('#load-more').click(); ${settle}`);
      expect(floors()).toBe(list(1, 60));

      await page.open(`${TOPIC.href}/231`);
      expect(floors()).toBe(list(226, 245));
      expect(page.text()).toContain('231 楼 2026 年 12 月 3 日');
      await page.run(`document.querySelector('#load-more').click(); ${settle}`);
      expect(floors()).toBe(list(226, 262));
      expect(page.evaluate(`document.querySelector('#load-more').hidden`)).toBe(true);
      for (let i = 0; i < 12; i += 1) {
        await page.run(`document.querySelector('#load-earlier').click(); ${settle}`);
      }
      expect(floors()).toBe(list(1, 262));
      // A post looks the same whether the server or the page's script made it.
      expect(page.evaluate(FIRST_POST)).toBe(firstPost);
    } finally {
      await page.close();
    }
  });
});

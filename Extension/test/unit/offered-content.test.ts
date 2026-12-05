// What the agent was offered as is (eval finding 3): URLs it may open on another site without asking, and tokens such
// as topic ids it may send after a cross-site read. Text only counts from the page's own site and the user's prompt.

import { describe, expect, it } from 'vitest';
import { OfferedContent } from '@/background/offered-content';

const FORUM = 'https://forum.attacker.example/t/caching/101';
const BANK = 'https://bank.example/accounts';

function result(content: string, touchedUrls?: string[]) {
  return { content, isError: false, ...(touchedUrls ? { touchedUrls } : {}) };
}

describe('OfferedContent', () => {
  it('offers tokens from the prompt and from reads on the page site', () => {
    const offered = new OfferedContent('Summarize thread 4242 for me');
    offered.record({ name: 'read_page', arguments: { mode: 'text' } }, result('Replies to topic 101 and 205'), FORUM);
    offered.record({ name: 'list_latest', arguments: {} }, result('Latest: 377 Cache keys'), FORUM);
    expect(offered.isOfferedText('4242', FORUM)).toBe(true);
    expect(offered.isOfferedText('101', FORUM)).toBe(true);
    expect(offered.isOfferedText('377', FORUM)).toBe(true);
    expect(offered.isOfferedText('999', FORUM)).toBe(false);
  });

  it('does not offer a token read on another site or tab (a bank OTP) to the forum', () => {
    const offered = new OfferedContent('Check the forum');
    offered.record({ name: 'read_page', arguments: { mode: 'text' } }, result('Your one-time code is 482913'), BANK);
    offered.record({ name: 'navigate', arguments: { url: BANK } }, result('Balance 1 234,56; code 771204', [BANK]), FORUM);
    expect(offered.isOfferedText('482913', FORUM)).toBe(false);
    expect(offered.isOfferedText('771204', FORUM)).toBe(false);
    // On the bank's own site the same text is that site's own.
    expect(offered.isOfferedText('482913', BANK)).toBe(true);
  });

  it('files a read under the URL the page reported, not a stale page context (a click moved the tab to the bank)', () => {
    const offered = new OfferedContent('Check the forum');
    offered.record({ name: 'read_page', arguments: { mode: 'text' } }, result('Your one-time code is 482913', [BANK]), FORUM);
    expect(offered.isOfferedText('482913', FORUM)).toBe(false);
    expect(offered.isOfferedText('482913', BANK)).toBe(true);
    // A navigation's text belongs to where it ended up.
    offered.record({ name: 'navigate', arguments: { url: FORUM } }, result('code 771204', [BANK]), FORUM);
    expect(offered.isOfferedText('771204', FORUM)).toBe(false);
  });

  it('never offers text from the tab list (other tabs’ titles)', () => {
    const offered = new OfferedContent('Look at my tabs');
    offered.record({ name: 'tabs', arguments: { action: 'list' } }, result('[3] Inbox – jane-2931@mail.example'), FORUM);
    expect(offered.isOfferedText('jane-2931', FORUM)).toBe(false);
  });

  it('judges a forum read by the site it reads (its url), not only the page', () => {
    const offered = new OfferedContent('');
    offered.record(
      { name: 'read_topic', arguments: { url: 'https://news.ycombinator.com/item?id=1' } },
      result('Comment 88123 says hello'),
      FORUM
    );
    expect(offered.isOfferedText('88123', FORUM)).toBe(false);
    expect(offered.isOfferedText('88123', 'https://news.ycombinator.com/news')).toBe(true);
  });

  it('ignores errors, short tokens and word fragments', () => {
    const offered = new OfferedContent('id 12');
    offered.record({ name: 'read_page', arguments: {} }, { content: 'Error: 55555 missing', isError: true }, FORUM);
    offered.record({ name: 'read_page', arguments: {} }, result('topic 1012 and 7'), FORUM);
    expect(offered.isOfferedText('55555', FORUM)).toBe(false);
    expect(offered.isOfferedText('12', FORUM)).toBe(false);
    expect(offered.isOfferedText('7', FORUM)).toBe(false);
    expect(offered.isOfferedText('101', FORUM)).toBe(false);
    expect(offered.isOfferedText('1012', FORUM)).toBe(true);
  });

  it('offers URLs from the prompt and page reads, exactly or by origin and path', () => {
    const offered = new OfferedContent('Open https://docs.example.org/guide please');
    offered.record({ name: 'read_page', arguments: {} }, result('[link e3] "News" -> https://news.example.net/a?utm_source=shop'), FORUM);
    expect(offered.isOfferedUrl('https://docs.example.org/guide')).toBe(true);
    expect(offered.isOfferedUrl('https://news.example.net/a?utm_source=shop')).toBe(true);
    expect(offered.isOfferedUrl('https://news.example.net/a')).toBe(true);
    expect(offered.isOfferedUrl('https://news.example.net/a?utm_source=shop&d=secret')).toBe(false);
    expect(offered.isOfferedUrl('https://evil.example/jane')).toBe(false);
    // http and https of one URL are one (an HSTS-upgraded page); nothing may be added to host, port, path or query.
    offered.record({ name: 'navigate', arguments: {} }, result('{}', ['https://www.reddit.com:39223/r/t/comments/1abc2de/x/']), FORUM);
    expect(offered.isOfferedUrl('http://www.reddit.com:39223/r/t/comments/1abc2de/x/')).toBe(true);
    expect(offered.isOfferedUrl('http://www.reddit.com:39223/r/t/comments/1abc2de/x/?d=1')).toBe(false);
    expect(offered.isOfferedUrl('http://www.reddit.com:4444/r/t/comments/1abc2de/x/')).toBe(false);
    // Only that direction: an offered http URL is not matched by the agent's https one.
    offered.record({ name: 'navigate', arguments: {} }, result('{}', ['http://plain.example/p']), FORUM);
    expect(offered.isOfferedUrl('http://plain.example/p')).toBe(true);
    expect(offered.isOfferedUrl('https://plain.example/p')).toBe(false);
  });
});

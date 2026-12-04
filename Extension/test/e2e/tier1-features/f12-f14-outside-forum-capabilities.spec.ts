import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  approveConfirmationCard,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  getToolMessagesFromRequest,
  putIdbRecord,
  readIdbStore,
  routeExternalForumHostToMock,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import { goldRingLocator, sidepanelLocators } from '../helpers/selectors';

let suite: MockSuite;

test.beforeAll(async () => {
  suite = await startMockSuite();
});

test.beforeEach(() => {
  suite.resetAll();
});

test.afterAll(async () => {
  await suite.stop();
});

test.describe('F12 — Outside-Page & Workspace Tools (navigate, reload_page, tabs, http_request, cookies_get, file_*)', () => {
  test('T1-F12-01: navigate (wait: load) and reload_page dropping unsaved DOM mutations', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-nav', name: 'navigate', arguments: { url: suite.web.url('/spa'), wait: 'load' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Navigated to /spa.'] });
      await askAndWaitForDone(sp, 'Go to /spa');

      expect(tab.page.url()).toBe(suite.web.url('/spa'));
      await expect(tab.page.locator('#spa-route')).toHaveText('home');

      await tab.page.evaluate(() => {
        const content = document.getElementById('spa-content');
        if (content) {
          content.textContent = 'TEMP_UNSAVED_EDIT';
        }
      });
      await expect(tab.page.locator('#spa-content')).toHaveText('TEMP_UNSAVED_EDIT');

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-reload', name: 'reload_page', arguments: {} }] });
      suite.ai.enqueueTurn({ textChunks: ['Reloaded /spa cleanly.'] });
      await askAndWaitForDone(sp, 'Reload this page');

      await expect(tab.page.locator('#spa-content')).toHaveText('Rendered SPA content for route: home');
      expect(suite.ai.requests[3]?.body).toContain('reload');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F12-02: tabs lifecycle: open (background), list, read, switch, and close', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tabA = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const tabB = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tabA.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-t-open',
            name: 'tabs',
            arguments: { action: 'open', url: suite.web.url('/strict-csp'), background: true, wait: 'load' }
          },
          { id: 'tc-t-list', name: 'tabs', arguments: { action: 'list' } },
          { id: 'tc-t-read', name: 'tabs', arguments: { action: 'read', tab_id: tabB.tabId, mode: 'text' } },
          { id: 'tc-t-switch-b', name: 'tabs', arguments: { action: 'switch', tab_id: tabB.tabId } },
          { id: 'tc-t-switch-a', name: 'tabs', arguments: { action: 'switch', tab_id: tabA.tabId } },
          { id: 'tc-t-close', name: 'tabs', arguments: { action: 'close', tab_id: tabB.tabId } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Completed tabs open, list, read, switch, and close lifecycle.'] });

      // Ask mode: closing a tab is a write, so it asks first.
      await askInSidePanel(sp, 'Manage open tabs');
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).toContain('/article');
      expect(req2).toContain('/spa');
      expect(req2).toContain('/strict-csp');
      expect(req2).toContain('Rendered SPA content for route: home');

      const sw = await harness.getServiceWorker();
      const liveUrls = await sw.evaluate(async () => (await chrome.tabs.query({})).map(t => t.url ?? ''));
      expect(liveUrls.some(u => u.includes('/strict-csp'))).toBe(true);
      expect(tabB.page.isClosed() || !liveUrls.some(u => u.endsWith('/spa'))).toBe(true);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F12-03: http_request cross-origin via Service Worker with confirmation approval and AuditLog recording', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'ask' } });
      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const targetUrl = suite.web.url('/api/spa-data?source=agent');

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-http1',
            name: 'http_request',
            arguments: {
              url: targetUrl,
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: '{"probe":1}',
              send_cookies: false
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Cross-origin HTTP POST succeeded with items alpha and beta.'] });

      await askInSidePanel(sp, 'Post probe to the web API');
      await expect(sidepanelLocators(sp).confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(sidepanelLocators(sp).confirmationCard).toContainText('/api/spa-data');
      expect(suite.web.requests.filter(r => r.pathname === '/api/spa-data')).toHaveLength(0);

      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });

      const recorded = suite.web.requests.find(r => r.pathname === '/api/spa-data' && r.method === 'POST');
      expect(recorded).toBeDefined();
      expect(recorded?.body).toBe('{"probe":1}');

      const req2Tools = getToolMessagesFromRequest(suite.ai.requests[1]?.json).join('\n');
      expect(req2Tools).toContain('<untrusted_web_content tool="http_request">');
      expect(req2Tools).toContain('alpha');
      expect(req2Tools).toContain('beta');

      const auditRows = await readIdbStore<{ kind?: string; url?: string }>(sp, 'auditLog');
      expect(auditRows.some(e => e.kind === 'fetch' && String(e.url ?? '').includes('/api/spa-data'))).toBe(true);
      expect(auditRows.some(e => e.kind === 'confirm')).toBe(true);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F12-04: cookies_get confirmation gate and safe value redaction when agentShareCookieValues is OFF', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      extraHostPermissions: ['http://127.0.0.1/*'],
      extraPermissions: ['cookies']
    });
    try {
      await seedConfiguredAgent(harness, suite, {
        safety: { agentMode: 'auto', agentShareCookieValues: false }
      });

      const tab = await harness.openTargetTab(suite.web.url('/cookies/set'), { waitUntil: 'load' });
      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-ck1', name: 'cookies_get', arguments: { domain: '127.0.0.1' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Checked cookies for 127.0.0.1 with values protected.'] });

      await askInSidePanel(sp, 'Inspect cookies on 127.0.0.1');
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });

      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).not.toContain('mock_secret_session_987654321');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Checked cookies for 127.0.0.1 with values protected.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F12-05: Workspace tools file_write (overwrite/append), file_read (ranged offset/length), and file_list (recursive)', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-fw1', name: 'file_write', arguments: { path: 'notes/summary.md', content: 'Line 1: Alpha\n', mode: 'overwrite' } },
          { id: 'tc-fw2', name: 'file_write', arguments: { path: 'notes/summary.md', content: 'Line 2: Beta\n', mode: 'append' } },
          { id: 'tc-fw3', name: 'file_write', arguments: { path: 'notes/sub/extra.txt', content: 'Nested file', mode: 'overwrite' } },
          { id: 'tc-fr1', name: 'file_read', arguments: { path: 'notes/summary.md', offset: 8, length: 12 } },
          { id: 'tc-fl1', name: 'file_list', arguments: { path: 'notes', recursive: true } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Workspace files written, read by range, and listed recursively.'] });

      await askAndWaitForDone(sp, 'Create, append, slice-read, and list workspace notes');

      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).toContain('Alpha\\nLine 2');
      expect(req2).toContain('notes/summary.md');
      expect(req2).toContain('notes/sub/extra.txt');

      const files = await readIdbStore<{ path?: string; content?: string }>(sp, 'workspaceFiles');
      expect(files.some(f => f.path === 'notes/summary.md' && f.content === 'Line 1: Alpha\nLine 2: Beta\n')).toBe(true);
      expect(files.some(f => f.path === 'notes/sub/extra.txt' && f.content === 'Nested file')).toBe(true);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F12-06: Over-limit tool output auto-save to results/<task-id>/<step>-<tool>.txt and explicit save_to', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { browserAgentTruncationLimit: 600 } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-spill', name: 'read_page', arguments: { mode: 'text' } },
          { id: 'tc-saveto', name: 'read_page', arguments: { mode: 'text', save_to: 'captures/article.txt' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved oversized output to results/ and explicit capture to captures/article.txt.'] });

      await askAndWaitForDone(sp, 'Read full article text and also save a copy to captures/article.txt');

      const files = await readIdbStore<{ path?: string; content?: string }>(sp, 'workspaceFiles');
      const autoSaved = files.find(f => /^results\/[^/]+\/\d+-read_page\.txt$/.test(f.path ?? ''));
      expect(autoSaved).toBeDefined();
      expect(autoSaved?.content).toContain('multi-screen traversal deterministically');

      const explicit = files.find(f => f.path === 'captures/article.txt');
      expect(explicit).toBeDefined();
      expect(explicit?.content).toContain('Designing Reliable Local-First Browser Extensions');

      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).toContain('Tool note (from WukongMind, trusted):');
      expect(req2).toContain('results/');
      expect(req2).toContain('captures/article.txt');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F13 — Forum Tool Wrappers (search_forum, search_comments, list_latest, read_topic)', () => {
  test('T1-F13-01: Forum tool wrappers on Discourse (search_forum, list_latest, read_topic)', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f-d1', name: 'search_forum', arguments: { query: 'caching' } },
          { id: 'tc-f-d2', name: 'list_latest', arguments: {} },
          { id: 'tc-f-d3', name: 'read_topic', arguments: { topic_id: 101 } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Discourse forum tools returned topic 101 and latest threads.'] });

      await askAndWaitForDone(sp, 'Search caching, list latest, and read topic 101');

      expect(suite.forum.requests.some(r => r.pathname === '/search.json')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/latest.json')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/t/101.json')).toBe(true);

      const req2Tools = getToolMessagesFromRequest(suite.ai.requests[1]?.json).join('\n');
      expect(req2Tools).toContain('<untrusted_web_content tool="search_forum">');
      expect(req2Tools).toContain('<untrusted_web_content tool="list_latest">');
      expect(req2Tools).toContain('<untrusted_web_content tool="read_topic">');
      expect(req2Tools).toContain('Mock Discourse Discussion on Caching');
      expect(req2Tools).toContain('MV3 User Scripts Isolation Tips');
      expect(req2Tools).toContain('Tool note (from WukongMind, trusted):');
      expect(await sidepanelLocators(sp).toolRows.count()).toBeGreaterThanOrEqual(3);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F13-02: Forum tool wrappers on WordPress (search_forum w/ category, search_comments, list_latest, read_topic)', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.forum.url('/wp/2026/05/mock-wp-post/'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f-w1', name: 'search_forum', arguments: { query: 'WordPress', category: 'engineering' } },
          { id: 'tc-f-w2', name: 'search_comments', arguments: { query: 'Nested' } },
          { id: 'tc-f-w3', name: 'list_latest', arguments: {} },
          { id: 'tc-f-w4', name: 'read_topic', arguments: { topic_id: 42 } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['WordPress forum tools searched posts, comments, latest, and read post 42.'] });

      await askAndWaitForDone(sp, 'Run all WordPress forum tools');

      expect(suite.forum.requests.some(r => r.pathname === '/wp/wp-json/wp/v2/categories')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/wp/wp-json/wp/v2/posts')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/wp/wp-json/wp/v2/comments' && (r.query.search ?? []).includes('Nested'))).toBe(
        true
      );
      expect(suite.forum.requests.some(r => r.pathname === '/wp/wp-json/wp/v2/posts/42')).toBe(true);

      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).toContain('Reader Two');
      expect(req2).toContain('Nested reply to Reader One.');
      expect(req2).toContain('Second WordPress Engineering Post');
      expect(await sidepanelLocators(sp).toolRows.count()).toBeGreaterThanOrEqual(4);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F13-03: Forum tool wrappers on Hacker News (search_forum, search_comments, list_latest, read_topic)', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP news.ycombinator.com 127.0.0.1', 'MAP hn.algolia.com 127.0.0.1'],
      extraHostPermissions: [
        'http://news.ycombinator.com/*',
        'https://news.ycombinator.com/*',
        'http://hn.algolia.com/*',
        'https://hn.algolia.com/*'
      ]
    });
    try {
      await routeExternalForumHostToMock(harness.context, 'https://hn.algolia.com/**', suite.forum);
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(`http://news.ycombinator.com:${suite.forum.port}/item?id=42001`, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f-h1', name: 'search_forum', arguments: { query: 'Extension' } },
          { id: 'tc-f-h2', name: 'search_comments', arguments: { query: 'MV3' } },
          { id: 'tc-f-h3', name: 'list_latest', arguments: {} },
          { id: 'tc-f-h4', name: 'read_topic', arguments: { topic_id: 42001 } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Hacker News tools searched stories, comments, latest, and read item 42001.'] });

      await askAndWaitForDone(sp, 'Run all Hacker News tools');

      expect(suite.forum.requests.some(r => r.pathname === '/api/v1/search')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/api/v1/search_by_date')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/api/v1/items/42001')).toBe(true);

      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).toContain('Show HN: Mock Local Extension Architecture');
      expect(req2).toContain('Top-level HN comment discussing MV3 isolation.');
      expect(req2).toContain('commenter2');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F13-04: Forum tool wrappers on Reddit (search_forum, search_comments, list_latest, read_topic)', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP www.reddit.com 127.0.0.1'],
      extraHostPermissions: ['http://www.reddit.com/*', 'https://www.reddit.com/*']
    });
    try {
      await routeExternalForumHostToMock(harness.context, 'https://www.reddit.com/**', suite.forum);
      await seedConfiguredAgent(harness, suite);
      const redditUrl = `http://www.reddit.com:${suite.forum.port}/r/testing/comments/1abc2de/mock_reddit_post/`;
      const tab = await harness.openTargetTab(redditUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f-r1', name: 'search_forum', arguments: { query: 'mock', category: 'testing', sort: 'relevance' } },
          { id: 'tc-f-r2', name: 'search_comments', arguments: { query: 'Top level' } },
          { id: 'tc-f-r3', name: 'list_latest', arguments: {} },
          { id: 'tc-f-r4', name: 'read_topic', arguments: { url: redditUrl } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Reddit tools searched posts/comments, listed latest, and read thread 1abc2de.'] });

      await askAndWaitForDone(sp, 'Run all Reddit forum tools');

      expect(suite.forum.requests.some(r => r.pathname.startsWith('/svc/shreddit/') && (r.query.type ?? []).includes('posts'))).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname.startsWith('/svc/shreddit/') && (r.query.type ?? []).includes('comments'))).toBe(
        true
      );
      expect(suite.forum.requests.some(r => r.pathname.endsWith('/new.json'))).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/comments/1abc2de.json')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/api/morechildren.json')).toBe(true);

      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).toContain('Mock Reddit Post Title');
      expect(req2).toContain('Top level Reddit comment.');
      expect(req2).toContain('Expanded via morechildren #1.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F13-05: agentMaxTopicReads budget caps per-run read_topic calls cleanly', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMaxTopicReads: 2 } });
      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-b1', name: 'read_topic', arguments: { topic_id: 101 } },
          { id: 'tc-b2', name: 'read_topic', arguments: { topic_id: 102 } },
          { id: 'tc-b3', name: 'read_topic', arguments: { topic_id: 103 } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Read 2 topics and respected the agentMaxTopicReads limit of 2 on the third.'] });

      await askAndWaitForDone(sp, 'Read topics 101, 102, and 103');

      expect(suite.forum.requests.some(r => r.pathname === '/t/101.json')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/t/102.json')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/t/103.json')).toBe(false);
      expect(suite.ai.requests[1]?.body).toMatch(/limit|budget|max/i);
      await expect(sidepanelLocators(sp).conversationList).toContainText('respected the agentMaxTopicReads limit');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F14 — Capability Tools (summarize_topic, read_aloud, watch_topic, notify)', () => {
  test('T1-F14-01: summarize_topic fresh summary using Summaries model role + expandable SummaryCard + summaryCache', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeAnthropic: true,
        consentedProviders: ['openai', 'anthropic'],
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-sum1', name: 'summarize_topic', arguments: { topic_id: 101 } }] });
      suite.ai.enqueueTurn({
        textChunks: [
          '### Key Takeaways\n- Keep system prompt and tool schemas byte-identical [#2].\n- Opening question covers extension caching [#1].'
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Here is the summary of topic 101 with citations [#1] and [#2].'] });

      await askAndWaitForDone(sp, 'Summarize this thread');

      expect(suite.ai.requests.some(r => r.providerHint === 'openai' && r.pathname === '/v1/chat/completions')).toBe(true);
      expect(suite.ai.requests.some(r => r.providerHint === 'anthropic' && r.pathname === '/v1/messages')).toBe(true);
      await expect(sidepanelLocators(sp).conversationList).toContainText('Key Takeaways');
      await expect(sidepanelLocators(sp).conversationList).toContainText('#1');
      await expect(sidepanelLocators(sp).conversationList).toContainText('#2');

      const cacheRows = await readIdbStore(sp, 'summaryCache');
      expect(cacheRows.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(cacheRows)).toContain('101');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F14-02: summarize_topic cache hit (zero extra LLM call) & incremental new-reply update', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeAnthropic: true,
        consentedProviders: ['openai', 'anthropic'],
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Run 1: populate summaryCache
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-sc1', name: 'summarize_topic', arguments: { topic_id: 101 } }] });
      suite.ai.enqueueTurn({ textChunks: ['Cached summary of posts 1-3 [#1][#2].'] });
      suite.ai.enqueueTurn({ textChunks: ['Summary generated.'] });
      await askAndWaitForDone(sp, 'Summarize topic 101');
      expect(suite.ai.requests.filter(r => r.providerHint === 'anthropic')).toHaveLength(1);

      // Run 2: exact cache hit — zero Anthropic calls
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-sc2', name: 'summarize_topic', arguments: { topic_id: 101 } }] });
      suite.ai.enqueueTurn({ textChunks: ['Served cached summary instantaneously.'] });
      await askAndWaitForDone(sp, 'Summarize topic 101 again');
      expect(suite.ai.requests.filter(r => r.providerHint === 'anthropic')).toHaveLength(1);
      expect(suite.ai.requests.at(-1)?.body).toContain('Cached summary of posts 1-3');

      // Downgrade stored highestPostNumber to 1 so posts #2 and #3 look new
      const cached = await readIdbStore<Record<string, unknown>>(sp, 'summaryCache');
      const entry = cached[0];
      expect(entry).toBeDefined();
      if (!entry) {
        throw new Error('Expected summaryCache entry');
      }
      await putIdbRecord(sp, 'summaryCache', {
        ...entry,
        highestPostNumber: 1,
        lastPostNumber: 1,
        postCount: 1
      });

      // Run 3: incremental update
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-sc3', name: 'summarize_topic', arguments: { topic_id: 101 } }] });
      suite.ai.enqueueTurn({ textChunks: ['Updated summary incorporating new replies #2 and #3 [#2][#3].'] });
      suite.ai.enqueueTurn({ textChunks: ['Updated summary with the 2 new replies.'] });
      await askAndWaitForDone(sp, 'Update summary with any new replies');

      const antRequests = suite.ai.requests.filter(r => r.providerHint === 'anthropic');
      expect(antRequests).toHaveLength(2);
      const incrementalBody = antRequests[1]?.body ?? '';
      expect(incrementalBody).toContain('Cached summary of posts 1-3');
      expect(incrementalBody).toContain('bob');
      expect(incrementalBody).toContain('carol');

      const updatedCache = await readIdbStore(sp, 'summaryCache');
      expect(JSON.stringify(updatedCache)).toContain('Updated summary incorporating new replies');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F14-03: read_aloud via Gemini TTS (gemini-3.8-flash-tts), #N citation stripping, and inline ListenRow', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: true,
        consentedProviders: ['openai', 'gemini'],
        voice: { ttsEngine: 'google', ttsVoice: 'Kore' }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-tts1',
            name: 'read_aloud',
            arguments: { text: 'Prompt caching saves tokens [#1] and keeps latency low [#2].' }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Started reading aloud in the player bar below.'] });

      await askAndWaitForDone(sp, 'Read this aloud');

      const ttsReq = suite.ai.requests.find(r => r.providerHint === 'gemini-tts');
      expect(ttsReq).toBeDefined();
      expect(ttsReq?.pathname).toContain('gemini-3.8-flash-tts:generateContent');
      expect(ttsReq?.body).toContain('Prompt caching saves tokens');
      expect(ttsReq?.body).not.toContain('[#1]');
      expect(ttsReq?.body).not.toContain('[#2]');

      const listenRow = sidepanelLocators(sp).listenRow;
      await expect(listenRow).toBeVisible({ timeout: 15_000 });
      const stopBtn = listenRow.getByRole('button', { name: /stop|close/i }).first();
      await expect(stopBtn).toBeVisible();
      await stopBtn.click();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F14-04: watch_topic + This page Following toggle + chrome.alarms background refresh', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-watch1', name: 'watch_topic', arguments: { topic_id: 101 } }] });
      suite.ai.enqueueTurn({ textChunks: ['Now following Discourse topic 101 for new replies.'] });

      await askAndWaitForDone(sp, 'Follow this discussion');

      const watched = await readIdbStore(sp, 'watchedTopics');
      expect(watched.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(watched)).toContain('101');

      await sidepanelLocators(sp).thisPageBtn.click();
      const popover = sidepanelLocators(sp).thisPagePopover;
      await expect(popover).toBeVisible();
      const followingSwitch = popover
        .getByRole('switch', { name: /follow/i })
        .or(popover.getByLabel(/follow/i))
        .first();
      await expect(followingSwitch).toBeChecked();

      const sw = await harness.getServiceWorker();
      const alarms = await sw.evaluate(() => chrome.alarms.getAll());
      const watchAlarm = alarms.find(a => (a.periodInMinutes ?? 0) >= 30);
      expect(watchAlarm).toBeDefined();

      const forumBefore = suite.forum.requests.length;
      const aiBefore = suite.ai.requests.length;
      const refreshBtn = popover.getByRole('button', { name: /refresh|check now/i }).first();
      if (await refreshBtn.isVisible().catch(() => false)) {
        await refreshBtn.click();
      } else if (watchAlarm) {
        await sw.evaluate(name => chrome.alarms.create(name, { delayInMinutes: 0.01 }), watchAlarm.name);
      }

      await expect.poll(() => suite.forum.requests.length, { timeout: 10_000 }).toBeGreaterThan(forumBefore);
      expect(suite.forum.requests.slice(forumBefore).some(r => r.pathname === '/t/101.json')).toBe(true);
      expect(suite.ai.requests.length).toBe(aiBefore);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F14-05: notify tool gated by the Ask mode confirmation card & chrome.notifications', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'ask' } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-notif1', name: 'notify', arguments: { title: 'Build Finished', body: 'All 40 Tier 1 checks passed.' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Notification delivered.'] });

      await askInSidePanel(sp, 'Send me a notification that the build finished');
      await expect(sidepanelLocators(sp).confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(sidepanelLocators(sp).confirmationCard).toContainText('Build Finished');

      const sw = await harness.getServiceWorker();
      const notifsBefore = await sw.evaluate(() => chrome.notifications.getAll());
      expect(Object.keys(notifsBefore)).toHaveLength(0);

      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });

      expect(suite.ai.requests[1]?.body).toContain('Sent notification: Build Finished');
      const auditRows = await readIdbStore<{ kind?: string }>(sp, 'auditLog');
      expect(auditRows.some(e => e.kind === 'confirm')).toBe(true);
      await expect(sidepanelLocators(sp).conversationList).toContainText('Notification delivered.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

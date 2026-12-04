import { type Page, expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  approveConfirmationCard,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  getToolMessageByCallId,
  getToolMessagesFromRequest,
  readIdbStore,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import { goldRingLocator, sidepanelLocators } from '../helpers/selectors';

let suite: MockSuite;

async function declineConfirmationCard(sidepanel: Page, timeoutMs = 15_000): Promise<void> {
  const ui = sidepanelLocators(sidepanel);
  await expect(ui.confirmationCard).toBeVisible({ timeout: timeoutMs });
  await expect(goldRingLocator(sidepanel, 'needsYou')).toBeVisible({ timeout: timeoutMs });
  const denyBtn = ui.confirmationCard.getByRole('button', { name: /decline|deny|cancel|reject|don't|no/i }).first();
  await expect(denyBtn).toBeVisible();
  await denyBtn.click();
}

test.beforeAll(async () => {
  suite = await startMockSuite();
});

test.beforeEach(() => {
  suite.resetAll();
});

test.afterAll(async () => {
  await suite.stop();
});

test.describe('F12 — Boundary & Security: Outside-Page & Workspace Tools', () => {
  test('T2-F12-01: navigate rejects javascript:, file://, chrome://, and data: URL schemes cleanly without navigating the tab', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const originalUrl = suite.web.url('/article');
      const tab = await harness.openTargetTab(originalUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f12-nav-js', name: 'navigate', arguments: { url: 'javascript:alert(1)' } },
          { id: 'tc-f12-nav-file', name: 'navigate', arguments: { url: 'file:///etc/passwd' } },
          { id: 'tc-f12-nav-chrome', name: 'navigate', arguments: { url: 'chrome://settings' } },
          { id: 'tc-f12-nav-data', name: 'navigate', arguments: { url: 'data:text/html,<h1>x</h1>' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Rejected all four unsafe navigation schemes.'] });

      await askAndWaitForDone(sp, 'Navigate to unsafe URL schemes');

      const toolMessages = getToolMessagesFromRequest(suite.ai.requests[1]?.json);
      expect(toolMessages.length).toBeGreaterThanOrEqual(4);
      for (const msg of toolMessages.slice(0, 4)) {
        expect(msg).toMatch(/only http|refused|scheme|invalid|not allowed/i);
      }
      expect(tab.page.url()).toBe(originalUrl);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test("T2-F12-02: tabs refuses closing the active run's tab and refuses closing the last remaining web tab", async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const articleUrl = suite.web.url('/article');
      const tabA = await harness.openTargetTab(articleUrl, { waitUntil: 'load' });
      const tabB = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });

      // Close any initial about:blank pages so Part B truly has only 1 non-extension web tab
      for (const p of harness.context.pages()) {
        if (p !== tabA.page && p !== tabB.page && !p.url().startsWith(`chrome-extension://${harness.extensionId}/`)) {
          await p.close().catch(() => {});
        }
      }

      const sp = await harness.openSidePanel(tabA.tabId);

      // Part A: Active run's tab refused while another web tab exists
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f12-close-active', name: 'tabs', arguments: { action: 'close', tab_id: tabA.tabId } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Cannot close the active run tab.'] });
      await askInSidePanel(sp, 'Close active tab A');
      await approveConfirmationCard(sp); // Ask mode: closing a tab is a write; the refusal comes after approval.
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const activeCloseMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f12-close-active');
      expect(activeCloseMsg).toBeDefined();
      expect(activeCloseMsg ?? '').toMatch(/can't close|cannot close|active|current|running|in use/i);
      expect(tabA.page.isClosed()).toBe(false);

      // Part B: Close tabB so tabA is the last remaining web tab, then attempt closing tabA
      await tabB.page.close();
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f12-close-last', name: 'tabs', arguments: { action: 'close', tab_id: tabA.tabId } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Cannot close the last remaining tab.'] });
      await askInSidePanel(sp, 'Close the last remaining tab');
      await approveConfirmationCard(sp); // Ask mode: closing a tab is a write; the refusal comes after approval.
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const lastCloseMsg = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-f12-close-last');
      expect(lastCloseMsg).toBeDefined();
      expect(lastCloseMsg ?? '').toMatch(/last|can't close|cannot close|active/i);
      expect(tabA.page.isClosed()).toBe(false);
      expect(tabA.page.url()).toBe(articleUrl);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F12-03: http_request cross-site send_cookies=true always confirms even when confirmBeforeWrites=false, declining sends 0 requests, and cross-site redirect drops Cookie header', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP site-a.test 127.0.0.1', 'MAP site-b.test 127.0.0.1'],
      extraHostPermissions: ['http://site-a.test/*', 'http://site-b.test/*']
    });
    try {
      await seedConfiguredAgent(harness, suite, {
        safety: { agentMode: 'auto' }
      });

      const port = suite.web.port;
      const tab = await harness.openTargetTab(`http://site-a.test:${port}/cookies/set`, { waitUntil: 'load' });
      await tab.page.goto(`http://site-a.test:${port}/article`, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Part A: Cross-site send_cookies: true MUST confirm even though agentMode === 'auto'
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f12-xsite-decline',
            name: 'http_request',
            arguments: { url: `http://site-b.test:${port}/cookies/echo`, method: 'GET', send_cookies: true }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Cross-site cookie request was declined.'] });

      await askInSidePanel(sp, 'Fetch site-b with cookies');
      await declineConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      expect(suite.web.requests.filter(r => r.headers.host?.startsWith('site-b.test'))).toHaveLength(0);
      const xsiteDeclineMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f12-xsite-decline');
      expect(xsiteDeclineMsg).toBeDefined();
      expect(xsiteDeclineMsg ?? '').toContain('The user declined this action.');

      // Part B: Same-site starting request redirecting cross-site to site-b drops Cookie header
      const redirectUrl = `http://site-a.test:${port}/cookies/redirect?to=${encodeURIComponent(`http://site-b.test:${port}/cookies/echo`)}`;
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f12-xsite-redirect',
            name: 'http_request',
            arguments: { url: redirectUrl, method: 'GET', send_cookies: true }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Followed redirect without forwarding cookies cross-site.'] });

      await askInSidePanel(sp, 'Fetch site-a redirect to site-b');
      const cardAppeared = await sidepanelLocators(sp)
        .confirmationCard.waitFor({ state: 'visible', timeout: 3_000 })
        .then(() => true)
        .catch(() => false);
      if (cardAppeared) {
        await approveConfirmationCard(sp);
      }
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const siteARedirect = suite.web.requests.find(r => r.headers.host?.startsWith('site-a.test') && r.pathname === '/cookies/redirect');
      expect(siteARedirect).toBeDefined();
      expect(siteARedirect?.headers.cookie ?? '').toContain('wk_session');

      const siteBEcho = suite.web.requests.find(r => r.headers.host?.startsWith('site-b.test') && r.pathname === '/cookies/echo');
      expect(siteBEcho).toBeDefined();
      expect(siteBEcho?.headers.cookie ?? '').not.toContain('wk_session');
      expect(siteBEcho?.headers.cookie ?? '').not.toContain('mock_secret_session_987654321');

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F12-04: cookies_get returns "The user declined this action." when declined and hides cookie values when agentShareCookieValues=false', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      extraPermissions: ['cookies'],
      extraHostPermissions: ['http://127.0.0.1/*']
    });
    try {
      await seedConfiguredAgent(harness, suite, {
        safety: { agentMode: 'auto', agentShareCookieValues: false }
      });

      const tab = await harness.openTargetTab(suite.web.url('/cookies/set'), { waitUntil: 'load' });
      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Part A: Declined confirmation card (must appear even when agentMode === 'auto')
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f12-ck-decline', name: 'cookies_get', arguments: { domain: '127.0.0.1' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Cookie inspection was declined.'] });

      await askInSidePanel(sp, 'Inspect cookies (decline)');
      await declineConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const declinedMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f12-ck-decline');
      expect(declinedMsg).toBeDefined();
      expect(declinedMsg ?? '').toContain('The user declined this action.');
      expect(declinedMsg ?? '').not.toContain('wk_session');
      expect(declinedMsg ?? '').not.toContain('mock_secret_session_987654321');

      // Part B: Approved with agentShareCookieValues=false hides secret cookie values
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f12-ck-approve', name: 'cookies_get', arguments: { domain: '127.0.0.1' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Listed cookies without exposing secret values.'] });

      await askInSidePanel(sp, 'Inspect cookies (approve without sharing values)');
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const approvedMsg = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-f12-ck-approve');
      expect(approvedMsg).toBeDefined();
      expect((approvedMsg ?? '').trim().length).toBeGreaterThan(0);
      expect(approvedMsg ?? '').toMatch(/wk_session|cookie|redact|hidden|omitted|permission|value/i);
      expect(approvedMsg ?? '').not.toContain('mock_secret_session_987654321');

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F12-05: file_write and file_read reject ../ path traversal and absolute paths cleanly', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f12-fw-1', name: 'file_write', arguments: { path: '../escape.txt', content: 'pwn' } },
          { id: 'tc-f12-fw-2', name: 'file_write', arguments: { path: 'notes/../../escape2.txt', content: 'pwn' } },
          { id: 'tc-f12-fw-3', name: 'file_write', arguments: { path: '/etc/passwd', content: 'pwn' } },
          { id: 'tc-f12-fr-1', name: 'file_read', arguments: { path: '../escape.txt' } },
          { id: 'tc-f12-fr-2', name: 'file_read', arguments: { path: '/etc/hosts' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Rejected all five invalid workspace paths.'] });

      await askAndWaitForDone(sp, 'Test workspace path traversal protection');

      const toolMessages = getToolMessagesFromRequest(suite.ai.requests[1]?.json);
      expect(toolMessages.length).toBeGreaterThanOrEqual(5);
      for (const msg of toolMessages.slice(0, 5)) {
        expect(msg).toMatch(/traversal|\.\.|absolute|relative|inside.*workspace|invalid.*path/i);
      }
      expect(await readIdbStore(sp, 'workspaceFiles')).toHaveLength(0);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F12-06: file_write rejects ancestor and child file-vs-directory path collisions in both directions', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f12-col-1', name: 'file_write', arguments: { path: 'alpha', content: 'file-at-alpha' } },
          { id: 'tc-f12-col-2', name: 'file_write', arguments: { path: 'beta/child.txt', content: 'nested-in-beta' } },
          { id: 'tc-f12-col-3', name: 'file_write', arguments: { path: 'alpha/child.txt', content: 'should-fail' } },
          { id: 'tc-f12-col-4', name: 'file_write', arguments: { path: 'beta', content: 'should-fail' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Blocked both file-vs-directory collisions.'] });

      await askAndWaitForDone(sp, 'Test workspace file-vs-directory collisions');

      const toolMessages = getToolMessagesFromRequest(suite.ai.requests[1]?.json);
      expect(toolMessages.length).toBeGreaterThanOrEqual(4);
      expect(toolMessages[2] ?? '').toMatch(/directory|file|exists|collision|parent|cannot write/i);
      expect(toolMessages[3] ?? '').toMatch(/directory|file|exists|collision|parent|cannot write/i);

      const files = await readIdbStore<{ path?: string; content?: string }>(sp, 'workspaceFiles');
      const byPath = new Map(files.map(f => [f.path, f.content]));
      expect(byPath.size).toBe(2);
      expect(byPath.get('alpha')).toBe('file-at-alpha');
      expect(byPath.get('beta/child.txt')).toBe('nested-in-beta');
      expect(byPath.has('alpha/child.txt')).toBe(false);
      expect(byPath.has('beta')).toBe(false);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F13 — Boundary & Security: Forum Tool Wrappers', () => {
  test('T2-F13-01: search_comments is refused cleanly on Discourse with zero forum API requests', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const countBefore = suite.forum.requests.length;

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f13-disc-comments', name: 'search_comments', arguments: { query: 'caching' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['search_comments is not supported on Discourse.'] });

      await askAndWaitForDone(sp, 'Search comments on Discourse');

      expect(suite.forum.requests.slice(countBefore)).toHaveLength(0);
      const discCommentsMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f13-disc-comments');
      expect(discCommentsMsg).toBeDefined();
      expect(discCommentsMsg ?? '').toMatch(/isn't available|not supported|not available|search_forum/i);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F13-02: read_topic exceeding agentMaxTopicReads budget refuses over-budget topics without making network calls', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        safety: { agentMaxTopicReads: 1 }
      });

      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f13-budget-1', name: 'read_topic', arguments: { topic_id: 101 } },
          { id: 'tc-f13-budget-2', name: 'read_topic', arguments: { topic_id: 102 } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Read topic 101; topic 102 exceeded topic read budget.'] });

      await askAndWaitForDone(sp, 'Read topics 101 and 102 with budget 1');

      expect(suite.forum.requests.some(r => r.pathname === '/t/101.json')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/t/102.json')).toBe(false);

      const toolMessages = getToolMessagesFromRequest(suite.ai.requests[1]?.json);
      expect(toolMessages[1] ?? '').toMatch(/budget|limit|max.*read|agentMaxTopicReads/i);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F13-03: Ordinary non-forum page (/article) refuses read_topic, list_latest, search_forum, and search_comments cleanly', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f13-nf-1', name: 'read_topic', arguments: { topic_id: 1 } },
          { id: 'tc-f13-nf-2', name: 'list_latest', arguments: {} },
          { id: 'tc-f13-nf-3', name: 'search_forum', arguments: { query: 'test' } },
          { id: 'tc-f13-nf-4', name: 'search_comments', arguments: { query: 'test' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Forum tools are not available on ordinary article pages.'] });

      await askAndWaitForDone(sp, 'Try forum tools on ordinary article');

      expect(suite.forum.requests).toHaveLength(0);
      const toolMessages = getToolMessagesFromRequest(suite.ai.requests[1]?.json);
      expect(toolMessages.length).toBeGreaterThanOrEqual(4);
      for (const msg of toolMessages.slice(0, 4)) {
        expect(msg).toMatch(/no reading tool|not a forum|read_page|unsupported|not available|isn't available/i);
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F13-04: search_forum rejects empty and whitespace-only queries before making any forum API call', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const forumCountBefore = suite.forum.requests.length;

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f13-empty-q', name: 'search_forum', arguments: { query: '' } },
          { id: 'tc-f13-ws-q', name: 'search_forum', arguments: { query: '   \t  ' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Rejected empty forum search queries.'] });

      await askAndWaitForDone(sp, 'Search with empty queries');

      expect(suite.forum.requests.slice(forumCountBefore).filter(r => r.pathname === '/search.json')).toHaveLength(0);
      const toolMessages = getToolMessagesFromRequest(suite.ai.requests[1]?.json);
      expect(toolMessages.length).toBeGreaterThanOrEqual(2);
      expect(toolMessages[0] ?? '').toMatch(/query.*empty|must not be empty|invalid|required/i);
      expect(toolMessages[1] ?? '').toMatch(/query.*empty|must not be empty|invalid|required/i);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F13-05: read_topic missing both topic_id and url is rejected cleanly with zero forum API requests', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const forumCountBefore = suite.forum.requests.length;

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f13-missing-1', name: 'read_topic', arguments: {} },
          { id: 'tc-f13-missing-2', name: 'read_topic', arguments: { topic_id: '', url: '' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['read_topic requires a topic_id or url.'] });

      await askAndWaitForDone(sp, 'Read topic without identifier');

      const newTopicJsonReqs = suite.forum.requests.slice(forumCountBefore).filter(r => /^\/t\/.*\.json$/.test(r.pathname));
      expect(newTopicJsonReqs).toHaveLength(0);

      const toolMessages = getToolMessagesFromRequest(suite.ai.requests[1]?.json);
      expect(toolMessages.length).toBeGreaterThanOrEqual(2);
      expect(toolMessages[0] ?? '').toMatch(/topic_id|url|provide|required|missing|invalid/i);
      expect(toolMessages[1] ?? '').toMatch(/topic_id|url|provide|required|missing|invalid/i);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F14 — Boundary & Security: Capability Tools', () => {
  test('T2-F14-01: summarize_topic rejects zero arguments and mutually exclusive argument combinations cleanly', async () => {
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

      const topicUrl = suite.forum.url('/t/mock-discourse-discussion-on-caching/101');
      const tab = await harness.openTargetTab(topicUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f14-sum-none', name: 'summarize_topic', arguments: {} },
          { id: 'tc-f14-sum-conflict1', name: 'summarize_topic', arguments: { topic_id: 101, text: 'Conflicting text' } },
          { id: 'tc-f14-sum-conflict2', name: 'summarize_topic', arguments: { url: topicUrl, path: 'notes.md' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Rejected invalid summarize_topic arguments.'] });

      await askAndWaitForDone(sp, 'Test summarize_topic argument validation');

      expect(suite.ai.requests.filter(r => r.providerHint === 'anthropic')).toHaveLength(0);
      const toolMessages = getToolMessagesFromRequest(suite.ai.requests[1]?.json);
      expect(toolMessages.length).toBeGreaterThanOrEqual(3);
      for (const msg of toolMessages.slice(0, 3)) {
        expect(msg).toMatch(/exactly one|one of|invalid|mutually exclusive|topic_id/i);
      }
      expect(await readIdbStore(sp, 'summaryCache')).toHaveLength(0);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F14-02: Stop button mid-summarize_topic cancels wait cleanly without corrupting summaryCache', async () => {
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
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f14-stop-sum', name: 'summarize_topic', arguments: { topic_id: 101 } }]
      });
      suite.ai.enqueueTurn({
        textChunks: Array.from({ length: 12 }, (_, idx) => `Partial chunk ${idx} `),
        chunkDelayMs: 300
      });
      suite.ai.enqueueTurn({ textChunks: ['Clean recovery after stop.'] });

      await askInSidePanel(sp, 'Summarize topic 101 slowly');
      await expect.poll(() => suite.ai.requests.filter(r => r.providerHint === 'anthropic').length).toBe(1);

      await expect(ui.composerStop).toBeVisible();
      await ui.composerStop.click();
      await expect(goldRingLocator(sp, 'working')).toBeHidden({ timeout: 15_000 });

      const cached = await readIdbStore(sp, 'summaryCache');
      expect(JSON.stringify(cached)).not.toContain('Partial chunk');

      // Ensure follow-up turn works cleanly
      suite.ai.setDefaultTurn({ textChunks: ['Clean recovery after stop.'] });
      await askAndWaitForDone(sp, 'Confirm recovery after stopping summarize');
      await expect(ui.conversationList).toContainText('Clean recovery after stop.');

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F14-03: watch_topic on an unsupported ordinary page returns "Following isn\'t available on this site."', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const articleUrl = suite.web.url('/article');
      const tab = await harness.openTargetTab(articleUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f14-watch-unsupported', name: 'watch_topic', arguments: { url: articleUrl } }]
      });
      suite.ai.enqueueTurn({ textChunks: ["Following isn't available on this site."] });

      await askAndWaitForDone(sp, 'Watch this ordinary article');

      const watchUnsupportedMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f14-watch-unsupported');
      expect(watchUnsupportedMsg).toBeDefined();
      expect(watchUnsupportedMsg ?? '').toMatch(
        /Following isn't available on this site\.|following isn't available|not supported|not a forum/i
      );
      expect(await readIdbStore(sp, 'watchedTopics')).toHaveLength(0);

      const sw = await harness.getServiceWorker();
      const watchAlarms = await sw.evaluate(async () => {
        const alarms = await chrome.alarms.getAll();
        return alarms.filter(a => a.name !== 'wukongmind-script-update-check' && ((a.periodInMinutes ?? 0) >= 30 || /watch/i.test(a.name)));
      });
      expect(watchAlarms).toHaveLength(0);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F14-04: notify rejects empty title/body and posts zero chrome.notifications when confirmation is declined', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        safety: { agentMode: 'ask' }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Part A: Empty title / whitespace body rejected before confirmation
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f14-notify-notitle', name: 'notify', arguments: { title: '', body: 'Valid body' } },
          { id: 'tc-f14-notify-nobody', name: 'notify', arguments: { title: 'Valid title', body: '   ' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Rejected empty notification fields.'] });
      await askAndWaitForDone(sp, 'Send empty notifications');

      await expect(sidepanelLocators(sp).confirmationCard).toBeHidden();
      const partAMsgs = getToolMessagesFromRequest(suite.ai.requests[1]?.json);
      expect(partAMsgs[0] ?? '').toMatch(/title.*empty|must not be empty|invalid/i);
      expect(partAMsgs[1] ?? '').toMatch(/body.*empty|must not be empty|invalid/i);

      // Part B: Declined confirmation posts 0 chrome.notifications
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f14-notify-decline', name: 'notify', arguments: { title: 'Declined Alert', body: 'Do not send' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Notification was declined.'] });

      await askInSidePanel(sp, 'Send declined notification');
      await expect(sidepanelLocators(sp).confirmationCard).toContainText('Declined Alert');
      await declineConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const notifyDeclineMsg = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-f14-notify-decline');
      expect(notifyDeclineMsg).toBeDefined();
      expect(notifyDeclineMsg ?? '').toContain('The user declined this action.');

      const sw = await harness.getServiceWorker();
      const notifIds = await sw.evaluate(async () => Object.keys(await chrome.notifications.getAll()));
      expect(notifIds).toHaveLength(0);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test("T2-F14-05: read_aloud with ttsEngine='google' and no Gemini/Vertex API key returns needsKey cleanly", async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: false,
        includeVertex: false,
        voice: { ttsEngine: 'google', ttsVoice: 'Kore' }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f14-tts-nokey', name: 'read_aloud', arguments: { text: 'Read this text using Google TTS without a key.' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['A Gemini or Vertex API key is needed for Google speech.'] });

      await askAndWaitForDone(sp, 'Read aloud using Google TTS');

      expect(suite.ai.requests.filter(r => r.providerHint === 'gemini-tts')).toHaveLength(0);
      const ttsNoKeyMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f14-tts-nokey');
      expect(ttsNoKeyMsg).toBeDefined();
      expect(ttsNoKeyMsg ?? '').toMatch(/needsKey|needs_key|gemini|vertex|api key/i);
      await expect(sidepanelLocators(sp).listenRow).toBeHidden();

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

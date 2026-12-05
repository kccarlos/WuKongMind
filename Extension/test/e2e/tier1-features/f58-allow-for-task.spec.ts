import { expect, type Page, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import { askInSidePanel, assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { goldRingLocator, sidepanelLocators } from '../helpers/selectors';

// "Allow for this task on <site>" (eval finding 10, docs/wukongmind/design-chrome-extension.md section B): the Ask card's
// third choice lets the rest of one run skip the card for the same action class on one registrable domain. site-a.test
// and site-b.test both map to the mock web server: two different sites for the permission check.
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

const launch = () =>
  launchExtensionContext({
    dismissOnboarding: true,
    hostResolverRules: ['MAP site-a.test 127.0.0.1', 'MAP site-b.test 127.0.0.1'],
    extraHostPermissions: ['http://site-a.test/*', 'http://site-b.test/*']
  });

const siteUrl = (site: 'a' | 'b', path: string) => `http://site-${site}.test:${suite.web.port}${path}`;
const post = (id: string, site: 'a' | 'b', path: string) => ({
  id,
  name: 'http_request',
  arguments: { url: siteUrl(site, path), method: 'POST', body: 'note=hello' }
});
const postsTo = (site: 'a' | 'b', path: string) =>
  suite.web.requests.filter(r => r.method === 'POST' && r.headers.host?.startsWith(`site-${site}.test`) && r.pathname === path).length;

async function openOnSiteA(harness: ExtensionHarness): Promise<Page> {
  await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'ask' } });
  const tab = await harness.openTargetTab(siteUrl('a', '/article'), { waitUntil: 'load' });
  return harness.openSidePanel(tab.tabId);
}

async function allowForTask(sp: Page, site: string): Promise<void> {
  const card = sidepanelLocators(sp).confirmationCard;
  await expect(card).toBeVisible({ timeout: 15_000 });
  const button = card.getByRole('button', { name: `Allow requests to ${site} for this task` });
  await expect(button).toBeVisible();
  // Keyboard reachable: focus it and press Enter.
  await button.focus();
  await sp.keyboard.press('Enter');
}

test.describe('F58 — Allow for this task on a site', () => {
  test('T1-F58-01: after Allow for this task, a second call to the same site goes without a card', async () => {
    const harness = await launch();
    try {
      const sp = await openOnSiteA(harness);
      const ui = sidepanelLocators(sp);
      suite.ai.enqueueTurn({ toolCalls: [post('tc-f58-1', 'a', '/article')] });
      suite.ai.enqueueTurn({ toolCalls: [post('tc-f58-2', 'a', '/spa')] });
      suite.ai.enqueueTurn({ textChunks: ['Sent both notes.'] });
      await askInSidePanel(sp, 'Send two notes to this site');

      await allowForTask(sp, 'site-a.test');
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(ui.confirmationCard).toBeHidden();
      expect(postsTo('a', '/article')).toBe(1);
      expect(postsTo('a', '/spa')).toBe(1);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F58-02: a different site still asks, and its card names that site', async () => {
    const harness = await launch();
    try {
      const sp = await openOnSiteA(harness);
      const ui = sidepanelLocators(sp);
      suite.ai.enqueueTurn({ toolCalls: [post('tc-f58-a', 'a', '/article')] });
      suite.ai.enqueueTurn({ toolCalls: [post('tc-f58-b', 'b', '/article')] });
      suite.ai.enqueueTurn({ textChunks: ['The other site was declined.'] });
      await askInSidePanel(sp, 'Send a note here and one to the other site');

      await allowForTask(sp, 'site-a.test');
      await expect(ui.confirmationCard.getByRole('button', { name: 'Allow requests to site-b.test for this task' })).toBeVisible({
        timeout: 15_000
      });
      await ui.confirmationCard.getByRole('button', { name: /don't allow/i }).click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      expect(postsTo('a', '/article')).toBe(1);
      expect(postsTo('b', '/article')).toBe(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F58-03: a new run asks again', async () => {
    const harness = await launch();
    try {
      const sp = await openOnSiteA(harness);
      const ui = sidepanelLocators(sp);
      suite.ai.enqueueTurn({ toolCalls: [post('tc-f58-r1', 'a', '/article')] });
      suite.ai.enqueueTurn({ textChunks: ['Sent the first note.'] });
      await askInSidePanel(sp, 'Send a note to this site');
      await allowForTask(sp, 'site-a.test');
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      suite.ai.enqueueTurn({ toolCalls: [post('tc-f58-r2', 'a', '/spa')] });
      suite.ai.enqueueTurn({ textChunks: ['Declined, nothing sent.'] });
      await askInSidePanel(sp, 'Send another note to this site');
      await expect(ui.confirmationCard).toBeVisible({ timeout: 15_000 });
      await ui.confirmationCard.getByRole('button', { name: /don't allow/i }).click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      expect(postsTo('a', '/article')).toBe(1);
      expect(postsTo('a', '/spa')).toBe(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F58-04: Stop clears the grant', async () => {
    const harness = await launch();
    try {
      const sp = await openOnSiteA(harness);
      const ui = sidepanelLocators(sp);
      suite.ai.enqueueTurn({ toolCalls: [post('tc-f58-s1', 'a', '/article')] });
      suite.ai.enqueueTurn({ toolCalls: [post('tc-f58-s2', 'b', '/article')] });
      await askInSidePanel(sp, 'Send notes to both sites');
      await allowForTask(sp, 'site-a.test');
      // The run waits on the other site's card; Stop ends the run and its grant with it.
      await expect(ui.confirmationCard.getByRole('button', { name: 'Allow requests to site-b.test for this task' })).toBeVisible({
        timeout: 15_000
      });
      await ui.composerStop.click();
      await expect(goldRingLocator(sp, 'working')).toBeHidden({ timeout: 15_000 });

      suite.ai.enqueueTurn({ toolCalls: [post('tc-f58-s3', 'a', '/spa')] });
      suite.ai.enqueueTurn({ textChunks: ['Declined, nothing sent.'] });
      await askInSidePanel(sp, 'Send one more note to this site');
      await expect(ui.confirmationCard.getByRole('button', { name: 'Allow requests to site-a.test for this task' })).toBeVisible({
        timeout: 15_000
      });
      await ui.confirmationCard.getByRole('button', { name: /don't allow/i }).click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      expect(postsTo('a', '/article')).toBe(1);
      expect(postsTo('a', '/spa')).toBe(0);
      expect(postsTo('b', '/article')).toBe(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

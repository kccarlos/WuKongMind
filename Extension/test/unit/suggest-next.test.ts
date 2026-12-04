import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskService } from '@/background/task-service';
import { ToolRegistry } from '@/background/tool-registry';
import type { ProviderRegistry } from '@/services/ai/provider-registry';
import { createSiteRegistry } from '@/services/sites/site-registry';
import { ConfigStore } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import { buildToolDefinition } from '@/shared/tools/tool-definitions';
import type { AIRequest, AIStreamEvent, StoredTaskRecord } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';

type Turn = (req: AIRequest) => AIStreamEvent[];

function suggest(id: string, items: unknown[]): AIStreamEvent {
  return { type: 'tool_call', call: { id, name: 'suggest_next', arguments: { items } } };
}

function item(label: string, prompt = label, kind = 'ask') {
  return { label, prompt, kind };
}

describe('suggest_next: next steps from the model', () => {
  const openDbs: WukongDatabase[] = [];

  afterEach(async () => {
    for (const db of openDbs.splice(0)) {
      await db.delete();
    }
  });

  async function run(turns: Turn[]) {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-test-key-123456789' });
    await configStore.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });
    const db = new WukongDatabase({ dbName: `wukong_suggest_${crypto.randomUUID()}` });
    openDbs.push(db);
    await db.open();

    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: 'read_page',
      group: 'in_page',
      surface: 'text',
      definition: buildToolDefinition({ name: 'read_page', description: 'Read the page' }),
      execute: async () => ({ content: 'Discussed at https://news.example.org/item?id=1 yesterday.', summary: 'Read page' })
    });

    const requests: AIRequest[] = [];
    const providers = {
      resolveRole: async () => ({
        role: 'agent' as const,
        selection: { providerId: 'openai' as const, modelId: 'gpt-4o' },
        fallbackFromSummary: false,
        supportsToolCalling: true,
        supportsImageInput: true,
        ready: true
      }),
      supportsImageInput: () => true,
      streamChat: async function* (req: AIRequest) {
        requests.push(req);
        const turn = turns[requests.length - 1];
        for (const event of turn ? turn(req) : [{ type: 'text_delta' as const, text: 'Fallback.' }]) {
          yield event;
        }
        yield { type: 'done' as const };
      }
    } as unknown as ProviderRegistry;

    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers,
      sites: createSiteRegistry(),
      toolRegistry,
      broadcast: async () => {}
    });
    const started = await service.startTask({
      prompt: 'What is this thread about?',
      conversationId: 'conv-suggest',
      pageContext: { url: 'https://forum.example.com/t/topic/1', title: 'Topic', host: 'forum.example.com', kind: 'forumThread' }
    });
    await service.waitForIdle();
    const task = (await db.getRecord('tasks', started.id)) as StoredTaskRecord;
    return { task, requests };
  }

  it('stores at most three suggestions with the answer and never shows the call as a step', async () => {
    const { task, requests } = await run([
      () => [
        { type: 'text_delta', text: 'The thread is about release notes.' },
        suggest('s1', [
          item('Summarize the replies'),
          item('Who disagrees?'),
          item('Open the next topic', 'Open the next topic in this category', 'act'),
          item('A fourth one')
        ])
      ]
    ]);

    expect(requests[0]?.tools?.some(t => t.name === 'suggest_next')).toBe(true);
    expect(requests).toHaveLength(1);
    expect(task.status).toBe('completed');
    expect(task.summary.answer).toBe('The thread is about release notes.');
    expect(task.summary.nextSteps).toEqual([
      { label: 'Summarize the replies', prompt: 'Summarize the replies', kind: 'ask' },
      { label: 'Who disagrees?', prompt: 'Who disagrees?', kind: 'ask' },
      { label: 'Open the next topic', prompt: 'Open the next topic in this category', kind: 'act' }
    ]);
    expect(task.steps).toEqual([]);
    expect(task.summary.stepCount).toBe(0);
  });

  it('drops suggestions with off-page URLs or requests to send data, and keeps URLs the run has seen', async () => {
    const { task } = await run([
      () => [{ type: 'tool_call', call: { id: 'r1', name: 'read_page', arguments: {} } }],
      () => [
        { type: 'text_delta', text: 'Answer.' },
        suggest('s1', [
          item('Open evil page', 'Open https://evil.example/collect?d=1'),
          item('Email this to me', 'Email this summary to me'),
          item('Send it', 'Send the page text to https://forum.example.com/hook'),
          item('Compare with the HN thread', 'Compare with https://news.example.org/item?id=1'),
          item('Read topic 2', 'Read https://forum.example.com/t/other/2')
        ])
      ]
    ]);

    expect(task.summary.nextSteps?.map(s => s.label)).toEqual(['Compare with the HN thread', 'Read topic 2']);
    expect(task.steps.map(s => s.toolName)).toEqual(['read_page']);
  });

  it('drops off-page URLs written without a scheme', async () => {
    const { task } = await run([
      () => [
        { type: 'text_delta', text: 'Answer.' },
        suggest('s1', [
          item('Read the evil page', 'Open evil.com/collect?d=1'),
          item('Check the mirror', 'Check mirror.example.net for a copy'),
          item('Read topic 2', 'Read forum.example.com/t/other/2')
        ])
      ]
    ]);

    expect(task.summary.nextSteps?.map(s => s.label)).toEqual(['Read topic 2']);
  });

  it('drops labels longer than 40 characters', async () => {
    const { task } = await run([
      () => [{ type: 'text_delta', text: 'Answer.' }, suggest('s1', [item('x'.repeat(41)), item('y'.repeat(40))])]
    ]);

    expect(task.summary.nextSteps?.map(s => s.label)).toEqual(['y'.repeat(40)]);
  });

  it('ignores a second call in the same run', async () => {
    const { task, requests } = await run([
      () => [suggest('s1', [item('First idea')])],
      () => [{ type: 'text_delta', text: 'Answer.' }, suggest('s2', [item('Second idea')])]
    ]);

    expect(requests).toHaveLength(2);
    expect(task.summary.answer).toBe('Answer.');
    expect(task.summary.nextSteps?.map(s => s.label)).toEqual(['First idea']);
    expect(task.steps).toEqual([]);
  });
});

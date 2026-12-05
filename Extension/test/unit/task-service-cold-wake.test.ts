import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { TASK_WAKE_ALARM } from '@/background/job-queue';
import { TaskService } from '@/background/task-service';
import { ToolRegistry } from '@/background/tool-registry';
import type { ProviderRegistry } from '@/services/ai/provider-registry';
import { createSiteRegistry } from '@/services/sites/site-registry';
import { ConfigStore } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import type { AIStreamEvent } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';

// A plain service-worker wake no longer initializes the task service up front (service-worker.ts loads the
// background on demand): every TaskService entry point must reconcile first, and a task that was running when the
// worker stopped must resume through its wake alarm alone.

const openDbs: WukongDatabase[] = [];

afterEach(async () => {
  for (const db of openDbs.splice(0)) {
    await db.delete();
  }
});

function providers(stream: () => AsyncGenerator<AIStreamEvent>): ProviderRegistry {
  return {
    resolveRole: async () => ({
      role: 'agent' as const,
      selection: { providerId: 'openai' as const, modelId: 'gpt-4o' },
      fallbackFromSummary: false,
      supportsToolCalling: true,
      supportsImageInput: true,
      ready: true
    }),
    supportsImageInput: () => true,
    streamChat: () => stream()
  } as unknown as ProviderRegistry;
}

async function sharedState() {
  const storage = createFakeStorageHarness();
  const configStore = new ConfigStore({
    sync: storage.sync,
    local: storage.local,
    session: storage.session,
    onChanged: storage.onChanged,
    debounceMs: 0
  });
  await configStore.setProviderSecret('openai', { apiKey: 'sk-cold-wake-secret-123456789' });
  await configStore.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });
  const db = new WukongDatabase({ dbName: `wukong_cold_${crypto.randomUUID()}` });
  openDbs.push(db);
  await db.open();
  // A worker wakes with a new TaskService over the same storage and database.
  const wake = (stream: () => AsyncGenerator<AIStreamEvent>) =>
    new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: providers(stream),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry()
    });
  return { configStore, db, wake };
}

describe('TaskService after a cold service-worker wake', () => {
  it('reconciles before its first listPendingConfirmations, so a ghost confirmation never shows', async () => {
    const { configStore, wake } = await sharedState();
    // The task this confirmation belonged to is gone (deleted, or finished while the worker was stopped).
    await configStore.upsertPendingConfirmation({
      requestId: 'req-ghost',
      taskId: 'task-gone',
      taskIds: ['task-gone'],
      toolName: 'click',
      title: 'Allow the click?',
      detail: 'Submit',
      createdAt: '2026-12-01T00:00:00.000Z'
    });

    const woken = wake(async function* () {
      yield { type: 'done', usage: { inputTokens: 0, outputTokens: 0 } };
    });
    expect(await woken.listPendingConfirmations()).toEqual([]);
    expect(Object.keys(await configStore.getPendingConfirmations())).toEqual([]);
  });

  it('resumes a task the stopped worker left running when only its wake alarm fires', async () => {
    const { wake } = await sharedState();
    const stalled = Promise.withResolvers<void>();
    const first = wake(async function* () {
      await stalled.promise; // The worker stops mid-request: this stream never finishes.
      yield { type: 'done', usage: { inputTokens: 0, outputTokens: 0 } };
    });
    const started = await first.startTask({ prompt: 'Summarize the page' });
    await expect.poll(async () => (await first.getTask(started.id))?.status).toBe('running');

    const woken = wake(async function* () {
      yield { type: 'text_delta', text: 'Resumed after the wake.' };
      yield { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } };
    });
    expect(await woken.handleAlarm({ name: TASK_WAKE_ALARM })).toBe(true);
    await woken.waitForIdle();
    expect((await woken.getTask(started.id))?.status).toBe('completed');
  });
});

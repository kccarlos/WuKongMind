import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskService } from '@/background/task-service';
import { ToolRegistry } from '@/background/tool-registry';
import type { ProviderRegistry } from '@/services/ai/provider-registry';
import { createSiteRegistry } from '@/services/sites/site-registry';
import { ConfigStore, SESSION_KEYS } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import type { AIRequest, AIStreamEvent, BroadcastEvent, SavedAnswerRecord, StoredTaskRecord } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';

function createMockProviders(streamHandler: (req: AIRequest, opts?: unknown) => AsyncGenerator<AIStreamEvent>): ProviderRegistry {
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
    streamChat: streamHandler
  } as unknown as ProviderRegistry;
}

describe('task-service.ts IDB persistence, Saved Answers rules, broadcasts, secrets isolation, and SW recovery', () => {
  const openDbs: WukongDatabase[] = [];

  afterEach(async () => {
    for (const db of openDbs.splice(0)) {
      await db.delete();
    }
  });

  async function setupHarness(
    streamHandler: (req: AIRequest, opts?: unknown) => AsyncGenerator<AIStreamEvent>,
    initialNow = 1_700_000_000_000
  ) {
    let clock = initialNow;
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-super-secret-live-key-987654321' });
    await configStore.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });

    const dbName = `wukong_ts_${crypto.randomUUID()}`;
    const db = new WukongDatabase({ dbName });
    openDbs.push(db);
    await db.open();

    const workspace = new WorkspaceStore({ db });
    const sites = createSiteRegistry();
    const toolRegistry = new ToolRegistry();
    const broadcasts: BroadcastEvent[] = [];

    const service = new TaskService({
      db,
      configStore,
      workspace,
      providers: createMockProviders(streamHandler),
      sites,
      toolRegistry,
      broadcast: async evt => {
        broadcasts.push(evt);
      },
      now: () => {
        clock += 100;
        return clock;
      }
    });

    return {
      service,
      db,
      configStore,
      workspace,
      broadcasts,
      toolRegistry,
      advanceClock: (ms: number) => {
        clock += ms;
      }
    };
  }

  it('persists tasks/conversations with numeric IDB indexes, streams broadcasts, freezes limits, and NEVER stores API keys in IDB', async () => {
    const capturedRequests: AIRequest[] = [];
    const { service, db, configStore, broadcasts } = await setupHarness(async function* (req) {
      capturedRequests.push(req);
      yield { type: 'text_delta', text: 'Here is a detailed answer referencing ' };
      yield { type: 'text_delta', text: '[Launch Thread](https://forum.example.com/t/10).' };
      yield { type: 'done', usage: { inputTokens: 120, outputTokens: 45 } };
    });

    await configStore.updateSafety({ browserAgentMaxSteps: 12 });
    const started = await service.startTask({
      prompt: 'Find launch details',
      conversationId: 'conv-1',
      clientRequestId: 'req-idempotent-1',
      pageContext: {
        url: 'https://forum.example.com/latest',
        title: 'Latest',
        host: 'forum.example.com',
        kind: 'forumList'
      }
    });

    // Idempotent clientRequestId returns same task without launching duplicate.
    const dup = await service.startTask({
      prompt: 'Find launch details',
      conversationId: 'conv-1',
      clientRequestId: 'req-idempotent-1'
    });
    expect(dup.id).toBe(started.id);

    // Mutating Settings mid-run must NOT alter the enqueued task's TaskLimitsSnapshot.
    await configStore.updateSafety({ browserAgentMaxSteps: 99 });
    await service.waitForIdle();

    const persistedTask = (await db.getRecord('tasks', started.id)) as StoredTaskRecord;
    expect(persistedTask).toBeDefined();
    expect(persistedTask.status).toBe('completed');
    expect(typeof persistedTask.updatedAt).toBe('number');
    expect(persistedTask.limits.browserAgentMaxSteps).toBe(12);

    // Verify numeric IDB indexes work cleanly on tasks, conversations, savedAnswers, and auditLog.
    const indexedTasks = await db.getAllByIndex('tasks', 'updatedAt');
    expect(indexedTasks.length).toBeGreaterThanOrEqual(1);
    const indexedConvs = await db.getAllByIndex('conversations', 'updatedAt');
    expect(indexedConvs.length).toBe(1);
    const indexedAnswers = await db.getAllByIndex('savedAnswers', 'createdAt');
    expect(indexedAnswers.length).toBe(1);
    const indexedByHost = await db.getAllByIndex('savedAnswers', 'host', 'forum.example.com');
    expect(indexedByHost.length).toBe(1);

    // Zero API key leakage in IDB tasks, conversations, or savedAnswers!
    const serializedAll = JSON.stringify({
      tasks: indexedTasks,
      conversations: indexedConvs,
      savedAnswers: indexedAnswers
    });
    expect(serializedAll).not.toContain('sk-super-secret-live-key-987654321');

    // Broadcast events included taskStream deltas and taskUpdated transitions.
    expect(broadcasts.filter(b => b.action === 'taskStream')).toHaveLength(2);
    expect(broadcasts.some(b => b.action === 'taskUpdated' && b.task.status === 'completed')).toBe(true);
  });

  it('enforces exact Saved Answers auto-save criteria (>=1 MD link OR >=200 chars, max 50 answers, max 30 sources, excludes short/bare-URL/stopped/failed)', async () => {
    const replies: Array<{ text?: string; error?: string }> = [
      // 1. Short page-change reply -> NOT saved
      { text: 'Done, the page is dark now.' },
      // 2. Bare URL only (<200 chars) -> NOT saved (plain URL is NOT a Markdown citation)
      { text: 'Check https://example.com/post for details.' },
      // 3. Empty/whitespace reply -> NOT saved
      { text: '   \n\t  ' },
      // 4. Failed run -> NOT saved
      { error: 'Upstream 500 error' },
      // 5. Short reply WITH nested-bracket Markdown citation -> SAVED
      { text: 'See [[Targeted] Promo](https://forum.example.com/t/77) for details.' },
      // 6. Long reply (>=200 chars) with 0 links -> SAVED
      { text: 'A'.repeat(205) },
      // 7. Reply with 35 Markdown links -> SAVED with sources capped at 30
      {
        text: Array.from({ length: 35 }, (_, i) => `[Post ${i + 1}](https://forum.example.com/t/${i + 1})`).join(' ')
      }
    ];
    let idx = 0;

    const { service } = await setupHarness(async function* () {
      const next = replies[idx] ?? { text: 'Fallback' };
      idx += 1;
      if (next.error) {
        yield { type: 'error', error: next.error };
        return;
      }
      if (next.text) {
        yield { type: 'text_delta', text: next.text };
      }
      yield { type: 'done', usage: { inputTokens: 10, outputTokens: 10 } };
    });

    for (let i = 0; i < replies.length; i += 1) {
      await service.startTask({
        prompt: `Prompt ${i + 1}`,
        conversationId: `conv-rule-${i + 1}`,
        pageContext: { url: 'https://forum.example.com/latest', title: 'Forum', host: 'forum.example.com', kind: 'forumList' }
      });
      await service.waitForIdle();
    }

    const saved = await service.listSavedAnswers(100);
    expect(saved).toHaveLength(3);
    // Newest first: item 7 (30 sources), item 6 (205 chars), item 5 (nested bracket citation).
    expect(saved[0]?.sources).toHaveLength(30);
    expect(saved[1]?.answer.length).toBe(205);
    expect(saved[2]?.sources).toEqual([{ title: '[Targeted] Promo', url: 'https://forum.example.com/t/77', cited: true }]);
  });

  it('prunes Saved Answers to newest 50 when a 51st eligible answer is saved', async () => {
    const { service, advanceClock } = await setupHarness(async function* (req) {
      const userMsg = typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
      yield { type: 'text_delta', text: `${'Long detailed explanation '.repeat(12)} ${userMsg.slice(-15)}` };
      yield { type: 'done', usage: { inputTokens: 10, outputTokens: 20 } };
    });

    for (let i = 1; i <= 52; i += 1) {
      advanceClock(1_000);
      await service.startTask({
        prompt: `Question #${i}`,
        conversationId: `conv-cap-${i}`,
        pageContext: { url: 'https://example.com', title: 'Ex', host: 'example.com', kind: 'ordinaryPage' }
      });
      await service.waitForIdle();
    }

    const saved: SavedAnswerRecord[] = await service.listSavedAnswers(100);
    expect(saved).toHaveLength(50);
    expect(saved[0]?.prompt).toBe('Question #52');
    expect(saved[saved.length - 1]?.prompt).toBe('Question #3');
  });

  it('supports cooperative stopTask() cancellation and rejects concurrent turns in same conversation with CONVERSATION_BUSY', async () => {
    const hold = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();

    const { service } = await setupHarness(async function* (req) {
      started.resolve();
      await new Promise<void>((resolve, reject) => {
        req.signal?.addEventListener('abort', () => reject(new DOMException('Stopped by user.', 'AbortError')), { once: true });
        void (async () => {
          await hold.promise;
          resolve();
        })();
      });
      yield { type: 'done' };
    });

    const running = await service.startTask({ prompt: 'Long task', conversationId: 'conv-busy' });
    await started.promise;

    await expect(service.startTask({ prompt: 'Second turn', conversationId: 'conv-busy' })).rejects.toMatchObject({
      code: 'CONVERSATION_BUSY'
    });

    expect(await service.stopTask(running.id)).toBe(true);
    await service.waitForIdle();

    const finalTask = await service.getTask(running.id);
    expect(finalTask?.status).toBe('cancelled');
    expect(finalTask?.summary.status).toBe('stopped');
    // Stopped task must NEVER be saved to Saved Answers.
    expect(await service.listSavedAnswers()).toHaveLength(0);
  });

  it('reconciles orphaned waiting_user_action tasks on SW restart when chrome.storage.session is wiped', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    const dbName = `wukong_recover_${crypto.randomUUID()}`;
    const db = new WukongDatabase({ dbName });
    openDbs.push(db);
    await db.open();

    const orphanTask: StoredTaskRecord = {
      id: 'orphan-waiting-1',
      conversationId: 'conv-orphan',
      resourceKey: 'conversation:conv-orphan',
      status: 'waiting_user_action',
      phase: 'waiting_confirmation',
      statusText: 'Waiting…',
      pendingRequestId: 'req-missing-from-session',
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id: 'orphan-waiting-1',
        taskId: 'orphan-waiting-1',
        prompt: 'Do write',
        status: 'running',
        origin: 'typed',
        stepCount: 1,
        usage: { inputTokens: 10, outputTokens: 5 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    };
    await db.putRecord('tasks', orphanTask);

    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async () => {}
    });

    await service.initialize();
    const recovered = await service.getTask('orphan-waiting-1');
    expect(recovered?.status).toBe('cancelled');
    expect(recovered?.phase).toBe('interrupted');
    expect(recovered?.summary.status).toBe('stopped');
  });

  it('cancels all active tasks for a provider when consent is withdrawn', async () => {
    const started = Promise.withResolvers<void>();
    const { service } = await setupHarness(async function* (req) {
      started.resolve();
      await new Promise<void>((_, reject) => {
        req.signal?.addEventListener('abort', () => reject(new DOMException('Withdrawn', 'AbortError')), { once: true });
      });
      yield { type: 'done' };
    });

    const task = await service.startTask({ prompt: 'Run on OpenAI', conversationId: 'conv-withdraw' });
    await started.promise;

    const cancelledCount = await service.cancelTasksForProvider('openai');
    expect(cancelledCount).toBe(1);
    await service.waitForIdle();

    const updated = await service.getTask(task.id);
    expect(updated?.status).toBe('cancelled');
    const tasks = await service.listTasks();
    expect(tasks.some(t => t.id === task.id)).toBe(true);
  });

  it('handles InteractionGate TOCTOU aborts during suspendTask and broadcast errors without hanging, wedging consentQueue, or leaking session entries', async () => {
    const { db, configStore } = await setupHarness(async function* () {
      yield { type: 'done' };
    });
    const { InteractionGate } = await import('@/background/task-service');
    const audits: Array<{ kind: string; tool?: string; answer?: string }> = [];
    const broadcasts: BroadcastEvent[] = [];

    const gate = new InteractionGate({
      configStore,
      broadcast: async evt => {
        broadcasts.push(evt);
      },
      recordAudit: async entry => {
        audits.push(entry);
      }
    });

    // Case A: signal aborts WHILE suspendTask is awaiting and suspendTask resolves -> must reject cleanly, clean queue & session, and record stop audit.
    const acA = new AbortController();
    await expect(
      gate.requestConsent(
        'task-toctou-a',
        { requestId: 'req-toctou-a', providerId: 'openai' },
        {
          signal: acA.signal,
          suspendTask: async () => {
            acA.abort();
          },
          resumeTask: async () => {}
        }
      )
    ).rejects.toThrow();
    expect(gate.getConsentQueueProviderIds()).toEqual([]);
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
    expect(audits.some(a => a.kind === 'confirm' && a.tool === 'ai_consent' && a.answer === 'stopped')).toBe(true);

    // Case B: suspendTask throws AbortError -> must remove from consentQueue & session (not wedge subsequent providers).
    const acB = new AbortController();
    await expect(
      gate.requestConsent(
        'task-toctou-b',
        { requestId: 'req-toctou-b', providerId: 'anthropic' },
        {
          signal: acB.signal,
          suspendTask: async () => {
            acB.abort();
            throw new DOMException('Task aborted', 'AbortError');
          },
          resumeTask: async () => {}
        }
      )
    ).rejects.toThrow();
    expect(gate.getConsentQueueProviderIds()).toEqual([]);
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);

    // Case C: askConfirmation suspendTask throws AbortError -> must remove session entry & record confirm stop audit.
    const acC = new AbortController();
    await expect(
      gate.askConfirmation(
        'task-toctou-c',
        { kind: 'notify', toolName: 'notify', title: 'Notify?', detail: 'Body' },
        {
          signal: acC.signal,
          suspendTask: async () => {
            acC.abort();
            throw new DOMException('Task aborted', 'AbortError');
          },
          resumeTask: async () => {}
        }
      )
    ).rejects.toThrow();
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
    expect(audits.some(a => a.kind === 'confirm' && a.tool === 'notify' && a.answer === 'stopped')).toBe(true);

    // Case D: askConfirmation broadcast throws -> cleans up session entry cleanly without hanging.
    const failingGate = new InteractionGate({
      configStore,
      broadcast: async () => {
        throw new Error('Broadcast disconnected');
      },
      recordAudit: async () => {}
    });
    await expect(
      failingGate.askConfirmation(
        'task-broadcast-err',
        { kind: 'notify', toolName: 'notify', title: 'Notify?', detail: 'Body' },
        {
          signal: new AbortController().signal,
          suspendTask: async () => {},
          resumeTask: async () => {}
        }
      )
    ).rejects.toThrow('Broadcast disconnected');
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
    expect(db).toBeDefined();
  });

  it('isolates same-provider concurrent task aborts so aborting Task 1 keeps Task 2 waiting_user_action and intact', async () => {
    const { ProviderRegistry } = await import('@/services/ai/provider-registry');
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-same-provider-isolation-test-123456' });
    await configStore.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });

    const dbName = `wukong_iso_${crypto.randomUUID()}`;
    const db = new WukongDatabase({ dbName });
    openDbs.push(db);
    await db.open();

    const realProviders = new ProviderRegistry({
      configStore,
      recordAudit: async entry => {
        await db.putRecord('auditLog', entry);
      },
      fetchImpl: async () =>
        new Response('data: {"choices":[{"delta":{"content":"Completed after consent"}}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        })
    });

    const broadcasts: BroadcastEvent[] = [];
    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: realProviders,
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      concurrency: 2,
      broadcast: async evt => {
        broadcasts.push(evt);
      }
    });

    const t1 = await service.startTask({ prompt: 'Task 1 on OpenAI', conversationId: 'conv-iso-1' });
    const t2 = await service.startTask({ prompt: 'Task 2 on OpenAI', conversationId: 'conv-iso-2' });

    // Wait until BOTH tasks suspend for the same OpenAI consent prompt.
    for (let i = 0; i < 40; i += 1) {
      const s1 = (await service.getTask(t1.id))?.status;
      const s2 = (await service.getTask(t2.id))?.status;
      if (s1 === 'waiting_user_action' && s2 === 'waiting_user_action') {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }

    const before1 = await service.getTask(t1.id);
    const before2 = await service.getTask(t2.id);
    expect(before1?.status).toBe('waiting_user_action');
    expect(before2?.status).toBe('waiting_user_action');
    expect(before1?.pendingRequestId).toBeDefined();
    expect(before2?.pendingRequestId).toBe(before1?.pendingRequestId);
    // Only ONE consentRequested broadcast for the coalesced provider prompt!
    expect(broadcasts.filter(b => b.action === 'consentRequested')).toHaveLength(1);

    // Abort Task 1 -> Task 1 cancels, Task 2 stays waiting_user_action and session prompt stays alive!
    expect(await service.stopTask(t1.id)).toBe(true);
    for (let i = 0; i < 30; i += 1) {
      if ((await service.getTask(t1.id))?.status === 'cancelled') {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }

    expect((await service.getTask(t1.id))?.status).toBe('cancelled');
    expect((await service.getTask(t2.id))?.status).toBe('waiting_user_action');
    const pendingAfterAbort1 = await configStore.getPendingConfirmations();
    expect(Object.values(pendingAfterAbort1)).toHaveLength(1);
    expect(Object.values(pendingAfterAbort1)[0]?.taskIds).toEqual([t2.id]);

    // Resolve consent -> Task 2 resumes and completes!
    await service.resolveConsent({ providerId: 'openai', decision: 'allowed' });
    await service.waitForIdle();

    const final2 = await service.getTask(t2.id);
    expect(final2?.status).toBe('completed');
    expect(final2?.summary.answer).toContain('Completed after consent');
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
  });

  it('survives MV3 SW restart with 2 queued consent providers and 2 coalesced tasks without cancelling queued tasks', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('anthropic', { apiKey: 'sk-ant-sw-restart-1234567890' });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-openai-sw-restart-1234567890' });

    const dbName = `wukong_sw_consent_${crypto.randomUUID()}`;
    const db = new WukongDatabase({ dbName });
    openDbs.push(db);
    await db.open();

    // Persist 2 session entries: head anthropic (displayed: true, 2 coalesced tasks) + queued openai (displayed: false, 1 task).
    await configStore.upsertPendingConfirmation({
      requestId: 'req-ant-sw',
      taskId: 'task-ant-1',
      taskIds: ['task-ant-1', 'task-ant-2'],
      toolName: 'ai_consent',
      title: 'Allow sending data to Anthropic?',
      detail: 'Allow Anthropic',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'anthropic',
      queueOrder: 1,
      displayed: true
    });
    await configStore.upsertPendingConfirmation({
      requestId: 'req-oai-sw',
      taskId: 'task-oai-1',
      taskIds: ['task-oai-1'],
      toolName: 'ai_consent',
      title: 'Allow sending data to OpenAI?',
      detail: 'Allow OpenAI',
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'consent',
      providerId: 'openai',
      queueOrder: 2,
      displayed: false
    });

    const makeWaitingTask = (id: string, providerId: 'anthropic' | 'openai', pendingRequestId: string): StoredTaskRecord => ({
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status: 'waiting_user_action',
      phase: 'waiting_consent',
      statusText: 'Waiting for consent…',
      pendingRequestId,
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id,
        taskId: id,
        prompt: `Prompt for ${id}`,
        status: 'running',
        origin: 'typed',
        providerId,
        modelId: providerId === 'anthropic' ? 'claude-sonnet-4-5' : 'gpt-4o',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    });

    await db.putRecord('tasks', makeWaitingTask('task-ant-1', 'anthropic', 'req-ant-sw'));
    await db.putRecord('tasks', makeWaitingTask('task-ant-2', 'anthropic', 'req-ant-sw'));
    await db.putRecord('tasks', makeWaitingTask('task-oai-1', 'openai', 'req-oai-sw'));

    const broadcasts: BroadcastEvent[] = [];
    const restartedService = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'text_delta', text: 'Resumed successfully!' };
        yield { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        broadcasts.push(evt);
      }
    });

    await restartedService.initialize();

    // ALL 3 tasks (including queued non-head task-oai-1!) remain waiting_user_action after SW restart.
    expect((await restartedService.getTask('task-ant-1'))?.status).toBe('waiting_user_action');
    expect((await restartedService.getTask('task-ant-2'))?.status).toBe('waiting_user_action');
    expect((await restartedService.getTask('task-oai-1'))?.status).toBe('waiting_user_action');

    // Resolving Anthropic resumes BOTH coalesced Anthropic tasks and promotes OpenAI (broadcasting consentRequested)!
    const antOutcome = await restartedService.resolveConsent({ providerId: 'anthropic', decision: 'allowed' });
    expect(antOutcome.ok).toBe(true);
    expect(antOutcome.taskIds.sort()).toEqual(['task-ant-1', 'task-ant-2']);
    await restartedService.waitForIdle();

    expect((await restartedService.getTask('task-ant-1'))?.status).toBe('completed');
    expect((await restartedService.getTask('task-ant-2'))?.status).toBe('completed');
    expect(broadcasts.some(b => b.action === 'consentRequested' && b.request.providerId === 'openai')).toBe(true);

    // Resolving OpenAI -> declined cancels task-oai-1 and clears session storage.
    await restartedService.resolveConsent({ providerId: 'openai', decision: 'declined' });
    await restartedService.waitForIdle();
    expect((await restartedService.getTask('task-oai-1'))?.status).toBe('cancelled');
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
  });

  it('falls back to ThreadShape forumSiteUrl for Saved Answers attribution when runtime context is absent', async () => {
    const { service, toolRegistry } = await setupHarness(async function* (req) {
      const hasToolMsg = req.messages.some(m => m.role === 'tool');
      if (!hasToolMsg) {
        yield { type: 'tool_call', call: { id: 'rt-1', name: 'read_topic', arguments: { topic_id: '55' } } };
        yield { type: 'done' };
        return;
      }
      yield { type: 'text_delta', text: 'Detailed summary of the discussion. '.repeat(8) };
      yield { type: 'done' };
    });

    const { buildToolDefinition } = await import('@/shared/tools/tool-definitions');
    toolRegistry.register({
      name: 'read_topic',
      group: 'forum',
      surface: 'text',
      definition: buildToolDefinition({
        name: 'read_topic',
        description: 'Read topic',
        parameters: [{ name: 'topic_id', type: 'string', description: 'ID' }]
      }),
      execute: async () => ({
        content: 'Forum thread body',
        summary: 'Read topic 55',
        shape: {
          kind: 'thread',
          thread: {
            siteId: 'discourse',
            id: '55',
            title: 'Release Notes',
            url: 'https://community.example.org/t/release-notes/55',
            posts: [],
            totalPosts: 5,
            page: 1,
            hasMore: false
          }
        }
      })
    });

    await service.startTask({
      prompt: 'Read release notes',
      conversationId: 'conv-forum-fallback',
      pageContext: { url: '', title: '', host: '', kind: 'ordinaryPage' }
    });
    await service.waitForIdle();

    const saved = await service.listSavedAnswers();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.host).toBe('community.example.org');
    expect(saved[0]?.siteUrl).toBe('https://community.example.org');
    expect(saved[0]?.sources).toEqual([{ title: 'Release Notes', url: 'https://community.example.org/t/release-notes/55', cited: false }]);
  });

  it('evicts pruned terminal tasks from JobQueue in-memory Map as well as IndexedDB when exceeding MAX_STORED_TASKS', async () => {
    const { service, db } = await setupHarness(async function* () {
      yield { type: 'text_delta', text: 'ok' };
      yield { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } };
    });

    // Seed 100 older completed tasks directly into IDB before initialize() so JobQueue loads them into memory.
    for (let i = 1; i <= 100; i += 1) {
      const id = `seed-task-${String(i).padStart(3, '0')}`;
      const seeded: StoredTaskRecord = {
        id,
        conversationId: `conv-${id}`,
        resourceKey: `conversation:conv-${id}`,
        status: 'completed',
        phase: 'completed',
        statusText: 'Completed',
        limits: {
          browserAgentMaxSteps: 30,
          browserAgentTruncationLimit: 20_000,
          agentMaxTopicReads: 8,
          agentReadLimit: 30_000,
          forumContextLimit: 30_000,
          summaryBatchLimit: 55_000,
          agentMode: 'ask' as const,
          agentSaveScriptsWithoutAsking: false,
          agentShareCookieValues: false,
          agentPageToolsEnabled: true,
          developerMode: false
        },
        summary: {
          id,
          taskId: id,
          prompt: `Seed ${i}`,
          status: 'completed',
          origin: 'typed',
          stepCount: 0,
          usage: { inputTokens: 1, outputTokens: 1 },
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z'
        },
        steps: [],
        cookiesScrubbed: true,
        touchedHosts: [],
        createdAt: i * 100,
        updatedAt: i * 100,
        startedAt: i * 100,
        completedAt: i * 100
      };
      await db.putRecord('tasks', seeded);
    }

    await service.initialize();
    expect(await service.getTask('seed-task-001')).toBeDefined();
    expect(await service.getTask('seed-task-002')).toBeDefined();

    // Running 2 new tasks brings total to 102 -> pruneStoredTasks deletes seed-task-001 and seed-task-002 from BOTH IDB and JobQueue!
    await service.startTask({ prompt: 'New task 1', conversationId: 'conv-new-1' });
    await service.waitForIdle();
    await service.startTask({ prompt: 'New task 2', conversationId: 'conv-new-2' });
    await service.waitForIdle();

    expect(await service.getTask('seed-task-001')).toBeUndefined();
    expect(await service.getTask('seed-task-002')).toBeUndefined();
    expect(await service.getTask('seed-task-003')).toBeDefined();
    expect(await db.getRecord('tasks', 'seed-task-001')).toBeUndefined();
    expect(await db.getRecord('tasks', 'seed-task-002')).toBeUndefined();
  });

  it('cleans up chrome.storage.session, writes stopped audit, and promotes next queued provider when stopping parked tasks after SW restart (Probe 2E)', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('anthropic', { apiKey: 'sk-ant-stop-sw-1234567890' });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-oai-stop-sw-1234567890' });

    const dbName = `wukong_sw_stop_${crypto.randomUUID()}`;
    const db = new WukongDatabase({ dbName });
    openDbs.push(db);
    await db.open();

    // Seed parked session state: anthropic (displayed: true, 2 coalesced tasks), openai (displayed: false, 1 task), and a parked confirmation.
    await configStore.upsertPendingConfirmation({
      requestId: 'req-ant-head',
      taskId: 'task-ant-1',
      taskIds: ['task-ant-1', 'task-ant-2'],
      toolName: 'ai_consent',
      title: 'Allow sending data to Anthropic?',
      detail: 'Allow Anthropic',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'anthropic',
      queueOrder: 1,
      displayed: true
    });
    await configStore.upsertPendingConfirmation({
      requestId: 'req-oai-next',
      taskId: 'task-oai-1',
      taskIds: ['task-oai-1'],
      toolName: 'ai_consent',
      title: 'Allow sending data to OpenAI?',
      detail: 'Allow OpenAI',
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'consent',
      providerId: 'openai',
      queueOrder: 2,
      displayed: false
    });
    await configStore.upsertPendingConfirmation({
      requestId: 'req-confirm-parked',
      taskId: 'task-confirm-1',
      toolName: 'notify',
      title: 'Send notification?',
      detail: 'Hello',
      createdAt: '2026-12-01T00:00:03.000Z',
      entryType: 'confirmation',
      kind: 'notify'
    });

    const makeParkedTask = (id: string, providerId: 'anthropic' | 'openai', pendingRequestId: string, phase: string): StoredTaskRecord => ({
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status: 'waiting_user_action',
      phase,
      statusText: 'Waiting…',
      pendingRequestId,
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id,
        taskId: id,
        prompt: `Prompt ${id}`,
        status: 'running',
        origin: 'typed',
        providerId,
        modelId: providerId === 'anthropic' ? 'claude-sonnet-4-5' : 'gpt-4o',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    });

    await db.putRecord('tasks', makeParkedTask('task-ant-1', 'anthropic', 'req-ant-head', 'waiting_consent'));
    await db.putRecord('tasks', makeParkedTask('task-ant-2', 'anthropic', 'req-ant-head', 'waiting_consent'));
    await db.putRecord('tasks', makeParkedTask('task-oai-1', 'openai', 'req-oai-next', 'waiting_consent'));
    await db.putRecord('tasks', makeParkedTask('task-confirm-1', 'openai', 'req-confirm-parked', 'waiting_confirmation'));

    const broadcasts: BroadcastEvent[] = [];
    const restarted = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'text_delta', text: 'Completed after promotion!' };
        yield { type: 'done', usage: { inputTokens: 3, outputTokens: 3 } };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        broadcasts.push(evt);
      }
    });

    await restarted.initialize();

    // 1. Stopping a parked confirmation deletes its session entry and records a stopped audit entry.
    expect(await restarted.stopTask('task-confirm-1')).toBe(true);
    expect((await restarted.getTask('task-confirm-1'))?.status).toBe('cancelled');
    expect((await restarted.getTask('task-confirm-1'))?.pendingRequestId).toBeUndefined();
    expect((await configStore.getPendingConfirmations())['req-confirm-parked']).toBeUndefined();

    // 2. Stopping 1 of 2 coalesced parked Anthropic tasks trims taskIds without promoting OpenAI yet.
    expect(await restarted.stopTask('task-ant-1')).toBe(true);
    expect((await restarted.getTask('task-ant-1'))?.status).toBe('cancelled');
    expect((await configStore.getPendingConfirmations())['req-ant-head']?.taskIds).toEqual(['task-ant-2']);
    expect(broadcasts.filter(b => b.action === 'consentRequested')).toHaveLength(0);

    // 3. cancelTasksForProvider('anthropic') stops task-ant-2, deletes anthropic from session, and promotes openai!
    expect(await restarted.cancelTasksForProvider('anthropic')).toBe(1);
    expect((await restarted.getTask('task-ant-2'))?.status).toBe('cancelled');
    expect((await restarted.getTask('task-oai-1'))?.status).toBe('waiting_user_action');

    const pendingAfterStop = Object.values(await configStore.getPendingConfirmations());
    expect(pendingAfterStop.map(p => p.providerId)).toEqual(['openai']);
    expect(pendingAfterStop[0]?.displayed).toBe(true);

    const promotedBroadcasts = broadcasts.filter(b => b.action === 'consentRequested');
    expect(promotedBroadcasts).toHaveLength(1);
    expect(promotedBroadcasts[0]?.action === 'consentRequested' && promotedBroadcasts[0].request.providerId).toBe('openai');

    // Audit log recorded stopped confirm entries for all 3 cancelled parked tasks.
    const audits = await db.getAllRecords('auditLog');
    expect(audits.some(a => a.kind === 'confirm' && a.answer === 'stopped' && a.taskId === 'task-confirm-1' && a.tool === 'notify')).toBe(
      true
    );
    expect(audits.some(a => a.kind === 'confirm' && a.answer === 'stopped' && a.taskId === 'task-ant-1' && a.tool === 'ai_consent')).toBe(
      true
    );
    expect(audits.some(a => a.kind === 'confirm' && a.answer === 'stopped' && a.taskId === 'task-ant-2' && a.tool === 'ai_consent')).toBe(
      true
    );

    // 4. Resolving promoted OpenAI completes task-oai-1 and empties session storage.
    await restarted.resolveConsent({ providerId: 'openai', decision: 'allowed' });
    await restarted.waitForIdle();
    expect((await restarted.getTask('task-oai-1'))?.status).toBe('completed');
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
  });

  it('hydrates existing session consent queueOrder and displayed state after SW restart so new providers preserve strict cross-provider FIFO (Probe 2F)', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('anthropic', { apiKey: 'sk-ant-fifo-sw-1234567890' });
    await configStore.setProviderSecret('gemini', { apiKey: 'AIzaSyFakeGeminiFifoSw1234567890' });

    const dbName = `wukong_sw_fifo_${crypto.randomUUID()}`;
    const db = new WukongDatabase({ dbName });
    openDbs.push(db);
    await db.open();

    // Pre-existing parked Anthropic consent prompt (queueOrder: 1, displayed: true).
    await configStore.upsertPendingConfirmation({
      requestId: 'req-ant-fifo',
      taskId: 'task-ant-fifo',
      taskIds: ['task-ant-fifo'],
      toolName: 'ai_consent',
      title: 'Allow sending data to Anthropic?',
      detail: 'Allow Anthropic',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'anthropic',
      queueOrder: 1,
      displayed: true
    });

    const parkedAnthropic: StoredTaskRecord = {
      id: 'task-ant-fifo',
      conversationId: 'conv-ant-fifo',
      resourceKey: 'conversation:conv-ant-fifo',
      status: 'waiting_user_action',
      phase: 'waiting_consent',
      statusText: 'Waiting for Anthropic…',
      pendingRequestId: 'req-ant-fifo',
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id: 'task-ant-fifo',
        taskId: 'task-ant-fifo',
        prompt: 'Anthropic prompt',
        status: 'running',
        origin: 'typed',
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    };
    await db.putRecord('tasks', parkedAnthropic);

    const { ProviderRegistry: RealProviderRegistry } = await import('@/services/ai/provider-registry');
    const providers = new RealProviderRegistry({
      configStore,
      fetchImpl: async url => {
        const target = String(url);
        if (target.includes('anthropic')) {
          return new Response(
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Anthropic done."}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } }
          );
        }
        return new Response('data: {"candidates":[{"content":{"parts":[{"text":"Gemini done."}]}}]}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        });
      }
    });

    const broadcasts: BroadcastEvent[] = [];
    const restarted = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers,
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        broadcasts.push(evt);
      }
    });

    await restarted.initialize();

    // Start a NEW task targeting undecided Gemini while Anthropic is already displayed from before SW restart.
    const gemTask = await restarted.startTask({
      prompt: 'Ask Gemini',
      conversationId: 'conv-gem-fifo',
      providerId: 'gemini',
      modelId: 'gemini-2.5-flash'
    });

    for (let i = 0; i < 40; i += 1) {
      if ((await restarted.getTask(gemTask.id))?.status === 'waiting_user_action') {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }

    expect((await restarted.getTask(gemTask.id))?.status).toBe('waiting_user_action');

    const pending = await restarted.listPendingConfirmations();
    expect(pending.map(p => ({ p: p.providerId, order: p.queueOrder, displayed: p.displayed }))).toEqual([
      { p: 'anthropic', order: 1, displayed: true },
      { p: 'gemini', order: 2, displayed: false }
    ]);
    expect(pending.filter(p => p.displayed === true)).toHaveLength(1);
    expect(broadcasts.filter(b => b.action === 'consentRequested')).toHaveLength(0);

    // Resolving Anthropic promotes Gemini (broadcasting consentRequested once) and completes task-ant-fifo.
    await restarted.resolveConsent({ providerId: 'anthropic', decision: 'allowed' });
    for (let i = 0; i < 40; i += 1) {
      if ((await restarted.getTask('task-ant-fifo'))?.status === 'completed') {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect((await restarted.getTask('task-ant-fifo'))?.status).toBe('completed');
    expect(broadcasts.filter(b => b.action === 'consentRequested')).toHaveLength(1);
    const promotedReq = broadcasts.find(b => b.action === 'consentRequested');
    expect(promotedReq?.action === 'consentRequested' && promotedReq.request.providerId).toBe('gemini');

    // Resolving Gemini wakes the waiting in-memory Gemini task and completes it cleanly.
    await restarted.resolveConsent({ providerId: 'gemini', decision: 'allowed' });
    await restarted.waitForIdle();
    expect((await restarted.getTask(gemTask.id))?.status).toBe('completed');
    expect((await restarted.getTask(gemTask.id))?.summary.answer).toContain('Gemini done.');
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
  });

  it('resumes task status back to running and clears pendingRequestId when broadcast() throws during askConfirmation (Probe 3E)', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-oai-bcast-throw-1234567890' });
    await configStore.setProviderConsent('openai', 'allowed');
    await configStore.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });

    const dbName = `wukong_bcast_resume_${crypto.randomUUID()}`;
    const db = new WukongDatabase({ dbName });
    openDbs.push(db);
    await db.open();

    const { buildToolDefinition } = await import('@/shared/tools/tool-definitions');
    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: 'notify',
      group: 'capabilities',
      surface: 'text',
      ownsWriteConfirmation: true,
      definition: buildToolDefinition({
        name: 'notify',
        description: 'Send notification',
        parameters: [{ name: 'title', type: 'string', description: 'Title' }],
        required: ['title']
      }),
      execute: async (args, ctx) => {
        const ok = await ctx.askConfirmation({
          kind: 'notify',
          toolName: 'notify',
          title: `Notify ${String(args.title)}?`,
          detail: 'Test'
        });
        return { content: ok ? 'Sent' : 'Declined', summary: ok ? 'Sent' : 'Declined' };
      }
    });

    let turn = 0;
    let taskIdRef = '';
    let observedStatusOnTurn2: string | undefined;
    let observedPendingReqOnTurn2: string | undefined;
    let sessionPendingCountOnTurn2 = -1;

    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        turn += 1;
        if (turn === 1) {
          yield { type: 'tool_call', call: { id: 'n1', name: 'notify', arguments: { title: 'Hi' } } };
          yield { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } };
          return;
        }
        const current = await service.getTask(taskIdRef);
        observedStatusOnTurn2 = current?.status;
        observedPendingReqOnTurn2 = current?.pendingRequestId;
        sessionPendingCountOnTurn2 = Object.keys(await configStore.getPendingConfirmations()).length;
        yield { type: 'text_delta', text: 'Recovered from broadcast failure.' };
        yield { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } };
      }),
      sites: createSiteRegistry(),
      toolRegistry,
      broadcast: async evt => {
        if (evt.action === 'confirmationRequested') {
          throw new Error('Extension context invalidated');
        }
      }
    });

    const started = await service.startTask({ prompt: 'Notify me', conversationId: 'conv-bcast-throw' });
    taskIdRef = started.id;
    await service.waitForIdle();

    expect(observedStatusOnTurn2).toBe('running');
    expect(observedPendingReqOnTurn2).toBeUndefined();
    expect(sessionPendingCountOnTurn2).toBe(0);
    expect((await service.getTask(started.id))?.status).toBe('completed');
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
  });

  it('handles concurrent Promise.all(stopTask) on coalesced and multi-provider parked consents without stale splice or session resurrection', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    const dbName = `wukong_concurrent_stop_${crypto.randomUUID()}`;
    const db = new WukongDatabase({ dbName });
    openDbs.push(db);
    await db.open();

    const makeParked = (id: string, providerId: 'anthropic' | 'openai' | 'gemini', pendingRequestId: string): StoredTaskRecord => ({
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status: 'waiting_user_action',
      phase: 'waiting_consent',
      statusText: 'Waiting…',
      pendingRequestId,
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id,
        taskId: id,
        prompt: `Prompt ${id}`,
        status: 'running',
        origin: 'typed',
        providerId,
        modelId: 'model-x',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    });

    // Scenario 1: [A (tA1, tA2), B (tB), C (tC)] -> concurrent Promise.all([stopTask(tA1), stopTask(tA2), stopTask(tB)])
    await configStore.upsertPendingConfirmation({
      requestId: 'req-a',
      taskId: 'tA1',
      taskIds: ['tA1', 'tA2'],
      toolName: 'ai_consent',
      title: 'Allow Anthropic?',
      detail: 'Anthropic',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'anthropic',
      queueOrder: 1,
      displayed: true
    });
    await configStore.upsertPendingConfirmation({
      requestId: 'req-b',
      taskId: 'tB',
      taskIds: ['tB'],
      toolName: 'ai_consent',
      title: 'Allow OpenAI?',
      detail: 'OpenAI',
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'consent',
      providerId: 'openai',
      queueOrder: 2,
      displayed: false
    });
    await configStore.upsertPendingConfirmation({
      requestId: 'req-c',
      taskId: 'tC',
      taskIds: ['tC'],
      toolName: 'ai_consent',
      title: 'Allow Gemini?',
      detail: 'Gemini',
      createdAt: '2026-12-01T00:00:03.000Z',
      entryType: 'consent',
      providerId: 'gemini',
      queueOrder: 3,
      displayed: false
    });

    await db.putRecord('tasks', makeParked('tA1', 'anthropic', 'req-a'));
    await db.putRecord('tasks', makeParked('tA2', 'anthropic', 'req-a'));
    await db.putRecord('tasks', makeParked('tB', 'openai', 'req-b'));
    await db.putRecord('tasks', makeParked('tC', 'gemini', 'req-c'));

    const broadcasts: BroadcastEvent[] = [];
    const restarted = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'text_delta', text: 'Gemini completed!' };
        yield { type: 'done', usage: { inputTokens: 2, outputTokens: 2 } };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        broadcasts.push(evt);
      }
    });

    await restarted.initialize();

    const results = await Promise.all([restarted.stopTask('tA1'), restarted.stopTask('tA2'), restarted.stopTask('tB')]);
    expect(results).toEqual([true, true, true]);

    // Provider A and B must BOTH be gone (never resurrected, never promoted B), leaving only C displayed!
    expect(restarted.interactionGate.getConsentQueueProviderIds()).toEqual(['gemini']);
    const remainingPending = await restarted.listPendingConfirmations();
    expect(remainingPending.map(p => ({ p: p.providerId, displayed: p.displayed, taskIds: p.taskIds }))).toEqual([
      { p: 'gemini', displayed: true, taskIds: ['tC'] }
    ]);

    const consentBroadcasts = broadcasts.filter(b => b.action === 'consentRequested');
    expect(consentBroadcasts).toHaveLength(1);
    expect(consentBroadcasts[0]?.action === 'consentRequested' && consentBroadcasts[0].request.providerId).toBe('gemini');

    await restarted.resolveConsent({ providerId: 'gemini', decision: 'allowed' });
    await restarted.waitForIdle();
    expect((await restarted.getTask('tC'))?.status).toBe('completed');
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
  });

  it('survives malformed chrome.storage.session entries, prototype keys, and Infinity queueOrder without crashing or poisoning consentSeq', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    const dbName = `wukong_malformed_session_${crypto.randomUUID()}`;
    const db = new WukongDatabase({ dbName });
    openDbs.push(db);
    await db.open();

    // Seed corrupt and adversarial session records directly into chrome.storage.session.
    await storage.session.set({
      [SESSION_KEYS.PENDING_CONFIRMATIONS]: {
        badNull: null,
        badPrimitive: 42,
        badUnknownProvider: {
          requestId: 'badUnknownProvider',
          entryType: 'consent',
          providerId: 'nonexistent-provider',
          taskId: 'task-unknown',
          taskIds: ['task-unknown'],
          toolName: 'ai_consent',
          title: 'Unknown',
          detail: 'Unknown',
          createdAt: '2026-12-01T00:00:00.000Z'
        },
        badProtoProvider: {
          requestId: 'badProtoProvider',
          entryType: 'consent',
          providerId: 'toString',
          taskId: 'task-proto',
          taskIds: ['task-proto'],
          toolName: 'ai_consent',
          title: 'Proto',
          detail: 'Proto',
          createdAt: '2026-12-01T00:00:00.000Z'
        },
        badObjTaskIds: {
          requestId: 'badObjTaskIds',
          entryType: 'consent',
          providerId: 'anthropic',
          taskId: 'task-ant-mal',
          taskIds: { length: 2 },
          toolName: 'ai_consent',
          title: 'Allow Anthropic?',
          detail: 'Anthropic',
          createdAt: '2026-12-01T00:00:01.000Z',
          queueOrder: Number.POSITIVE_INFINITY,
          displayed: true
        },
        badStringTaskIds: {
          requestId: 'badStringTaskIds',
          entryType: 'consent',
          providerId: 'openai',
          taskId: 'task-abc',
          taskIds: 'task-abc',
          toolName: 'ai_consent',
          title: 'Allow OpenAI?',
          detail: 'OpenAI',
          createdAt: '2026-12-01T00:00:02.000Z',
          queueOrder: Number.NaN,
          displayed: false
        },
        badNumConfirm: {
          requestId: 'badNumConfirm',
          entryType: 'confirmation',
          taskId: 'task-confirm-mal',
          taskIds: 123,
          toolName: 'notify',
          title: 'Notify?',
          detail: 'Body',
          createdAt: '2026-12-01T00:00:03.000Z'
        }
      }
    });

    const { InteractionGate } = await import('@/background/task-service');
    const audits: Array<{ kind: string; question?: string; answer?: string }> = [];
    const gate = new InteractionGate({
      configStore,
      broadcast: async () => {},
      recordAudit: async entry => {
        audits.push(entry);
      }
    });

    // Hydrate must not throw, must ignore corrupt entries, must not poison consentSeq with Infinity/NaN.
    await expect(gate.hydrateFromSession()).resolves.toBeUndefined();
    expect(gate.getConsentQueueProviderIds()).toEqual(['anthropic', 'openai']);

    // Prototype key lookup in resolveConfirmation must return handledInMemory: false without throwing.
    await expect(gate.resolveConfirmation('toString', true)).resolves.toEqual({ handledInMemory: false });

    // Cancelling unknown/proto/string/numeric entries must never throw or emit bogus "undefined?" audit.
    await expect(gate.cancelSessionPendingForTask('task-unknown', 'badUnknownProvider')).resolves.toBe(false);
    await expect(gate.cancelSessionPendingForTask('task-proto', 'badProtoProvider')).resolves.toBe(false);
    await expect(gate.cancelSessionPendingForTask('task-abc', 'badStringTaskIds')).resolves.toBe(true);
    await expect(gate.cancelSessionPendingForTask('task-confirm-mal', 'badNumConfirm')).resolves.toBe(true);
    expect(audits.some(a => a.question?.includes('undefined'))).toBe(false);
    expect((await configStore.getConsent()).providers).toEqual({});

    // Subsequent consent request must get a finite safe integer queueOrder (NOT Infinity!).
    const ac = new AbortController();
    const pendingConsent = gate.requestConsent(
      'task-gem-fresh',
      { requestId: 'req-gem-fresh', providerId: 'gemini' },
      {
        signal: ac.signal,
        suspendTask: async () => {},
        resumeTask: async () => {}
      }
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    const storedAfter = await configStore.getPendingConfirmations();
    const gemEntry = storedAfter['req-gem-fresh'];
    expect(gemEntry).toBeDefined();
    expect(Number.isSafeInteger(gemEntry?.queueOrder)).toBe(true);
    expect(gemEntry?.queueOrder).toBeLessThan(Number.MAX_SAFE_INTEGER);
    ac.abort();
    await expect(pendingConsent).rejects.toThrow();

    // TaskService.initialize() with a null session entry must also succeed cleanly.
    await storage.session.set({ [SESSION_KEYS.PENDING_CONFIRMATIONS]: { brokenNull: null } });
    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async () => {}
    });
    await expect(service.initialize()).resolves.toBeUndefined();
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
  });

  it('redacts patterned and non-patterned custom API keys from InteractionGate session storage, broadcasts, and confirm audit entries', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    const patternKey = 'sk-ant-api03-SECRETLEAKTEST1234567890';
    const customKey = 'custom-proxy-token-XYZ987654321';
    await configStore.setProviderSecret('anthropic', { apiKey: patternKey });
    await configStore.setProviderSecret('openai', { apiKey: customKey });

    const { InteractionGate } = await import('@/background/task-service');
    const broadcasts: BroadcastEvent[] = [];
    const audits: unknown[] = [];
    const gate = new InteractionGate({
      configStore,
      broadcast: async evt => {
        broadcasts.push(evt);
      },
      recordAudit: async entry => {
        audits.push(entry);
      }
    });

    // 1. askConfirmation with patterned + custom keys across all text & URL fields.
    const acConfirm = new AbortController();
    const confirmPromise = gate.askConfirmation(
      'task-sec-confirm',
      {
        kind: 'write',
        toolName: 'http_request',
        title: `Post using ${patternKey} and ${customKey}`,
        detail: `Headers: ${patternKey} / ${customKey}`,
        pageUrl: `https://site.example.com/?key=${customKey}&p=${patternKey}`,
        targetUrl: `https://api.example.com/v1?token=${customKey}`,
        argumentsPreview: JSON.stringify({ auth: customKey, backup: patternKey })
      },
      {
        signal: acConfirm.signal,
        suspendTask: async () => {},
        resumeTask: async () => {}
      }
    );

    await new Promise(resolve => setTimeout(resolve, 10));
    const confirmSessionJson = JSON.stringify(await configStore.getPendingConfirmations());
    expect(confirmSessionJson).not.toContain(patternKey);
    expect(confirmSessionJson).not.toContain(customKey);

    acConfirm.abort();
    await expect(confirmPromise).rejects.toThrow();

    // 2. requestConsent with patterned + custom keys in baseUrl and reason.
    const acConsent1 = new AbortController();
    const acConsent2 = new AbortController();
    const consentP1 = gate.requestConsent(
      'task-sec-consent-1',
      {
        requestId: 'req-sec-consent',
        providerId: 'anthropic',
        baseUrl: `https://proxy.example.com/${customKey}?api_key=${patternKey}`,
        reason: `Proxy call with ${customKey} and ${patternKey}`
      },
      {
        signal: acConsent1.signal,
        suspendTask: async () => {},
        resumeTask: async () => {}
      }
    );
    const consentP2 = gate.requestConsent(
      'task-sec-consent-2',
      {
        requestId: 'req-sec-consent-2',
        providerId: 'anthropic',
        baseUrl: `https://proxy.example.com/${customKey}`,
        reason: `Second with ${customKey}`
      },
      {
        signal: acConsent2.signal,
        suspendTask: async () => {},
        resumeTask: async () => {}
      }
    );

    await new Promise(resolve => setTimeout(resolve, 10));
    const consentSessionJson = JSON.stringify(await configStore.getPendingConfirmations());
    expect(consentSessionJson).not.toContain(patternKey);
    expect(consentSessionJson).not.toContain(customKey);

    // Resolve consent and verify broadcasts + auditLog contain zero raw secrets.
    await gate.resolveConsent({ providerId: 'anthropic', decision: 'declined' });
    expect(await consentP1).toBe('declined');
    expect(await consentP2).toBe('declined');

    // 3. Parked session consent cancel + resolveConfirmation recovery path must also scrub custom secrets.
    await configStore.upsertPendingConfirmation({
      requestId: 'req-parked-sec',
      taskId: 'task-parked-1',
      taskIds: ['task-parked-1', 'task-parked-2'],
      toolName: 'ai_consent',
      title: `Allow sending with ${customKey}?`,
      detail: `Detail ${customKey} ${patternKey}`,
      baseUrl: `https://proxy.example.com/${customKey}`,
      reason: `Reason ${customKey} ${patternKey}`,
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'openai',
      queueOrder: 10,
      displayed: true
    });
    const freshGate = new InteractionGate({
      configStore,
      broadcast: async evt => {
        broadcasts.push(evt);
      },
      recordAudit: async entry => {
        audits.push(entry);
      }
    });
    await freshGate.cancelSessionPendingForTask('task-parked-1', 'req-parked-sec');
    const afterTrimJson = JSON.stringify(await configStore.getPendingConfirmations());
    expect(afterTrimJson).not.toContain(patternKey);
    expect(afterTrimJson).not.toContain(customKey);

    const allBroadcastsJson = JSON.stringify(broadcasts);
    const allAuditsJson = JSON.stringify(audits);
    expect(allBroadcastsJson).not.toContain(patternKey);
    expect(allBroadcastsJson).not.toContain(customKey);
    expect(allAuditsJson).not.toContain(patternKey);
    expect(allAuditsJson).not.toContain(customKey);
  });

  it('prunes ghost session consent & confirmation entries on SW restart and promotes surviving or new providers (Probe 2G)', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('gemini', { apiKey: 'AIzaSyProbe2GGeminiKey1234567890' });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-oai-probe2g-1234567890' });

    const dbName = `wukong_probe_2g_${crypto.randomUUID()}`;
    const db = new WukongDatabase({ dbName });
    openDbs.push(db);
    await db.open();

    // Case A: SW crashed after cancelling task-ghost-ant in IDB, leaving ghost anthropic (displayed: true) + ghost confirmation in session.
    const ghostCancelledTask: StoredTaskRecord = {
      id: 'task-ghost-ant',
      conversationId: 'conv-ghost-ant',
      resourceKey: 'conversation:conv-ghost-ant',
      status: 'cancelled',
      phase: 'cancelled',
      statusText: 'Stopped by user.',
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id: 'task-ghost-ant',
        taskId: 'task-ghost-ant',
        prompt: 'Ghost prompt',
        status: 'stopped',
        origin: 'typed',
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 1_000
    };
    await db.putRecord('tasks', ghostCancelledTask);

    await configStore.upsertPendingConfirmation({
      requestId: 'req-ghost-ant',
      taskId: 'task-ghost-ant',
      taskIds: ['task-ghost-ant'],
      toolName: 'ai_consent',
      title: 'Allow sending data to Anthropic?',
      detail: 'Allow Anthropic',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'anthropic',
      queueOrder: 1,
      displayed: true
    });
    await configStore.upsertPendingConfirmation({
      requestId: 'req-ghost-confirm',
      taskId: 'task-missing-confirm',
      toolName: 'notify',
      title: 'Ghost notify',
      detail: 'Ghost',
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'confirmation',
      kind: 'notify'
    });

    const { ProviderRegistry: RealProviderRegistry } = await import('@/services/ai/provider-registry');
    const providers = new RealProviderRegistry({
      configStore,
      fetchImpl: async () =>
        new Response('data: {"candidates":[{"content":{"parts":[{"text":"Gemini unblocked!"}]}}]}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        })
    });

    const broadcastsA: BroadcastEvent[] = [];
    const restartedA = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers,
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        broadcastsA.push(evt);
      }
    });

    await restartedA.initialize();
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
    expect(restartedA.interactionGate.getConsentQueueProviderIds()).toEqual([]);

    // Starting a new Gemini task must immediately broadcast consentRequested (never wedged behind ghost anthropic!).
    const gemTask = await restartedA.startTask({
      prompt: 'Ask Gemini',
      conversationId: 'conv-gem-2g',
      providerId: 'gemini',
      modelId: 'gemini-2.5-flash'
    });
    for (let i = 0; i < 40; i += 1) {
      if (
        (await restartedA.getTask(gemTask.id))?.status === 'waiting_user_action'
        && broadcastsA.some(b => b.action === 'consentRequested' && b.request.providerId === 'gemini')
      ) {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const gemPending = await restartedA.listPendingConfirmations();
    expect(gemPending.map(p => ({ p: p.providerId, displayed: p.displayed }))).toEqual([{ p: 'gemini', displayed: true }]);
    expect(broadcastsA.filter(b => b.action === 'consentRequested' && b.request.providerId === 'gemini')).toHaveLength(1);
    await restartedA.resolveConsent({ providerId: 'gemini', decision: 'allowed' });
    await restartedA.waitForIdle();
    expect((await restartedA.getTask(gemTask.id))?.status).toBe('completed');

    // Case B: Ghost anthropic (displayed: true) sits ahead of a LIVE parked openai (displayed: false) -> initialize promotes openai!
    const liveOpenaiTask: StoredTaskRecord = {
      ...ghostCancelledTask,
      id: 'task-live-oai-2g',
      conversationId: 'conv-live-oai-2g',
      resourceKey: 'conversation:conv-live-oai-2g',
      status: 'waiting_user_action',
      phase: 'waiting_consent',
      pendingRequestId: 'req-live-oai-2g',
      summary: {
        ...ghostCancelledTask.summary,
        id: 'task-live-oai-2g',
        taskId: 'task-live-oai-2g',
        status: 'running',
        providerId: 'openai',
        modelId: 'gpt-4o'
      }
    };
    await db.putRecord('tasks', liveOpenaiTask);
    await configStore.upsertPendingConfirmation({
      requestId: 'req-ghost-ant-b',
      taskId: 'task-ghost-ant',
      taskIds: ['task-ghost-ant'],
      toolName: 'ai_consent',
      title: 'Allow Anthropic?',
      detail: 'Ghost',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'anthropic',
      queueOrder: 1,
      displayed: true
    });
    await configStore.upsertPendingConfirmation({
      requestId: 'req-live-oai-2g',
      taskId: 'task-live-oai-2g',
      taskIds: ['task-live-oai-2g'],
      toolName: 'ai_consent',
      title: 'Allow OpenAI?',
      detail: 'OpenAI',
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'consent',
      providerId: 'openai',
      queueOrder: 2,
      displayed: false
    });

    const broadcastsB: BroadcastEvent[] = [];
    const restartedB = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        broadcastsB.push(evt);
      }
    });
    await restartedB.initialize();
    const pendingB = await restartedB.listPendingConfirmations();
    expect(pendingB.map(p => ({ p: p.providerId, displayed: p.displayed }))).toEqual([{ p: 'openai', displayed: true }]);
    expect(broadcastsB.filter(b => b.action === 'consentRequested' && b.request.providerId === 'openai')).toHaveLength(1);
  });

  it('still resumes approved parked task and keeps session displayed consistent when promoting next consent throws in resolveConsent (Probe 3F)', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    const dbName = `wukong_probe_3f_${crypto.randomUUID()}`;
    const db = new WukongDatabase({ dbName });
    openDbs.push(db);
    await db.open();

    await configStore.upsertPendingConfirmation({
      requestId: 'req-ant-3f',
      taskId: 'task-ant-3f',
      taskIds: ['task-ant-3f'],
      toolName: 'ai_consent',
      title: 'Allow Anthropic?',
      detail: 'Anthropic',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'anthropic',
      queueOrder: 1,
      displayed: true
    });
    await configStore.upsertPendingConfirmation({
      requestId: 'req-oai-3f',
      taskId: 'task-oai-3f',
      taskIds: ['task-oai-3f'],
      toolName: 'ai_consent',
      title: 'Allow OpenAI?',
      detail: 'OpenAI',
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'consent',
      providerId: 'openai',
      queueOrder: 2,
      displayed: false
    });

    const makeParked = (id: string, providerId: 'anthropic' | 'openai', reqId: string): StoredTaskRecord => ({
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status: 'waiting_user_action',
      phase: 'waiting_consent',
      statusText: 'Waiting…',
      pendingRequestId: reqId,
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id,
        taskId: id,
        prompt: `Prompt ${id}`,
        status: 'running',
        origin: 'typed',
        providerId,
        modelId: providerId === 'anthropic' ? 'claude-sonnet-4-5' : 'gpt-4o',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    });

    await db.putRecord('tasks', makeParked('task-ant-3f', 'anthropic', 'req-ant-3f'));
    await db.putRecord('tasks', makeParked('task-oai-3f', 'openai', 'req-oai-3f'));

    const restarted = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'text_delta', text: 'Anthropic completed despite OpenAI broadcast error!' };
        yield { type: 'done', usage: { inputTokens: 4, outputTokens: 4 } };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        if (evt.action === 'consentRequested' && evt.request.providerId === 'openai') {
          throw new Error('Sidepanel momentarily disconnected');
        }
      }
    });

    await restarted.initialize();

    const outcome = await restarted.resolveConsent({ providerId: 'anthropic', decision: 'allowed' });
    expect(outcome.ok).toBe(true);
    expect(outcome.taskIds).toEqual(['task-ant-3f']);

    await restarted.waitForIdle();
    const antTask = await restarted.getTask('task-ant-3f');
    expect(antTask?.status).toBe('completed');
    expect(antTask?.pendingRequestId).toBeUndefined();

    // OpenAI remains queued and its session `displayed` flag is rolled back to false (synchronized with memory!).
    const remaining = await restarted.listPendingConfirmations();
    expect(remaining.map(p => ({ p: p.providerId, displayed: p.displayed }))).toEqual([{ p: 'openai', displayed: false }]);
  });

  it('retries head consent broadcast for coalesced Task 2 when Task 1 showHeadConsentIfNeeded() fails (Probe 3G)', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    const { InteractionGate } = await import('@/background/task-service');

    const bcastGate = Promise.withResolvers<void>();
    const bcast1Entered = Promise.withResolvers<void>();
    let bcastCalls = 0;
    const delivered: BroadcastEvent[] = [];

    const gate = new InteractionGate({
      configStore,
      broadcast: async evt => {
        if (evt.action === 'consentRequested') {
          bcastCalls += 1;
          if (bcastCalls === 1) {
            bcast1Entered.resolve();
            await bcastGate.promise;
            throw new Error('Transient broadcast error on Task 1');
          }
          delivered.push(evt);
        }
      },
      recordAudit: async () => {}
    });

    // Task 1 enters showHeadConsentIfNeeded() and pauses inside broadcast().
    const p1 = gate.requestConsent(
      'task-3g-1',
      { requestId: 'req-3g-ant', providerId: 'anthropic' },
      {
        signal: new AbortController().signal,
        suspendTask: async () => {},
        resumeTask: async () => {}
      }
    );
    await bcast1Entered.promise;

    // While Task 1's broadcast is in flight, Task 2 coalesces onto the same head item (displayed === true).
    const p2 = gate.requestConsent(
      'task-3g-2',
      { requestId: 'req-3g-ant-2', providerId: 'anthropic' },
      {
        signal: new AbortController().signal,
        suspendTask: async () => {},
        resumeTask: async () => {}
      }
    );
    await new Promise(resolve => setTimeout(resolve, 10));

    // Reject Task 1's broadcast -> Task 1 cleans up and retries showHeadConsentIfNeeded() for Task 2!
    bcastGate.resolve();
    await expect(p1).rejects.toThrow('Transient broadcast error on Task 1');

    expect(bcastCalls).toBe(2);
    expect(delivered).toHaveLength(1);
    const pending = Object.values(await configStore.getPendingConfirmations());
    expect(pending).toHaveLength(1);
    expect(pending[0]?.displayed).toBe(true);
    expect(pending[0]?.taskIds).toEqual(['task-3g-2']);

    // Resolving consent wakes Task 2 cleanly.
    await gate.resolveConsent({ providerId: 'anthropic', decision: 'allowed' });
    expect(await p2).toBe('allowed');
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
  });

  it('resumes task status and clears pendingRequestId when broadcast() throws on taskUpdated inside suspendTask (Probe 3H)', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-oai-probe3h-1234567890' });
    await configStore.setProviderConsent('openai', 'allowed');
    await configStore.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });

    const dbName = `wukong_probe_3h_${crypto.randomUUID()}`;
    const db = new WukongDatabase({ dbName });
    openDbs.push(db);
    await db.open();

    const { buildToolDefinition } = await import('@/shared/tools/tool-definitions');
    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: 'notify',
      group: 'capabilities',
      surface: 'text',
      ownsWriteConfirmation: true,
      definition: buildToolDefinition({
        name: 'notify',
        description: 'Send notification',
        parameters: [{ name: 'title', type: 'string', description: 'Title' }],
        required: ['title']
      }),
      execute: async (args, ctx) => {
        const ok = await ctx.askConfirmation({
          kind: 'notify',
          toolName: 'notify',
          title: `Notify ${String(args.title)}?`,
          detail: 'Test'
        });
        return { content: ok ? 'Sent' : 'Declined', summary: ok ? 'Sent' : 'Declined' };
      }
    });

    let turn = 0;
    let taskIdRef = '';
    let observedStatusOnTurn2: string | undefined;
    let observedPendingReqOnTurn2: string | undefined;
    let threwOnceOnSuspendTaskUpdated = false;

    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        turn += 1;
        if (turn === 1) {
          yield { type: 'tool_call', call: { id: 'n3h', name: 'notify', arguments: { title: 'Hi' } } };
          yield { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } };
          return;
        }
        const current = await service.getTask(taskIdRef);
        observedStatusOnTurn2 = current?.status;
        observedPendingReqOnTurn2 = current?.pendingRequestId;
        yield { type: 'text_delta', text: 'Recovered from suspendTask taskUpdated throw.' };
        yield { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } };
      }),
      sites: createSiteRegistry(),
      toolRegistry,
      broadcast: async evt => {
        if (evt.action === 'taskUpdated' && !threwOnceOnSuspendTaskUpdated && taskIdRef) {
          const current = await db.getRecord('tasks', taskIdRef);
          if ((current as StoredTaskRecord | undefined)?.status === 'waiting_user_action') {
            threwOnceOnSuspendTaskUpdated = true;
            throw new Error('Broadcast threw on suspend taskUpdated');
          }
        }
      }
    });

    const started = await service.startTask({ prompt: 'Notify me', conversationId: 'conv-probe-3h' });
    taskIdRef = started.id;
    await service.waitForIdle();

    expect(threwOnceOnSuspendTaskUpdated).toBe(true);
    expect(observedStatusOnTurn2).toBe('running');
    expect(observedPendingReqOnTurn2).toBeUndefined();
    expect((await service.getTask(started.id))?.status).toBe('completed');
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
  });

  it('never broadcasts or resurrects a concurrently cancelled 2-provider consent queue when consentQueue empties (m3a_rev_8)', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('anthropic', { apiKey: 'sk-ant-2prov-race-1234567890' });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-oai-2prov-race-1234567890' });

    const dbName = `wukong_two_provider_stop_${crypto.randomUUID()}`;
    const db = new WukongDatabase({ dbName });
    openDbs.push(db);
    await db.open();

    const makeParked = (id: string, providerId: 'anthropic' | 'openai', pendingRequestId: string): StoredTaskRecord => ({
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status: 'waiting_user_action',
      phase: 'waiting_consent',
      statusText: 'Waiting…',
      pendingRequestId,
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id,
        taskId: id,
        prompt: `Prompt ${id}`,
        status: 'running',
        origin: 'typed',
        providerId,
        modelId: providerId === 'anthropic' ? 'claude-sonnet-4-5' : 'gpt-4o',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    });

    // Scenario A: Exactly 2 providers [A (displayed: true), B (displayed: false)] (NO 3rd provider).
    // Delay audit writes and getSecrets() so tA finishes audit slightly before tB while req-b is still in session.
    await configStore.upsertPendingConfirmation({
      requestId: 'req-2p-a',
      taskId: 'tA',
      taskIds: ['tA'],
      toolName: 'ai_consent',
      title: 'Allow Anthropic?',
      detail: 'Anthropic',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'anthropic',
      queueOrder: 1,
      displayed: true
    });
    await configStore.upsertPendingConfirmation({
      requestId: 'req-2p-b',
      taskId: 'tB',
      taskIds: ['tB'],
      toolName: 'ai_consent',
      title: 'Allow OpenAI?',
      detail: 'OpenAI',
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'consent',
      providerId: 'openai',
      queueOrder: 2,
      displayed: false
    });
    await db.putRecord('tasks', makeParked('tA', 'anthropic', 'req-2p-a'));
    await db.putRecord('tasks', makeParked('tB', 'openai', 'req-2p-b'));

    const origPutRecord = db.putRecord.bind(db);
    const origGetSecrets = configStore.getSecrets.bind(configStore);
    const bothAuditsEntered = Promise.withResolvers<void>();
    let auditWrites = 0;

    db.putRecord = (async (storeName: Parameters<typeof origPutRecord>[0], value: Parameters<typeof origPutRecord>[1]) => {
      if (storeName === 'auditLog') {
        const entry = value as { taskId?: string };
        auditWrites += 1;
        if (auditWrites >= 2) {
          bothAuditsEntered.resolve();
        }
        await bothAuditsEntered.promise;
        // Let tA finish audit before tB removes req-2p-b from session.
        if (entry.taskId === 'tB') {
          await new Promise(resolve => setTimeout(resolve, 15));
        }
      }
      return origPutRecord(storeName, value);
    }) as typeof db.putRecord;

    configStore.getSecrets = async () => {
      await new Promise(resolve => setTimeout(resolve, 25));
      return origGetSecrets();
    };

    const broadcasts: BroadcastEvent[] = [];
    const restarted = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'text_delta', text: 'Anthropic completed.' };
        yield { type: 'done', usage: { inputTokens: 2, outputTokens: 2 } };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        broadcasts.push(evt);
      }
    });

    await restarted.initialize();

    const stopResults = await Promise.all([restarted.stopTask('tA'), restarted.stopTask('tB')]);
    expect(stopResults).toEqual([true, true]);

    expect(broadcasts.filter(b => b.action === 'consentRequested')).toHaveLength(0);
    expect(restarted.interactionGate.getConsentQueueProviderIds()).toEqual([]);
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
    expect((await restarted.getTask('tA'))?.status).toBe('cancelled');
    expect((await restarted.getTask('tA'))?.pendingRequestId).toBeUndefined();
    expect((await restarted.getTask('tB'))?.status).toBe('cancelled');
    expect((await restarted.getTask('tB'))?.pendingRequestId).toBeUndefined();

    // Restore spies for Scenario B: concurrent resolveConsent(A) + stopTask(tB) on a 2-provider queue.
    db.putRecord = origPutRecord;
    configStore.getSecrets = origGetSecrets;

    await configStore.upsertPendingConfirmation({
      requestId: 'req-2p-a2',
      taskId: 'tA2',
      taskIds: ['tA2'],
      toolName: 'ai_consent',
      title: 'Allow Anthropic?',
      detail: 'Anthropic',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'anthropic',
      queueOrder: 1,
      displayed: true
    });
    await configStore.upsertPendingConfirmation({
      requestId: 'req-2p-b2',
      taskId: 'tB2',
      taskIds: ['tB2'],
      toolName: 'ai_consent',
      title: 'Allow OpenAI?',
      detail: 'OpenAI',
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'consent',
      providerId: 'openai',
      queueOrder: 2,
      displayed: false
    });
    await db.putRecord('tasks', makeParked('tA2', 'anthropic', 'req-2p-a2'));
    await db.putRecord('tasks', makeParked('tB2', 'openai', 'req-2p-b2'));

    const bothAuditsBEntered = Promise.withResolvers<void>();
    let auditWritesB = 0;

    db.putRecord = (async (storeName: Parameters<typeof origPutRecord>[0], value: Parameters<typeof origPutRecord>[1]) => {
      if (storeName === 'auditLog') {
        const entry = value as { taskId?: string };
        auditWritesB += 1;
        if (auditWritesB >= 2) {
          bothAuditsBEntered.resolve();
        }
        await bothAuditsBEntered.promise;
        if (entry.taskId === 'tB2') {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      }
      return origPutRecord(storeName, value);
    }) as typeof db.putRecord;

    configStore.getSecrets = async () => {
      await new Promise(resolve => setTimeout(resolve, 25));
      return origGetSecrets();
    };

    const broadcastsB: BroadcastEvent[] = [];
    const restartedB = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'text_delta', text: 'Anthropic resolved cleanly.' };
        yield { type: 'done', usage: { inputTokens: 2, outputTokens: 2 } };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        broadcastsB.push(evt);
      }
    });

    await restartedB.initialize();
    const [resolvedA, stoppedB] = await Promise.all([
      restartedB.resolveConsent({ providerId: 'anthropic', decision: 'allowed' }),
      restartedB.stopTask('tB2')
    ]);
    await restartedB.waitForIdle();

    expect(resolvedA.ok).toBe(true);
    expect(stoppedB).toBe(true);
    expect(broadcastsB.filter(b => b.action === 'consentRequested')).toHaveLength(0);
    expect(restartedB.interactionGate.getConsentQueueProviderIds()).toEqual([]);
    expect(Object.keys(await configStore.getPendingConfirmations())).toHaveLength(0);
    expect((await restartedB.getTask('tA2'))?.status).toBe('completed');
    expect((await restartedB.getTask('tB2'))?.status).toBe('cancelled');
  });

  it('prunes cross-requestId ghost session entries in doInitialize Pass 2 when a task moved to a different pendingRequestId (Probe 2G-3)', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    const dbName = `wukong_probe_2g3_${crypto.randomUUID()}`;
    const db = new WukongDatabase({ dbName });
    openDbs.push(db);
    await db.open();

    const makeWaiting = (id: string, providerId: 'anthropic' | 'openai', pendingRequestId: string, phase: string): StoredTaskRecord => ({
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status: 'waiting_user_action',
      phase,
      statusText: 'Waiting…',
      pendingRequestId,
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id,
        taskId: id,
        prompt: `Prompt ${id}`,
        status: 'running',
        origin: 'typed',
        providerId,
        modelId: providerId === 'anthropic' ? 'claude-sonnet-4-5' : 'gpt-4o',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    });

    // task-1 already moved to req-confirm-2, leaving a stale ghost consent req-ant-stale behind.
    // task-2 is legitimately waiting on req-oai-live.
    await db.putRecord('tasks', makeWaiting('task-1', 'anthropic', 'req-confirm-2', 'waiting_confirmation'));
    await db.putRecord('tasks', makeWaiting('task-2', 'openai', 'req-oai-live', 'waiting_consent'));

    await configStore.upsertPendingConfirmation({
      requestId: 'req-ant-stale',
      taskId: 'task-1',
      taskIds: ['task-1'],
      toolName: 'ai_consent',
      title: 'Allow Anthropic?',
      detail: 'Stale',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'anthropic',
      queueOrder: 1,
      displayed: true
    });
    await configStore.upsertPendingConfirmation({
      requestId: 'req-confirm-2',
      taskId: 'task-1',
      toolName: 'notify',
      title: 'Notify?',
      detail: 'Active confirmation',
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'confirmation',
      kind: 'notify'
    });
    await configStore.upsertPendingConfirmation({
      requestId: 'req-oai-live',
      taskId: 'task-2',
      taskIds: ['task-2'],
      toolName: 'ai_consent',
      title: 'Allow OpenAI?',
      detail: 'Live queued consent',
      createdAt: '2026-12-01T00:00:03.000Z',
      entryType: 'consent',
      providerId: 'openai',
      queueOrder: 2,
      displayed: false
    });

    const broadcasts: BroadcastEvent[] = [];
    const restarted = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        broadcasts.push(evt);
      }
    });

    await restarted.initialize();

    expect(restarted.interactionGate.getConsentQueueProviderIds()).toEqual(['openai']);
    const pending = await configStore.getPendingConfirmations();
    expect(pending['req-ant-stale']).toBeUndefined();
    expect(pending['req-confirm-2']).toBeDefined();
    expect(pending['req-oai-live']?.displayed).toBe(true);
    expect(broadcasts.filter(b => b.action === 'consentRequested' && b.request.providerId === 'openai')).toHaveLength(1);
  });

  it('synchronously pre-detaches parked consents in stopTask so unbarriered resolveConsent+stopTask and jittered stopTask+stopTask never broadcast spurious consentRequested (Probes 2B & 2C)', async () => {
    const makeParked = (id: string, providerId: 'anthropic' | 'openai', pendingRequestId: string): StoredTaskRecord => ({
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status: 'waiting_user_action',
      phase: 'waiting_consent',
      statusText: 'Waiting for consent…',
      pendingRequestId,
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id,
        taskId: id,
        prompt: `Prompt ${id}`,
        status: 'running',
        origin: 'typed',
        providerId,
        modelId: providerId === 'anthropic' ? 'claude-sonnet-4-5' : 'gpt-4o',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    });

    // Probe 2B: Natural unbarriered Promise.all([resolveConsent('anthropic', 'allowed'), stopTask('tB')]) with ZERO delays.
    const storage2B = createFakeStorageHarness();
    const configStore2B = new ConfigStore({
      sync: storage2B.sync,
      local: storage2B.local,
      session: storage2B.session,
      onChanged: storage2B.onChanged,
      debounceMs: 0
    });
    await configStore2B.setProviderSecret('gemini', { apiKey: 'AIzaSyFakeGeminiKeyForProbe2B' });
    const db2B = new WukongDatabase({ dbName: `wukong_probe_2b_${crypto.randomUUID()}` });
    openDbs.push(db2B);
    await db2B.open();

    await configStore2B.upsertPendingConfirmation({
      requestId: 'req-2b-a',
      taskId: 'tA',
      taskIds: ['tA'],
      toolName: 'ai_consent',
      title: 'Allow Anthropic?',
      detail: 'Anthropic',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'anthropic',
      queueOrder: 1,
      displayed: true
    });
    await configStore2B.upsertPendingConfirmation({
      requestId: 'req-2b-b',
      taskId: 'tB',
      taskIds: ['tB'],
      toolName: 'ai_consent',
      title: 'Allow OpenAI?',
      detail: 'OpenAI',
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'consent',
      providerId: 'openai',
      queueOrder: 2,
      displayed: false
    });
    await db2B.putRecord('tasks', makeParked('tA', 'anthropic', 'req-2b-a'));
    await db2B.putRecord('tasks', makeParked('tB', 'openai', 'req-2b-b'));

    const { ProviderRegistry: RealProviderRegistry } = await import('@/services/ai/provider-registry');
    const providers2B = new RealProviderRegistry({
      configStore: configStore2B,
      fetchImpl: async url => {
        if (String(url).includes('anthropic')) {
          return new Response(
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Anthropic done"}}\n\ndata: {"type":"message_stop"}\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } }
          );
        }
        return new Response('data: {"candidates":[{"content":{"parts":[{"text":"Gemini fresh done"}]}}]}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        });
      }
    });
    await configStore2B.setProviderSecret('anthropic', { apiKey: 'sk-ant-fake-probe-2b-key' });

    const broadcasts2B: BroadcastEvent[] = [];
    const service2B = new TaskService({
      db: db2B,
      configStore: configStore2B,
      workspace: new WorkspaceStore({ db: db2B }),
      providers: providers2B,
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        broadcasts2B.push(evt);
      }
    });

    await service2B.initialize();
    const [resolved2B, stopped2B] = await Promise.all([
      service2B.resolveConsent({ providerId: 'anthropic', decision: 'allowed' }),
      service2B.stopTask('tB')
    ]);
    await service2B.waitForIdle();

    expect(resolved2B.ok).toBe(true);
    expect(stopped2B).toBe(true);
    expect(broadcasts2B.filter(b => b.action === 'consentRequested')).toEqual([]);
    expect(service2B.interactionGate.getConsentQueueProviderIds()).toEqual([]);
    expect(Object.keys(await configStore2B.getPendingConfirmations())).toEqual([]);
    expect((await service2B.getTask('tA'))?.status).toBe('completed');
    expect((await service2B.getTask('tB'))?.status).toBe('cancelled');

    // A 3rd fresh Gemini consent afterward must display once and complete cleanly.
    const gemTask = await service2B.startTask({
      prompt: 'Ask Gemini after 2B',
      conversationId: 'conv-gem-2b',
      providerId: 'gemini',
      modelId: 'gemini-2.5-flash'
    });
    for (let i = 0; i < 40; i += 1) {
      if (
        (await service2B.getTask(gemTask.id))?.status === 'waiting_user_action'
        && broadcasts2B.some(b => b.action === 'consentRequested' && b.request.providerId === 'gemini')
      ) {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(broadcasts2B.filter(b => b.action === 'consentRequested' && b.request.providerId === 'gemini')).toHaveLength(1);
    await service2B.resolveConsent({ providerId: 'gemini', decision: 'allowed' });
    await service2B.waitForIdle();
    expect((await service2B.getTask(gemTask.id))?.status).toBe('completed');

    // Probe 2C: Concurrent Promise.all([stopTask('tA'), stopTask('tB')]) with 15ms IPC jitter on tB's taskUpdated broadcast.
    const storage2C = createFakeStorageHarness();
    const configStore2C = new ConfigStore({
      sync: storage2C.sync,
      local: storage2C.local,
      session: storage2C.session,
      onChanged: storage2C.onChanged,
      debounceMs: 0
    });
    const db2C = new WukongDatabase({ dbName: `wukong_probe_2c_${crypto.randomUUID()}` });
    openDbs.push(db2C);
    await db2C.open();

    await configStore2C.upsertPendingConfirmation({
      requestId: 'req-2c-a',
      taskId: 'tA',
      taskIds: ['tA'],
      toolName: 'ai_consent',
      title: 'Allow Anthropic?',
      detail: 'Anthropic',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'anthropic',
      queueOrder: 1,
      displayed: true
    });
    await configStore2C.upsertPendingConfirmation({
      requestId: 'req-2c-b',
      taskId: 'tB',
      taskIds: ['tB'],
      toolName: 'ai_consent',
      title: 'Allow OpenAI?',
      detail: 'OpenAI',
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'consent',
      providerId: 'openai',
      queueOrder: 2,
      displayed: false
    });
    await db2C.putRecord('tasks', makeParked('tA', 'anthropic', 'req-2c-a'));
    await db2C.putRecord('tasks', makeParked('tB', 'openai', 'req-2c-b'));

    const broadcasts2C: BroadcastEvent[] = [];
    const service2C = new TaskService({
      db: db2C,
      configStore: configStore2C,
      workspace: new WorkspaceStore({ db: db2C }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        if (evt.action === 'taskUpdated' && evt.task.taskId === 'tB') {
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        broadcasts2C.push(evt);
      }
    });

    await service2C.initialize();
    const stops2C = await Promise.all([service2C.stopTask('tA'), service2C.stopTask('tB')]);
    expect(stops2C).toEqual([true, true]);
    expect(broadcasts2C.filter(b => b.action === 'consentRequested')).toEqual([]);
    expect(service2C.interactionGate.getConsentQueueProviderIds()).toEqual([]);
    expect(Object.keys(await configStore2C.getPendingConfirmations())).toEqual([]);
  });

  it('never falls through to stale raw session storage in resolveConsent when stopTask has already detached consentQueue (Probe 3A)', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    const db = new WukongDatabase({ dbName: `wukong_probe_3a_${crypto.randomUUID()}` });
    openDbs.push(db);
    await db.open();

    const makeParked = (id: string, providerId: 'anthropic' | 'openai', pendingRequestId: string): StoredTaskRecord => ({
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status: 'waiting_user_action',
      phase: 'waiting_consent',
      statusText: 'Waiting for consent…',
      pendingRequestId,
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id,
        taskId: id,
        prompt: `Prompt ${id}`,
        status: 'running',
        origin: 'typed',
        providerId,
        modelId: providerId === 'anthropic' ? 'claude-sonnet-4-5' : 'gpt-4o',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    });

    await configStore.upsertPendingConfirmation({
      requestId: 'req-3a-a',
      taskId: 'tA',
      taskIds: ['tA'],
      toolName: 'ai_consent',
      title: 'Allow Anthropic?',
      detail: 'Anthropic',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'anthropic',
      queueOrder: 1,
      displayed: true
    });
    await configStore.upsertPendingConfirmation({
      requestId: 'req-3a-b',
      taskId: 'tB',
      taskIds: ['tB'],
      toolName: 'ai_consent',
      title: 'Allow OpenAI?',
      detail: 'OpenAI',
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'consent',
      providerId: 'openai',
      queueOrder: 2,
      displayed: false
    });
    await db.putRecord('tasks', makeParked('tA', 'anthropic', 'req-3a-a'));
    await db.putRecord('tasks', makeParked('tB', 'openai', 'req-3a-b'));

    const auditEntered = Promise.withResolvers<void>();
    const releaseAudit = Promise.withResolvers<void>();
    const origPutRecord = db.putRecord.bind(db);
    db.putRecord = (async (storeName: Parameters<typeof origPutRecord>[0], value: Parameters<typeof origPutRecord>[1]) => {
      if (storeName === 'auditLog' && (value as { taskId?: string }).taskId === 'tB') {
        auditEntered.resolve();
        await releaseAudit.promise;
      }
      return origPutRecord(storeName, value);
    }) as typeof db.putRecord;

    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async () => {}
    });
    await service.initialize();

    // Pause stopTask('tB') inside recordStopConfirmAudit BEFORE req-3a-b is deleted from session.
    const stopPromise = service.stopTask('tB');
    await auditEntered.promise;

    // Concurrent resolveConsent('openai', 'allowed') must NOT fall through to raw session storage!
    const resolved = await service.resolveConsent({ providerId: 'openai', decision: 'allowed' });
    releaseAudit.resolve();
    const stopped = await stopPromise;

    expect(stopped).toBe(true);
    expect(resolved).toEqual({ ok: false, taskIds: [] });
    expect((await configStore.getConsent()).providers.openai).toBeUndefined();

    const auditEntries = (await db.getAllRecords('auditLog')) as Array<{ taskId?: string; answer?: string }>;
    const tBAudits = auditEntries.filter(entry => entry.taskId === 'tB');
    expect(tBAudits).toHaveLength(1);
    expect(tBAudits[0]?.answer).toBe('stopped');
    expect(Object.keys(await configStore.getPendingConfirmations())).toEqual(['req-3a-a']);
  });

  it('never resurrects a resolved coalesced consent in cancelSessionPendingForTask Step 2 when stopTask races with resolveConsent (Probe 3B)', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    const db = new WukongDatabase({ dbName: `wukong_probe_3b_${crypto.randomUUID()}` });
    openDbs.push(db);
    await db.open();

    const makeParked = (id: string): StoredTaskRecord => ({
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status: 'waiting_user_action',
      phase: 'waiting_consent',
      statusText: 'Waiting for consent…',
      pendingRequestId: 'req-3b-oai',
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id,
        taskId: id,
        prompt: `Prompt ${id}`,
        status: 'running',
        origin: 'typed',
        providerId: 'openai',
        modelId: 'gpt-4o',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    });

    await configStore.upsertPendingConfirmation({
      requestId: 'req-3b-oai',
      taskId: 'tB1',
      taskIds: ['tB1', 'tB2'],
      toolName: 'ai_consent',
      title: 'Allow OpenAI?',
      detail: 'OpenAI',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'consent',
      providerId: 'openai',
      queueOrder: 1,
      displayed: true
    });
    await db.putRecord('tasks', makeParked('tB1'));
    await db.putRecord('tasks', makeParked('tB2'));

    const removeEntered = Promise.withResolvers<void>();
    const releaseRemove = Promise.withResolvers<void>();
    const origRemove = configStore.removePendingConfirmation.bind(configStore);
    configStore.removePendingConfirmation = async requestId => {
      if (requestId === 'req-3b-oai') {
        removeEntered.resolve();
        await releaseRemove.promise;
      }
      return origRemove(requestId);
    };

    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'text_delta', text: 'tB2 done' };
        yield { type: 'done', usage: { inputTokens: 2, outputTokens: 2 } };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async () => {}
    });
    await service.initialize();

    // Pause resolveConsent after it splices req-3b-oai from consentQueue and before session delete finishes.
    const resolvePromise = service.resolveConsent({ providerId: 'openai', decision: 'allowed' });
    await removeEntered.promise;

    // Concurrent stopTask('tB1') misses Step 1 and reaches Step 2 while req-3b-oai is still in raw session storage.
    const stopPromise = service.stopTask('tB1');
    // Let stopTask('tB1') complete Step 2 while req-3b-oai is still in raw session, then release delete.
    const stopped = await stopPromise;
    releaseRemove.resolve();
    const resolved = await resolvePromise;
    await service.waitForIdle();

    expect(stopped).toBe(true);
    expect(resolved.ok).toBe(true);
    expect((await service.getTask('tB1'))?.status).toBe('cancelled');
    expect((await service.getTask('tB2'))?.status).toBe('completed');
    expect(service.interactionGate.getConsentQueueProviderIds()).toEqual([]);
    expect(Object.keys(await configStore.getPendingConfirmations())).toEqual([]);
  });

  it('purges mismatched mapKey !== requestId alias entries and rejects non-string pendingRequestId without split-brain (Probes 2G-3e & M-3b)', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    const db = new WukongDatabase({ dbName: `wukong_probe_2g3e_m3b_${crypto.randomUUID()}` });
    openDbs.push(db);
    await db.open();

    const makeWaiting = (id: string, pendingRequestId: unknown): StoredTaskRecord => ({
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status: 'waiting_user_action',
      phase: 'waiting_consent',
      statusText: 'Waiting…',
      pendingRequestId: pendingRequestId as string,
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id,
        taskId: id,
        prompt: `Prompt ${id}`,
        status: 'running',
        origin: 'typed',
        providerId: 'openai',
        modelId: 'gpt-4o',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    });

    // Probe 2G-3e: mapKey 'alias-key' !== entry.requestId 'req-real'.
    // Probe M-3b: corrupted numeric IDB pendingRequestId = Infinity vs session key 'Infinity'.
    await db.putRecord('tasks', makeWaiting('t-alias', 'alias-key'));
    await db.putRecord('tasks', makeWaiting('t-inf', Number.POSITIVE_INFINITY));
    await storage.session.set({
      [SESSION_KEYS.PENDING_CONFIRMATIONS]: {
        'alias-key': {
          requestId: 'req-real',
          taskId: 't-alias',
          taskIds: ['t-alias'],
          toolName: 'ai_consent',
          title: 'Allow OpenAI?',
          detail: 'Alias',
          createdAt: '2026-12-01T00:00:01.000Z',
          entryType: 'consent',
          providerId: 'openai',
          queueOrder: 1,
          displayed: true
        },
        Infinity: {
          requestId: 'Infinity',
          taskId: 't-inf',
          taskIds: ['t-inf'],
          toolName: 'ai_consent',
          title: 'Allow OpenAI?',
          detail: 'Infinity key',
          createdAt: '2026-12-01T00:00:02.000Z',
          entryType: 'consent',
          providerId: 'openai',
          queueOrder: 2,
          displayed: false
        }
      }
    });

    const beforeRaw = (await storage.session.get(SESSION_KEYS.PENDING_CONFIRMATIONS))[SESSION_KEYS.PENDING_CONFIRMATIONS] as Record<
      string,
      unknown
    >;
    expect(Object.keys(beforeRaw).sort()).toEqual(['Infinity', 'alias-key']);

    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async () => {}
    });

    await service.initialize();

    const afterRaw = (await storage.session.get(SESSION_KEYS.PENDING_CONFIRMATIONS))[SESSION_KEYS.PENDING_CONFIRMATIONS] as Record<
      string,
      unknown
    >;
    expect(Object.keys(afterRaw)).toEqual([]);
    expect(Object.keys(await configStore.getPendingConfirmations())).toEqual([]);
    expect(service.interactionGate.getConsentQueueProviderIds()).toEqual([]);

    const aliasTask = await service.getTask('t-alias');
    expect(aliasTask?.status).toBe('cancelled');
    expect(aliasTask?.pendingRequestId).toBeUndefined();

    const infTask = await service.getTask('t-inf');
    expect(infTask?.status).toBe('cancelled');
    expect(infTask?.pendingRequestId).toBeUndefined();
  });

  it('redacts configured opaque secrets and API keys across state audits, taskUpdated broadcasts, pre-loop errors, and surviving session entries (Probes S-3/D-3, S-4, S-5)', async () => {
    const customSecret = 'wkm-opaque-custom-secret-84729104';
    const rotatedSecret = 'wkm-rotated-secret-99887766';
    const patternSecret = 'sk-ant-12345678901234567890';

    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('openai', { apiKey: customSecret });
    await configStore.setProviderConsent('openai', 'allowed');
    await configStore.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });

    const db = new WukongDatabase({ dbName: `wukong_probe_s345_${crypto.randomUUID()}` });
    openDbs.push(db);
    await db.open();

    const broadcasts: BroadcastEvent[] = [];
    const longAnswer =
      'Here is a detailed summary of the topic with over two hundred characters so that Saved Answers auto-save triggers and persists cleanly without ever leaking any configured secret or URL query parameter into IndexedDB.';
    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'text_delta', text: longAnswer };
        yield { type: 'done', usage: { inputTokens: 10, outputTokens: 20 } };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        broadcasts.push(evt);
      }
    });

    // Probe S-3 / D-3: secret in pageContext.url & pageContext.title must NEVER leak to auditLog (state/task),
    // taskUpdated broadcasts, IDB tasks, IDB conversations, or IDB savedAnswers.
    const s3Task = await service.startTask({
      prompt: 'Summarize this page',
      conversationId: 'conv-s3',
      pageContext: {
        url: `https://example.com/topic?api_key=${patternSecret}&ref=${customSecret}`,
        title: `Title ${customSecret}`,
        host: 'example.com',
        kind: 'ordinaryPage'
      }
    });
    await service.waitForIdle();

    const serializedAudit = JSON.stringify(await db.getAllRecords('auditLog'));
    const serializedBroadcasts = JSON.stringify(broadcasts);
    const serializedTasks = JSON.stringify(await db.getAllRecords('tasks'));
    const serializedConversations = JSON.stringify(await db.getAllRecords('conversations'));
    const serializedSavedAnswers = JSON.stringify(await db.getAllRecords('savedAnswers'));

    for (const payload of [serializedAudit, serializedBroadcasts, serializedTasks, serializedConversations, serializedSavedAnswers]) {
      expect(payload).not.toContain(customSecret);
      expect(payload).not.toContain(patternSecret);
    }
    expect((await service.getTask(s3Task.id))?.status).toBe('completed');

    // Probe S-5: Pre-loop executeTask throw (resolvePageContext throws secret-bearing message) must NEVER leak
    // into IDB tasks or taskUpdated broadcasts.
    const broadcastsS5: BroadcastEvent[] = [];
    const dbS5 = new WukongDatabase({ dbName: `wukong_probe_s5_${crypto.randomUUID()}` });
    openDbs.push(dbS5);
    await dbS5.open();

    const queuedPreLoopTask: StoredTaskRecord = {
      id: 'task-s5-preloop',
      conversationId: 'conv-s5',
      resourceKey: 'conversation:conv-s5',
      status: 'queued',
      phase: 'queued',
      statusText: 'Queued',
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id: 'task-s5-preloop',
        taskId: 'task-s5-preloop',
        prompt: 'Inspect tab',
        status: 'running',
        origin: 'typed',
        providerId: 'openai',
        modelId: 'gpt-4o',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 0,
      completedAt: 0
    };
    await dbS5.putRecord('tasks', queuedPreLoopTask);

    const serviceS5 = new TaskService({
      db: dbS5,
      configStore,
      workspace: new WorkspaceStore({ db: dbS5 }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      resolvePageContext: async () => {
        throw new Error(`Context failure token=${customSecret}&api_key=${patternSecret}`);
      },
      broadcast: async evt => {
        broadcastsS5.push(evt);
      }
    });

    await serviceS5.initialize();
    await serviceS5.waitForIdle();

    const failedS5 = await serviceS5.getTask('task-s5-preloop');
    expect(failedS5?.status).toBe('failed');
    const serializedS5Task = JSON.stringify(failedS5);
    const serializedS5Broadcasts = JSON.stringify(broadcastsS5);
    expect(serializedS5Task).not.toContain(customSecret);
    expect(serializedS5Task).not.toContain(patternSecret);
    expect(serializedS5Broadcasts).not.toContain(customSecret);
    expect(serializedS5Broadcasts).not.toContain(patternSecret);

    // Probe S-4: Untrimmed surviving consent AND confirmation entries in session storage must be scrubbed
    // during doInitialize() Pass 2 AND redacted on read by listPendingConfirmations() even after secret rotation.
    const storageS4 = createFakeStorageHarness();
    const configStoreS4 = new ConfigStore({
      sync: storageS4.sync,
      local: storageS4.local,
      session: storageS4.session,
      onChanged: storageS4.onChanged,
      debounceMs: 0
    });
    await configStoreS4.setProviderSecret('openai', { apiKey: customSecret });
    const dbS4 = new WukongDatabase({ dbName: `wukong_probe_s4_${crypto.randomUUID()}` });
    openDbs.push(dbS4);
    await dbS4.open();

    const makeWaitingS4 = (id: string, pendingRequestId: string, phase: string): StoredTaskRecord => ({
      ...queuedPreLoopTask,
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status: 'waiting_user_action',
      phase,
      pendingRequestId,
      summary: {
        ...queuedPreLoopTask.summary,
        id,
        taskId: id
      }
    });
    await dbS4.putRecord('tasks', makeWaitingS4('t-s4-confirm', 'req-s4-confirm', 'waiting_confirmation'));
    await dbS4.putRecord('tasks', makeWaitingS4('t-s4-consent', 'req-s4-consent', 'waiting_consent'));

    await configStoreS4.upsertPendingConfirmation({
      requestId: 'req-s4-confirm',
      taskId: 't-s4-confirm',
      toolName: 'http_request',
      title: `Title ${customSecret} and ${rotatedSecret}`,
      detail: `Detail ${customSecret}`,
      pageUrl: `https://example.com/?ref=${customSecret}`,
      targetUrl: `https://api.example.com/?token=${customSecret}`,
      argumentsPreview: `{"secret":"${customSecret}"}`,
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'confirmation',
      kind: 'write'
    });
    await configStoreS4.upsertPendingConfirmation({
      requestId: 'req-s4-consent',
      taskId: 't-s4-consent',
      taskIds: ['t-s4-consent'],
      toolName: 'ai_consent',
      title: `Allow OpenAI (${customSecret})?`,
      detail: `Reason ${customSecret}`,
      baseUrl: `https://proxy.example.com/v1?ref=${customSecret}`,
      reason: `Using ${customSecret} and ${rotatedSecret}`,
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'consent',
      providerId: 'openai',
      queueOrder: 1,
      displayed: true
    });

    const serviceS4 = new TaskService({
      db: dbS4,
      configStore: configStoreS4,
      workspace: new WorkspaceStore({ db: dbS4 }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async () => {}
    });

    await serviceS4.initialize();

    const rawSessionAfterInit = JSON.stringify(await configStoreS4.getPendingConfirmations());
    const listedAfterInit = JSON.stringify(await serviceS4.listPendingConfirmations());
    expect(rawSessionAfterInit).not.toContain(customSecret);
    expect(listedAfterInit).not.toContain(customSecret);

    // Rotate/add a new secret AFTER initialize() -> listPendingConfirmations() must immediately redact it too.
    await configStoreS4.setProviderSecret('anthropic', { apiKey: rotatedSecret });
    const listedAfterRotation = JSON.stringify(await serviceS4.listPendingConfirmations());
    expect(listedAfterRotation).not.toContain(rotatedSecret);
  });

  it('prevents stale session fallthrough and audit forgery on parked tool confirmation stop+resolve races with zero delays (Probe 4D-2)', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    const db = new WukongDatabase({ dbName: `wukong_probe_4d2_${crypto.randomUUID()}` });
    openDbs.push(db);
    await db.open();

    const makeParkedConfirmTask = (id: string, pendingRequestId: string): StoredTaskRecord => ({
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status: 'waiting_user_action',
      phase: 'waiting_confirmation',
      statusText: 'Notify Alert?',
      pendingRequestId,
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id,
        taskId: id,
        prompt: `Prompt ${id}`,
        status: 'running',
        origin: 'typed',
        providerId: 'openai',
        modelId: 'gpt-4o',
        stepCount: 1,
        usage: { inputTokens: 10, outputTokens: 5 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    });

    await db.putRecord('tasks', makeParkedConfirmTask('tConf', 'req-conf-parked'));
    await configStore.upsertPendingConfirmation({
      requestId: 'req-conf-parked',
      taskId: 'tConf',
      toolName: 'notify',
      title: 'Notify Alert?',
      detail: 'Send notification alert',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'confirmation',
      kind: 'notify'
    });

    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async () => {}
    });

    await service.initialize();

    // Natural zero-delay race: stopTask('tConf') and resolveConfirmation('req-conf-parked', true).
    const [stopped, resolved] = await Promise.all([service.stopTask('tConf'), service.resolveConfirmation('req-conf-parked', true)]);
    await service.waitForIdle();

    expect(stopped).toBe(true);
    expect(resolved).toEqual({ ok: false });
    expect((await service.getTask('tConf'))?.status).toBe('cancelled');
    expect(Object.keys(await configStore.getPendingConfirmations())).toEqual([]);

    const allAudits = (await db.getAllRecords('auditLog')) as Array<{ kind?: string; taskId?: string; tool?: string; answer?: string }>;
    const confirmAudits = allAudits.filter(entry => entry.kind === 'confirm' && entry.taskId === 'tConf');
    expect(confirmAudits).toHaveLength(1);
    expect(confirmAudits[0]?.tool).toBe('notify');
    expect(confirmAudits[0]?.answer).toBe('stopped');

    // Reverse arrival order while removePendingConfirmation is in flight: must NEVER produce both
    // 'allowed' and 'stopped' audits and must NEVER return ok: true for a cancelled task.
    const storageRev = createFakeStorageHarness();
    const configStoreRev = new ConfigStore({
      sync: storageRev.sync,
      local: storageRev.local,
      session: storageRev.session,
      onChanged: storageRev.onChanged,
      debounceMs: 0
    });
    const dbRev = new WukongDatabase({ dbName: `wukong_probe_4d2_rev_${crypto.randomUUID()}` });
    openDbs.push(dbRev);
    await dbRev.open();
    await dbRev.putRecord('tasks', makeParkedConfirmTask('tConfRev', 'req-conf-parked-rev'));
    await configStoreRev.upsertPendingConfirmation({
      requestId: 'req-conf-parked-rev',
      taskId: 'tConfRev',
      toolName: 'notify',
      title: 'Notify Alert?',
      detail: 'Send notification alert',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'confirmation',
      kind: 'notify'
    });

    const removeEntered = Promise.withResolvers<void>();
    const releaseRemove = Promise.withResolvers<void>();
    const origRemove = configStoreRev.removePendingConfirmation.bind(configStoreRev);
    configStoreRev.removePendingConfirmation = async requestId => {
      if (requestId === 'req-conf-parked-rev') {
        removeEntered.resolve();
        await releaseRemove.promise;
      }
      return origRemove(requestId);
    };

    const serviceRev = new TaskService({
      db: dbRev,
      configStore: configStoreRev,
      workspace: new WorkspaceStore({ db: dbRev }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async () => {}
    });
    await serviceRev.initialize();

    const resolveRevPromise = serviceRev.resolveConfirmation('req-conf-parked-rev', true);
    await removeEntered.promise;
    const stoppedRev = await serviceRev.stopTask('tConfRev');
    releaseRemove.resolve();
    const resolvedRev = await resolveRevPromise;
    await serviceRev.waitForIdle();

    expect(stoppedRev).toBe(true);
    expect(resolvedRev).toEqual({ ok: false });
    expect((await serviceRev.getTask('tConfRev'))?.status).toBe('cancelled');
    expect(Object.keys(await configStoreRev.getPendingConfirmations())).toEqual([]);
    const revAudits = ((await dbRev.getAllRecords('auditLog')) as Array<{ kind?: string; taskId?: string; answer?: string }>).filter(
      entry => entry.kind === 'confirm' && entry.taskId === 'tConfRev'
    );
    expect(revAudits).toHaveLength(1);
    // stopTask cancelled the parked task before audit commit and resolveConfirmation returned { ok: false },
    // so the single authoritative audit must be 'stopped' (never a forged 'allowed' audit).
    expect(revAudits[0]?.answer).toBe('stopped');
  });

  it('prevents live confirmation abort from falling through to raw session storage when racing resolveConfirmation (Probe 4D-1)', async () => {
    const { buildToolDefinition } = await import('@/shared/tools/tool-definitions');
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-probe-4d1-live-confirm-key' });
    await configStore.setProviderConsent('openai', 'allowed');
    await configStore.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });

    const db = new WukongDatabase({ dbName: `wukong_probe_4d1_${crypto.randomUUID()}` });
    openDbs.push(db);
    await db.open();

    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: 'notify',
      group: 'outside_page',
      surface: 'text',
      ownsWriteConfirmation: true,
      definition: buildToolDefinition({
        name: 'notify',
        description: 'Send notification',
        parameters: [{ name: 'title', type: 'string', description: 'Title' }]
      }),
      execute: async (_args, ctx) => {
        const ok = await ctx.askConfirmation({
          kind: 'notify',
          toolName: 'notify',
          title: 'Notify Alert?',
          detail: 'Send alert'
        });
        return {
          content: ok ? 'Sent' : 'Declined',
          summary: ok ? 'Sent' : 'Declined'
        };
      }
    });

    const confirmationBroadcasted = Promise.withResolvers<string>();
    const removeEntered = Promise.withResolvers<void>();
    const releaseRemove = Promise.withResolvers<void>();
    let targetReqId: string | null = null;
    const origRemove = configStore.removePendingConfirmation.bind(configStore);
    configStore.removePendingConfirmation = async requestId => {
      if (targetReqId && requestId === targetReqId) {
        removeEntered.resolve();
        await releaseRemove.promise;
      }
      return origRemove(requestId);
    };

    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* (req) {
        if (!req.messages.some(m => m.role === 'tool')) {
          yield { type: 'tool_call', call: { id: 'tc-4d1', name: 'notify', arguments: { title: 'Alert' } } };
          yield { type: 'done' };
          return;
        }
        yield { type: 'text_delta', text: 'Done' };
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry,
      broadcast: async evt => {
        if (evt.action === 'confirmationRequested') {
          confirmationBroadcasted.resolve(evt.request.requestId);
        }
      }
    });

    const task = await service.startTask({ prompt: 'Notify me', conversationId: 'conv-4d1' });
    const reqId = await confirmationBroadcasted.promise;
    targetReqId = reqId;

    // Wait until task is suspended and confirmation is waiting on deferred.promise.
    for (let i = 0; i < 40; i += 1) {
      if ((await service.getTask(task.id))?.status === 'waiting_user_action') {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }

    // Stop live task and pause cleanupOnAbortOrError while reqId still exists in raw session storage.
    const stopPromise = service.stopTask(task.id);
    await removeEntered.promise;

    // Concurrent resolveConfirmation MUST NOT fall through to raw session storage!
    const resolved = await service.resolveConfirmation(reqId, true);
    releaseRemove.resolve();
    const stopped = await stopPromise;
    await service.waitForIdle();

    expect(stopped).toBe(true);
    expect(resolved).toEqual({ ok: false });
    expect((await service.getTask(task.id))?.status).toBe('cancelled');
    expect(Object.keys(await configStore.getPendingConfirmations())).toEqual([]);

    const allAudits = (await db.getAllRecords('auditLog')) as Array<{ kind?: string; taskId?: string; tool?: string; answer?: string }>;
    const confirmAudits = allAudits.filter(entry => entry.kind === 'confirm' && entry.taskId === task.id);
    expect(confirmAudits).toHaveLength(1);
    expect(confirmAudits[0]?.tool).toBe('notify');
    expect(confirmAudits[0]?.answer).toBe('stopped');
  });

  it('emits zero spurious consentRequested broadcasts on live [A, B] queue with 15ms IPC jitter during stopA+stopB and resolveA+stopB (Probes 4C-1 & 4C-2)', async () => {
    const { ProviderRegistry: RealProviderRegistry } = await import('@/services/ai/provider-registry');

    const runLiveScenario = async (mode: 'stopA+stopB' | 'resolveA+stopB'): Promise<void> => {
      const storage = createFakeStorageHarness();
      const configStore = new ConfigStore({
        sync: storage.sync,
        local: storage.local,
        session: storage.session,
        onChanged: storage.onChanged,
        debounceMs: 0
      });
      await configStore.setProviderSecret('anthropic', { apiKey: `sk-ant-live-4c-${mode}-key` });
      await configStore.setProviderSecret('openai', { apiKey: `sk-oai-live-4c-${mode}-key` });
      await configStore.setProviderSecret('gemini', { apiKey: `AIzaSyLive4cKey${mode}` });

      const db = new WukongDatabase({ dbName: `wukong_probe_4c_${mode}_${crypto.randomUUID()}` });
      openDbs.push(db);
      await db.open();

      const providers = new RealProviderRegistry({
        configStore,
        recordAudit: async entry => {
          await db.putRecord('auditLog', entry);
        },
        fetchImpl: async url => {
          if (String(url).includes('anthropic')) {
            return new Response(
              'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Anthropic live done"}}\n\ndata: {"type":"message_stop"}\n\n',
              { status: 200, headers: { 'content-type': 'text/event-stream' } }
            );
          }
          if (String(url).includes('generativelanguage')) {
            return new Response('data: {"candidates":[{"content":{"parts":[{"text":"Gemini live done"}]}}]}\n\n', {
              status: 200,
              headers: { 'content-type': 'text/event-stream' }
            });
          }
          return new Response('data: {"choices":[{"delta":{"content":"OpenAI done"}}]}\n\ndata: [DONE]\n\n', {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
          });
        }
      });

      const broadcasts: BroadcastEvent[] = [];
      let taskBId: string | null = null;
      let enableJitter = false;

      const service = new TaskService({
        db,
        configStore,
        workspace: new WorkspaceStore({ db }),
        providers,
        sites: createSiteRegistry(),
        toolRegistry: new ToolRegistry(),
        concurrency: 2,
        broadcast: async evt => {
          if (enableJitter && evt.action === 'taskUpdated' && taskBId && evt.task.taskId === taskBId) {
            await new Promise(resolve => setTimeout(resolve, 15));
          }
          broadcasts.push(evt);
        }
      });

      // Start live task A (Anthropic) and wait until it is displayed at the head of consentQueue.
      const tA = await service.startTask({
        prompt: 'Ask Anthropic live',
        conversationId: `conv-4c-a-${mode}`,
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-5'
      });
      for (let i = 0; i < 40; i += 1) {
        if (
          (await service.getTask(tA.id))?.status === 'waiting_user_action'
          && broadcasts.some(b => b.action === 'consentRequested' && b.request.providerId === 'anthropic')
        ) {
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }

      // Start live task B (OpenAI) and wait until it is queued behind Anthropic in consentQueue.
      const tB = await service.startTask({
        prompt: 'Ask OpenAI live',
        conversationId: `conv-4c-b-${mode}`,
        providerId: 'openai',
        modelId: 'gpt-4o'
      });
      taskBId = tB.id;
      for (let i = 0; i < 40; i += 1) {
        if ((await service.getTask(tB.id))?.status === 'waiting_user_action') {
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }

      expect(service.interactionGate.getConsentQueueProviderIds()).toEqual(['anthropic', 'openai']);
      expect(broadcasts.filter(b => b.action === 'consentRequested')).toHaveLength(1);
      const broadcastCountBefore = broadcasts.length;

      // Enable 15ms IPC jitter on tB's taskUpdated broadcast before triggering the concurrent race.
      enableJitter = true;

      if (mode === 'stopA+stopB') {
        const stops = await Promise.all([service.stopTask(tA.id), service.stopTask(tB.id)]);
        await service.waitForIdle();
        expect(stops).toEqual([true, true]);
        expect((await service.getTask(tA.id))?.status).toBe('cancelled');
        expect((await service.getTask(tB.id))?.status).toBe('cancelled');
      } else {
        const [resolved, stopped] = await Promise.all([
          service.resolveConsent({ providerId: 'anthropic', decision: 'allowed' }),
          service.stopTask(tB.id)
        ]);
        await service.waitForIdle();
        expect(resolved.ok).toBe(true);
        expect(stopped).toBe(true);
        expect((await service.getTask(tA.id))?.status).toBe('completed');
        expect((await service.getTask(tB.id))?.status).toBe('cancelled');
        expect((await configStore.getConsent()).providers.openai).toBeUndefined();
      }

      const newConsents = broadcasts.slice(broadcastCountBefore).filter(b => b.action === 'consentRequested');
      expect(newConsents).toEqual([]);
      expect(service.interactionGate.getConsentQueueProviderIds()).toEqual([]);
      expect(Object.keys(await configStore.getPendingConfirmations())).toEqual([]);

      // Fresh 3rd Gemini consent afterward must still display once and complete cleanly.
      enableJitter = false;
      const tGem = await service.startTask({
        prompt: 'Ask Gemini after 4C',
        conversationId: `conv-4c-gem-${mode}`,
        providerId: 'gemini',
        modelId: 'gemini-2.5-flash'
      });
      for (let i = 0; i < 40; i += 1) {
        if (
          (await service.getTask(tGem.id))?.status === 'waiting_user_action'
          && broadcasts.some(b => b.action === 'consentRequested' && b.request.providerId === 'gemini')
        ) {
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(broadcasts.filter(b => b.action === 'consentRequested' && b.request.providerId === 'gemini')).toHaveLength(1);
      await service.resolveConsent({ providerId: 'gemini', decision: 'allowed' });
      await service.waitForIdle();
      expect((await service.getTask(tGem.id))?.status).toBe('completed');
    };

    await runLiveScenario('stopA+stopB');
    await runLiveScenario('resolveA+stopB');
  });

  it('enforces single-task confirmation integrity, pre-audit task validation, and silent terminal stopTask cleanup (Probes A3a, A3b, A3c)', async () => {
    const baseLimits = {
      browserAgentMaxSteps: 30,
      browserAgentTruncationLimit: 20_000,
      agentMaxTopicReads: 8,
      agentReadLimit: 30_000,
      forumContextLimit: 30_000,
      summaryBatchLimit: 55_000,
      agentMode: 'ask' as const,
      agentSaveScriptsWithoutAsking: false,
      agentShareCookieValues: false,
      agentPageToolsEnabled: true,
      developerMode: false
    };

    const makeRecord = (id: string, status: StoredTaskRecord['status'], pendingRequestId?: string): StoredTaskRecord => ({
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status,
      phase: status === 'waiting_user_action' ? 'waiting_confirmation' : status,
      statusText: status === 'waiting_user_action' ? 'Waiting…' : 'Completed',
      ...(pendingRequestId ? { pendingRequestId } : {}),
      limits: baseLimits,
      summary: {
        id,
        taskId: id,
        prompt: `Prompt ${id}`,
        status: status === 'waiting_user_action' ? 'running' : 'completed',
        origin: 'typed',
        providerId: 'openai',
        modelId: 'gpt-4o',
        stepCount: 1,
        usage: { inputTokens: 5, outputTokens: 5 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: status === 'waiting_user_action' ? 0 : 1_500
    });

    // Probe A3a: confirmation with completed taskId and mismatched waiting taskIds.
    const storageA = createFakeStorageHarness();
    const configStoreA = new ConfigStore({
      sync: storageA.sync,
      local: storageA.local,
      session: storageA.session,
      onChanged: storageA.onChanged,
      debounceMs: 0
    });
    const dbA = new WukongDatabase({ dbName: `wukong_probe_a3a_${crypto.randomUUID()}` });
    openDbs.push(dbA);
    await dbA.open();

    await dbA.putRecord('tasks', makeRecord('t-victim-a', 'completed'));
    await dbA.putRecord('tasks', makeRecord('t-waiting-a', 'waiting_user_action', 'req-mismatch-a'));
    await configStoreA.upsertPendingConfirmation({
      requestId: 'req-mismatch-a',
      taskId: 't-victim-a',
      taskIds: ['t-waiting-a'],
      toolName: 'run_js',
      title: 'Run dangerous JS',
      detail: 'Mismatch A',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'confirmation',
      kind: 'write'
    });

    const serviceA = new TaskService({
      db: dbA,
      configStore: configStoreA,
      workspace: new WorkspaceStore({ db: dbA }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async () => {}
    });

    await serviceA.initialize();
    expect((await serviceA.getTask('t-waiting-a'))?.status).toBe('cancelled');
    expect(Object.keys(await configStoreA.getPendingConfirmations())).toEqual([]);
    expect(await serviceA.resolveConfirmation('req-mismatch-a', true)).toEqual({ ok: false });
    const auditsA = (await dbA.getAllRecords('auditLog')) as Array<{ kind?: string }>;
    expect(auditsA.filter(e => e.kind === 'confirm')).toHaveLength(0);

    // Probe A3b: confirmation pointing taskId to another waiting task (with different pendingRequestId)
    // and taskIds to t-waiting-b must NOT hijack t-victim-b or forge an audit.
    const storageB = createFakeStorageHarness();
    const configStoreB = new ConfigStore({
      sync: storageB.sync,
      local: storageB.local,
      session: storageB.session,
      onChanged: storageB.onChanged,
      debounceMs: 0
    });
    const dbB = new WukongDatabase({ dbName: `wukong_probe_a3b_${crypto.randomUUID()}` });
    openDbs.push(dbB);
    await dbB.open();

    await dbB.putRecord('tasks', makeRecord('t-victim-b', 'waiting_user_action', 'req-victim-legit'));
    await dbB.putRecord('tasks', makeRecord('t-waiting-b', 'waiting_user_action', 'req-mismatch-b'));
    await configStoreB.upsertPendingConfirmation({
      requestId: 'req-victim-legit',
      taskId: 't-victim-b',
      toolName: 'notify',
      title: 'Legit Notify',
      detail: 'Legit',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'confirmation',
      kind: 'notify'
    });
    await configStoreB.upsertPendingConfirmation({
      requestId: 'req-mismatch-b',
      taskId: 't-victim-b',
      taskIds: ['t-waiting-b'],
      toolName: 'run_js',
      title: 'Forged JS',
      detail: 'Mismatch B',
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'confirmation',
      kind: 'write'
    });

    const serviceB = new TaskService({
      db: dbB,
      configStore: configStoreB,
      workspace: new WorkspaceStore({ db: dbB }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async () => {}
    });

    await serviceB.initialize();
    expect((await serviceB.getTask('t-waiting-b'))?.status).toBe('cancelled');
    expect((await serviceB.getTask('t-victim-b'))?.status).toBe('waiting_user_action');
    expect(Object.keys(await configStoreB.getPendingConfirmations())).toEqual(['req-victim-legit']);
    expect(await serviceB.resolveConfirmation('req-mismatch-b', true)).toEqual({ ok: false });
    expect((await serviceB.getTask('t-victim-b'))?.status).toBe('waiting_user_action');
    const auditsB = (await dbB.getAllRecords('auditLog')) as Array<{ kind?: string }>;
    expect(auditsB.filter(e => e.kind === 'confirm')).toHaveLength(0);

    // Pre-audit validation defense-in-depth: even if an orphaned/mismatched parked entry is injected
    // directly into parkedConfirmations, resolveConfirmation rejects it without writing any audit.
    const parkedMapB = (serviceB.interactionGate as unknown as { parkedConfirmations: Map<string, unknown> }).parkedConfirmations;
    parkedMapB.set('req-forged-direct', {
      requestId: 'req-forged-direct',
      taskId: 't-victim-b',
      toolName: 'run_js',
      title: 'Forged direct',
      detail: 'Direct',
      createdAt: '2026-12-01T00:00:03.000Z',
      entryType: 'confirmation',
      kind: 'write'
    });
    expect(await serviceB.resolveConfirmation('req-forged-direct', true)).toEqual({ ok: false });
    expect(parkedMapB.has('req-forged-direct')).toBe(false);
    expect((await serviceB.getTask('t-victim-b'))?.status).toBe('waiting_user_action');
    expect(((await dbB.getAllRecords('auditLog')) as Array<{ kind?: string }>).filter(e => e.kind === 'confirm')).toHaveLength(0);

    // Probe A3c: stopTask() on an already-terminal or missing task must return false, silently clean up
    // any orphaned parked confirmation, and write ZERO forged 'stopped' confirm audits.
    const storageC = createFakeStorageHarness();
    const configStoreC = new ConfigStore({
      sync: storageC.sync,
      local: storageC.local,
      session: storageC.session,
      onChanged: storageC.onChanged,
      debounceMs: 0
    });
    const dbC = new WukongDatabase({ dbName: `wukong_probe_a3c_${crypto.randomUUID()}` });
    openDbs.push(dbC);
    await dbC.open();

    await dbC.putRecord('tasks', makeRecord('t-victim-done', 'completed'));
    await dbC.putRecord('tasks', makeRecord('t-waiting-c', 'waiting_user_action', 'req-mismatch-c'));
    await configStoreC.upsertPendingConfirmation({
      requestId: 'req-mismatch-c',
      taskId: 't-victim-done',
      taskIds: ['t-waiting-c'],
      toolName: 'run_js',
      title: 'Run JS',
      detail: 'Mismatch C',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'confirmation',
      kind: 'write'
    });

    const serviceC = new TaskService({
      db: dbC,
      configStore: configStoreC,
      workspace: new WorkspaceStore({ db: dbC }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async () => {}
    });

    await serviceC.initialize();
    expect(await serviceC.stopTask('t-victim-done')).toBe(false);

    // Even if an orphaned parked confirmation exists for a completed task, stopTask cleans it silently with 0 audits.
    await configStoreC.upsertPendingConfirmation({
      requestId: 'req-orphan-done',
      taskId: 't-victim-done',
      toolName: 'run_js',
      title: 'Orphaned',
      detail: 'Orphaned',
      createdAt: '2026-12-01T00:00:04.000Z',
      entryType: 'confirmation',
      kind: 'write'
    });
    const parkedMapC = (serviceC.interactionGate as unknown as { parkedConfirmations: Map<string, unknown> }).parkedConfirmations;
    parkedMapC.set('req-orphan-done', {
      requestId: 'req-orphan-done',
      taskId: 't-victim-done',
      toolName: 'run_js',
      title: 'Orphaned',
      detail: 'Orphaned',
      createdAt: '2026-12-01T00:00:04.000Z',
      entryType: 'confirmation',
      kind: 'write'
    });

    expect(await serviceC.stopTask('t-victim-done')).toBe(false);
    expect(await serviceC.stopTask('t-missing-task')).toBe(false);
    expect(parkedMapC.has('req-orphan-done')).toBe(false);
    expect(Object.keys(await configStoreC.getPendingConfirmations())).toEqual([]);
    const auditsC = (await dbC.getAllRecords('auditLog')) as Array<{ kind?: string }>;
    expect(auditsC.filter(e => e.kind === 'confirm')).toHaveLength(0);
  });

  it('redacts opaque secrets and provider key patterns in toolName across session, parked confirmations, detach, broadcasts, and confirm audits (Probe B2)', async () => {
    const opaqueSecret = 'wkm-opaque-toolname-secret-5566';
    const patternSecret = 'sk-ant-11223344556677889900';

    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('openai', { apiKey: opaqueSecret });
    await configStore.setProviderConsent('openai', 'allowed');
    await configStore.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });

    const db = new WukongDatabase({ dbName: `wukong_probe_b2_${crypto.randomUUID()}` });
    openDbs.push(db);
    await db.open();

    const makeWaiting = (id: string, pendingRequestId: string): StoredTaskRecord => ({
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status: 'waiting_user_action',
      phase: 'waiting_confirmation',
      statusText: 'Run page tool',
      pendingRequestId,
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id,
        taskId: id,
        prompt: `Prompt ${id}`,
        status: 'running',
        origin: 'typed',
        providerId: 'openai',
        modelId: 'gpt-4o',
        stepCount: 1,
        usage: { inputTokens: 5, outputTokens: 5 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    });

    await db.putRecord('tasks', makeWaiting('t-tool-1', 'req-tool-1'));
    await db.putRecord('tasks', makeWaiting('t-tool-2', 'req-tool-2'));
    await configStore.upsertPendingConfirmation({
      requestId: 'req-tool-1',
      taskId: 't-tool-1',
      toolName: `page_tool:${opaqueSecret}`,
      title: 'Run page tool',
      detail: 'Detail 1',
      createdAt: '2026-12-01T00:00:01.000Z',
      entryType: 'confirmation',
      kind: 'page_tool'
    });
    await configStore.upsertPendingConfirmation({
      requestId: 'req-tool-2',
      taskId: 't-tool-2',
      toolName: `page_tool:${patternSecret}`,
      title: 'Run page tool 2',
      detail: 'Detail 2',
      createdAt: '2026-12-01T00:00:02.000Z',
      entryType: 'confirmation',
      kind: 'page_tool'
    });

    const broadcasts: BroadcastEvent[] = [];
    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* () {
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        broadcasts.push(evt);
      }
    });

    await service.initialize();

    // 1. Session storage & listPendingConfirmations & parkedConfirmations must scrub toolName.
    const rawSessionStr = JSON.stringify(await configStore.getPendingConfirmations());
    const listedStr = JSON.stringify(await service.listPendingConfirmations());
    const parkedStr = JSON.stringify([
      ...(service.interactionGate as unknown as { parkedConfirmations: Map<string, unknown> }).parkedConfirmations.entries()
    ]);
    for (const surface of [rawSessionStr, listedStr, parkedStr]) {
      expect(surface).not.toContain(opaqueSecret);
      expect(surface).not.toContain(patternSecret);
      expect(surface).toContain('[REDACTED_API_KEY]');
    }

    // 2. stopTask (detach + finalizeDetachedConfirmation -> 'stopped' audit) & resolveConfirmation ('allowed' audit).
    expect(await service.stopTask('t-tool-1')).toBe(true);
    expect(await service.resolveConfirmation('req-tool-2', true)).toEqual({ ok: true, taskId: 't-tool-2' });
    await service.waitForIdle();

    // 3. Live askConfirmation path: broadcast, session storage, and 'declined' audit must all redact toolName.
    const liveReqBroadcasted = Promise.withResolvers<string>();
    const liveGateBroadcasts: BroadcastEvent[] = [];
    const { InteractionGate } = await import('@/background/task-service');
    const liveAudits: Array<{ kind: string; tool?: string; answer?: string }> = [];
    const liveGate = new InteractionGate({
      configStore,
      broadcast: async evt => {
        liveGateBroadcasts.push(evt);
        if (evt.action === 'confirmationRequested') {
          liveReqBroadcasted.resolve(evt.request.requestId);
        }
      },
      recordAudit: async entry => {
        liveAudits.push(entry);
      }
    });

    const liveAskPromise = liveGate.askConfirmation(
      't-tool-live',
      {
        kind: 'page_tool',
        toolName: `page_tool:${opaqueSecret}:${patternSecret}`,
        title: 'Run live page tool',
        detail: 'Live detail'
      },
      {
        signal: new AbortController().signal,
        suspendTask: async () => {},
        resumeTask: async () => {}
      }
    );
    const liveReqId = await liveReqBroadcasted.promise;
    const liveSessionStr = JSON.stringify(await configStore.getPendingConfirmations());
    expect(liveSessionStr).not.toContain(opaqueSecret);
    expect(liveSessionStr).not.toContain(patternSecret);

    await liveGate.resolveConfirmation(liveReqId, false);
    expect(await liveAskPromise).toBe(false);

    const allAuditsStr = JSON.stringify([...(await db.getAllRecords('auditLog')), ...liveAudits]);
    const liveBroadcastStr = JSON.stringify(liveGateBroadcasts);
    for (const surface of [allAuditsStr, liveBroadcastStr]) {
      expect(surface).not.toContain(opaqueSecret);
      expect(surface).not.toContain(patternSecret);
      expect(surface).toContain('[REDACTED_API_KEY]');
    }
  });

  it('reloads fresh secrets on mid-flight and mid-task secret rotation for stopped/resolved confirm audits and waiting_user_action statusText (Probes B3 & B4)', async () => {
    const { buildToolDefinition } = await import('@/shared/tools/tool-definitions');
    const midFlightSecret = 'wkm-midflight-rotated-secret-222';
    const midTaskSecret = 'wkm-midtask-rotated-secret-333';

    // Probe B3: secret added WHILE live confirmation dialog is open -> stopTask() must redact it in 'stopped' audit.
    const storage3 = createFakeStorageHarness();
    const configStore3 = new ConfigStore({
      sync: storage3.sync,
      local: storage3.local,
      session: storage3.session,
      onChanged: storage3.onChanged,
      debounceMs: 0
    });
    await configStore3.setProviderSecret('openai', { apiKey: 'sk-initial-b3-key-1234567890' });
    await configStore3.setProviderConsent('openai', 'allowed');
    await configStore3.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });

    const db3 = new WukongDatabase({ dbName: `wukong_probe_b3_${crypto.randomUUID()}` });
    openDbs.push(db3);
    await db3.open();

    const toolRegistry3 = new ToolRegistry();
    toolRegistry3.register({
      name: 'notify',
      group: 'outside_page',
      surface: 'text',
      ownsWriteConfirmation: true,
      definition: buildToolDefinition({
        name: 'notify',
        description: 'Notify user',
        parameters: [{ name: 'title', type: 'string', description: 'Title' }]
      }),
      execute: async (_args, ctx) => {
        const ok = await ctx.askConfirmation({
          kind: 'notify',
          toolName: 'notify',
          title: `Notify about ${midFlightSecret}?`,
          detail: 'Send notification'
        });
        return { content: ok ? 'Sent' : 'Declined', summary: ok ? 'Sent' : 'Declined' };
      }
    });

    const b3ConfirmOpen = Promise.withResolvers<string>();
    const service3 = new TaskService({
      db: db3,
      configStore: configStore3,
      workspace: new WorkspaceStore({ db: db3 }),
      providers: createMockProviders(async function* (req) {
        if (!req.messages.some(m => m.role === 'tool')) {
          yield { type: 'tool_call', call: { id: 'tc-b3', name: 'notify', arguments: { title: 'Test' } } };
          yield { type: 'done' };
          return;
        }
        yield { type: 'text_delta', text: 'Done' };
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: toolRegistry3,
      broadcast: async evt => {
        if (evt.action === 'confirmationRequested') {
          b3ConfirmOpen.resolve(evt.request.requestId);
        }
      }
    });

    const task3 = await service3.startTask({ prompt: 'Notify me B3', conversationId: 'conv-b3' });
    await b3ConfirmOpen.promise;

    // Rotate/add a new secret AFTER the confirmation prompt is already open.
    await configStore3.setProviderSecret('anthropic', { apiKey: midFlightSecret });

    expect(await service3.stopTask(task3.id)).toBe(true);
    await service3.waitForIdle();

    const b3Audits = (await db3.getAllRecords('auditLog')) as Array<{ kind?: string; tool?: string; question?: string; answer?: string }>;
    const b3StoppedConfirm = b3Audits.find(entry => entry.kind === 'confirm' && entry.answer === 'stopped');
    expect(b3StoppedConfirm).toBeDefined();
    expect(b3StoppedConfirm?.question).not.toContain(midFlightSecret);
    expect(b3StoppedConfirm?.question).toContain('[REDACTED_API_KEY]');

    // Probe B4: secret added AFTER executeTask() starts and BEFORE tool calls askConfirmation()
    // -> waiting_user_action StoredTaskRecord.statusText in IDB must NEVER leak the newly rotated secret.
    const storage4 = createFakeStorageHarness();
    const configStore4 = new ConfigStore({
      sync: storage4.sync,
      local: storage4.local,
      session: storage4.session,
      onChanged: storage4.onChanged,
      debounceMs: 0
    });
    await configStore4.setProviderSecret('openai', { apiKey: 'sk-initial-b4-key-1234567890' });
    await configStore4.setProviderConsent('openai', 'allowed');
    await configStore4.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });

    const db4 = new WukongDatabase({ dbName: `wukong_probe_b4_${crypto.randomUUID()}` });
    openDbs.push(db4);
    await db4.open();

    const toolRegistry4 = new ToolRegistry();
    toolRegistry4.register({
      name: 'notify',
      group: 'outside_page',
      surface: 'text',
      ownsWriteConfirmation: true,
      definition: buildToolDefinition({
        name: 'notify',
        description: 'Notify user',
        parameters: [{ name: 'title', type: 'string', description: 'Title' }]
      }),
      execute: async (_args, ctx) => {
        const ok = await ctx.askConfirmation({
          kind: 'notify',
          toolName: 'notify',
          title: `Confirm ${midTaskSecret}?`,
          detail: 'Send notification'
        });
        return { content: ok ? 'Sent' : 'Declined', summary: ok ? 'Sent' : 'Declined' };
      }
    });

    const b4ConfirmOpen = Promise.withResolvers<string>();
    const b4Broadcasts: BroadcastEvent[] = [];
    const service4 = new TaskService({
      db: db4,
      configStore: configStore4,
      workspace: new WorkspaceStore({ db: db4 }),
      providers: createMockProviders(async function* (req) {
        if (!req.messages.some(m => m.role === 'tool')) {
          // Rotate secret mid-task right after executeTask() has already loaded its initial config.
          await configStore4.setProviderSecret('anthropic', { apiKey: midTaskSecret });
          yield { type: 'tool_call', call: { id: 'tc-b4', name: 'notify', arguments: { title: 'Test' } } };
          yield { type: 'done' };
          return;
        }
        yield { type: 'text_delta', text: 'Done B4' };
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: toolRegistry4,
      broadcast: async evt => {
        b4Broadcasts.push(evt);
        if (evt.action === 'confirmationRequested') {
          b4ConfirmOpen.resolve(evt.request.requestId);
        }
      }
    });

    const task4 = await service4.startTask({ prompt: 'Notify me B4', conversationId: 'conv-b4' });
    const req4Id = await b4ConfirmOpen.promise;

    const waitingTask4 = (await db4.getRecord('tasks', task4.id)) as StoredTaskRecord;
    expect(waitingTask4.status).toBe('waiting_user_action');
    expect(waitingTask4.statusText).not.toContain(midTaskSecret);
    expect(waitingTask4.statusText).toContain('[REDACTED_API_KEY]');
    expect(JSON.stringify(b4Broadcasts)).not.toContain(midTaskSecret);

    expect(await service4.resolveConfirmation(req4Id, true)).toEqual({ ok: true, taskId: task4.id });
    await service4.waitForIdle();
    expect((await service4.getTask(task4.id))?.status).toBe('completed');
    expect(JSON.stringify(await db4.getAllRecords('auditLog'))).not.toContain(midTaskSecret);
  });

  it('prevents premature taskStartSecrets deletion under overlapping handleTaskTransition() on rotated-out secrets (Probe 8B)', async () => {
    const oldSecret = 'wkm-rotated-out-old-secret-99887766';
    const newSecret = 'wkm-rotated-in-new-secret-11223344';

    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('openai', { apiKey: oldSecret });
    await configStore.setProviderConsent('openai', 'allowed');
    await configStore.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });

    const db = new WukongDatabase({ dbName: `wukong_probe_8b_${crypto.randomUUID()}` });
    openDbs.push(db);
    await db.open();

    const streamEntered = Promise.withResolvers<void>();
    const terminalSecretsEntered = Promise.withResolvers<void>();
    const releaseTerminalSecrets = Promise.withResolvers<void>();
    const broadcasts: BroadcastEvent[] = [];

    let taskIdRef = '';
    let interceptingCancellation = false;
    let interceptedTerminalSecrets = false;
    let scheduledRelease = false;

    const origGetSecrets = configStore.getSecrets.bind(configStore);
    configStore.getSecrets = async () => {
      if (interceptingCancellation && !interceptedTerminalSecrets && taskIdRef) {
        const current = await service.getTask(taskIdRef);
        if (current?.status === 'cancelled') {
          interceptedTerminalSecrets = true;
          terminalSecretsEntered.resolve();
          // Hold Transition 2's getSecrets() until Transition 1's non-terminal broadcast finishes.
          await releaseTerminalSecrets.promise;
        }
      }
      return origGetSecrets();
    };

    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* (req) {
        streamEntered.resolve();
        await new Promise<void>((_, reject) => {
          req.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry: new ToolRegistry(),
      broadcast: async evt => {
        broadcasts.push(evt);
        if (interceptingCancellation && evt.action === 'taskUpdated' && !scheduledRelease) {
          scheduledRelease = true;
          // Wait until Transition 2 is parked inside getSecrets(), then let Transition 1 finish first.
          await terminalSecretsEntered.promise;
          setTimeout(() => releaseTerminalSecrets.resolve(), 15);
        }
      }
    });

    const started = await service.startTask({ prompt: 'Run long task 8B', conversationId: 'conv-8b' });
    taskIdRef = started.id;
    await streamEntered.promise;

    // Replace oldSecret with newSecret while the task is running.
    await configStore.setProviderSecret('openai', { apiKey: newSecret });
    interceptingCancellation = true;

    const cancelReason = `Cancelled reason leaking ${oldSecret} and ${newSecret}`;
    expect(await service.stopTask(started.id, cancelReason)).toBe(true);
    await service.waitForIdle();

    expect(interceptedTerminalSecrets).toBe(true);
    const finalTask = await service.getTask(started.id);
    const persistedTask = (await db.getRecord('tasks', started.id)) as StoredTaskRecord;
    const serializedAll = JSON.stringify({ finalTask, persistedTask, broadcasts });

    expect(finalTask?.status).toBe('cancelled');
    expect(serializedAll).not.toContain(oldSecret);
    expect(serializedAll).not.toContain(newSecret);
    expect(persistedTask.error).toContain('[REDACTED_API_KEY]');
    expect(persistedTask.statusText).toContain('[REDACTED_API_KEY]');
  });

  it('prevents resolveConfirmation() from racing suspendTask and clobbering status back to waiting_user_action (Probe 8A)', async () => {
    const { buildToolDefinition } = await import('@/shared/tools/tool-definitions');
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-oai-probe-8a-1234567890' });
    await configStore.setProviderConsent('openai', 'allowed');
    await configStore.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });

    const db = new WukongDatabase({ dbName: `wukong_probe_8a_${crypto.randomUUID()}` });
    openDbs.push(db);
    await db.open();

    let taskIdRef = '';
    let observedStatusDuringTool: string | undefined;
    let observedPendingIdDuringTool: string | undefined;
    let dbStatusDuringTool: string | undefined;
    let dbPendingIdDuringTool: string | undefined;

    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: 'notify',
      group: 'outside_page',
      surface: 'text',
      ownsWriteConfirmation: true,
      definition: buildToolDefinition({
        name: 'notify',
        description: 'Notify user',
        parameters: [{ name: 'title', type: 'string', description: 'Title' }]
      }),
      execute: async (_args, ctx) => {
        const ok = await ctx.askConfirmation({
          kind: 'notify',
          toolName: 'notify',
          title: 'Notify Probe 8A?',
          detail: 'Detail'
        });
        const liveTask = await service.getTask(taskIdRef);
        const storedTask = (await db.getRecord('tasks', taskIdRef)) as StoredTaskRecord | undefined;
        observedStatusDuringTool = liveTask?.status;
        observedPendingIdDuringTool = liveTask?.pendingRequestId;
        dbStatusDuringTool = storedTask?.status;
        dbPendingIdDuringTool = storedTask?.pendingRequestId;
        return { content: ok ? 'Sent' : 'Declined', summary: ok ? 'Sent' : 'Declined' };
      }
    });

    const confirmReady = Promise.withResolvers<string>();
    let attemptedPrematureResolve = false;
    let prematureResolveResult: { ok: boolean; taskId?: string } | undefined;

    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* (req) {
        if (!req.messages.some(m => m.role === 'tool')) {
          yield { type: 'tool_call', call: { id: 'tc-8a', name: 'notify', arguments: { title: 'Hi' } } };
          yield { type: 'done' };
          return;
        }
        yield { type: 'text_delta', text: 'Probe 8A done.' };
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry,
      broadcast: async evt => {
        if (evt.action === 'taskUpdated' && !attemptedPrematureResolve && taskIdRef) {
          const pending = Object.keys(await configStore.getPendingConfirmations());
          const firstReqId = pending[0];
          if (firstReqId) {
            attemptedPrematureResolve = true;
            // Calling resolveConfirmation WHILE helpers.suspend() is still broadcasting taskUpdated
            // must return { ok: false } because pendingConfirmations is only registered AFTER suspendTask finishes.
            prematureResolveResult = await service.resolveConfirmation(firstReqId, true);
          }
        }
        if (evt.action === 'confirmationRequested') {
          confirmReady.resolve(evt.request.requestId);
        }
      }
    });

    const started = await service.startTask({ prompt: 'Run Probe 8A', conversationId: 'conv-8a' });
    taskIdRef = started.id;

    const reqId = await confirmReady.promise;
    expect(attemptedPrematureResolve).toBe(true);
    expect(prematureResolveResult).toEqual({ ok: false });

    const resolveOutcome = await service.resolveConfirmation(reqId, true);
    expect(resolveOutcome).toEqual({ ok: true, taskId: started.id });
    await service.waitForIdle();

    expect(observedStatusDuringTool).toBe('running');
    expect(observedPendingIdDuringTool).toBeUndefined();
    expect(dbStatusDuringTool).toBe('running');
    expect(dbPendingIdDuringTool).toBeUndefined();
    expect((await service.getTask(started.id))?.status).toBe('completed');
    expect(Object.keys(await configStore.getPendingConfirmations())).toEqual([]);

    const confirmAudits = ((await db.getAllRecords('auditLog')) as Array<{ kind?: string; answer?: string }>).filter(
      entry => entry.kind === 'confirm'
    );
    expect(confirmAudits).toHaveLength(1);
    expect(confirmAudits[0]?.answer).toBe('allowed');
  });

  it('eliminates parked resolveConfirmation() <-> stopTask() TOCTOU audit forgery in both orders and post-commit races (Probe A3f)', async () => {
    const baseLimits = {
      browserAgentMaxSteps: 30,
      browserAgentTruncationLimit: 20_000,
      agentMaxTopicReads: 8,
      agentReadLimit: 30_000,
      forumContextLimit: 30_000,
      summaryBatchLimit: 55_000,
      agentMode: 'ask' as const,
      agentSaveScriptsWithoutAsking: false,
      agentShareCookieValues: false,
      agentPageToolsEnabled: true,
      developerMode: false
    };

    const makeParkedTask = (id: string, reqId: string): StoredTaskRecord => ({
      id,
      conversationId: `conv-${id}`,
      resourceKey: `conversation:conv-${id}`,
      status: 'waiting_user_action',
      phase: 'waiting_confirmation',
      statusText: 'Run JS?',
      pendingRequestId: reqId,
      limits: baseLimits,
      summary: {
        id,
        taskId: id,
        prompt: `Prompt ${id}`,
        status: 'running',
        origin: 'typed',
        providerId: 'openai',
        modelId: 'gpt-4o',
        stepCount: 1,
        usage: { inputTokens: 5, outputTokens: 5 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: 1_000,
      completedAt: 0
    });

    const createParkedHarness = async (taskId: string, reqId: string) => {
      const storage = createFakeStorageHarness();
      const configStore = new ConfigStore({
        sync: storage.sync,
        local: storage.local,
        session: storage.session,
        onChanged: storage.onChanged,
        debounceMs: 0
      });
      await configStore.setProviderSecret('openai', { apiKey: 'sk-oai-probe-a3f-1234567890' });
      await configStore.setProviderConsent('openai', 'allowed');
      await configStore.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });

      const db = new WukongDatabase({ dbName: `wukong_probe_a3f_${crypto.randomUUID()}` });
      openDbs.push(db);
      await db.open();

      await db.putRecord('tasks', makeParkedTask(taskId, reqId));
      await configStore.upsertPendingConfirmation({
        requestId: reqId,
        taskId,
        toolName: 'run_js',
        title: 'Run JS?',
        detail: 'Detail',
        createdAt: '2026-12-01T00:00:01.000Z',
        entryType: 'confirmation',
        kind: 'write'
      });

      const service = new TaskService({
        db,
        configStore,
        workspace: new WorkspaceStore({ db }),
        providers: createMockProviders(async function* () {
          yield { type: 'text_delta', text: 'Resumed' };
          yield { type: 'done' };
        }),
        sites: createSiteRegistry(),
        toolRegistry: new ToolRegistry(),
        broadcast: async () => {}
      });
      await service.initialize();
      return { service, db, configStore };
    };

    // Order 1: stopTask() then resolveConfirmation()
    const h1 = await createParkedHarness('t-race-1', 'req-race-1');
    const [stopped1, resolved1] = await Promise.all([h1.service.stopTask('t-race-1'), h1.service.resolveConfirmation('req-race-1', true)]);
    await h1.service.waitForIdle();
    const audits1 = ((await h1.db.getAllRecords('auditLog')) as Array<{ kind?: string; taskId?: string; answer?: string }>).filter(
      e => e.kind === 'confirm'
    );
    expect(stopped1).toBe(true);
    expect(resolved1).toEqual({ ok: false });
    expect((await h1.service.getTask('t-race-1'))?.status).toBe('cancelled');
    expect(audits1).toHaveLength(1);
    expect(audits1[0]?.answer).toBe('stopped');
    expect(Object.keys(await h1.configStore.getPendingConfirmations())).toEqual([]);

    // Order 2: resolveConfirmation() then stopTask() — must NEVER forge 'allowed' audit while returning { ok: false }!
    const h2 = await createParkedHarness('t-race-2', 'req-race-2');
    const [resolved2, stopped2] = await Promise.all([h2.service.resolveConfirmation('req-race-2', true), h2.service.stopTask('t-race-2')]);
    await h2.service.waitForIdle();
    const audits2 = ((await h2.db.getAllRecords('auditLog')) as Array<{ kind?: string; taskId?: string; answer?: string }>).filter(
      e => e.kind === 'confirm'
    );
    expect(stopped2).toBe(true);
    expect(resolved2).toEqual({ ok: false });
    expect((await h2.service.getTask('t-race-2'))?.status).toBe('cancelled');
    expect(audits2).toHaveLength(1);
    expect(audits2[0]?.answer).toBe('stopped');
    expect(Object.keys(await h2.configStore.getPendingConfirmations())).toEqual([]);

    // Order 2b: stopTask() arriving AFTER resolveConfirmation() commits its audit (mid-putRecord)
    // must wait for commit and produce exactly ONE 'allowed' audit consistent with resolved.ok === true.
    const h3 = await createParkedHarness('t-race-3', 'req-race-3');
    const auditEntered = Promise.withResolvers<void>();
    const releaseAudit = Promise.withResolvers<void>();
    const origPutRecord = h3.db.putRecord.bind(h3.db);
    h3.db.putRecord = (async (storeName: Parameters<typeof origPutRecord>[0], value: Parameters<typeof origPutRecord>[1]) => {
      if (storeName === 'auditLog' && (value as { kind?: string; taskId?: string }).kind === 'confirm') {
        auditEntered.resolve();
        await releaseAudit.promise;
      }
      return origPutRecord(storeName, value);
    }) as typeof h3.db.putRecord;

    const resolvePromise3 = h3.service.resolveConfirmation('req-race-3', true);
    await auditEntered.promise;
    const stopPromise3 = h3.service.stopTask('t-race-3');
    releaseAudit.resolve();

    const [resolved3, stopped3] = await Promise.all([resolvePromise3, stopPromise3]);
    await h3.service.waitForIdle();
    const audits3 = ((await h3.db.getAllRecords('auditLog')) as Array<{ kind?: string; taskId?: string; answer?: string }>).filter(
      e => e.kind === 'confirm'
    );
    expect(resolved3).toEqual({ ok: true, taskId: 't-race-3' });
    expect(stopped3).toBe(true);
    expect((await h3.service.getTask('t-race-3'))?.status).toBe('cancelled');
    expect(audits3).toHaveLength(1);
    expect(audits3[0]?.answer).toBe('allowed');
    expect(Object.keys(await h3.configStore.getPendingConfirmations())).toEqual([]);
  });

  it('propagates rotated-out task-start secrets to InteractionGate and redacts tool in createConfirmAuditEntry (Probe B4b)', async () => {
    const { buildToolDefinition } = await import('@/shared/tools/tool-definitions');
    const { createConfirmAuditEntry } = await import('@/shared/safety/audit');
    const oldSecret = 'wkm-old-rotated-out-secret-111';
    const newSecret = 'wkm-new-rotated-in-secret-222';

    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('openai', { apiKey: oldSecret });
    await configStore.setProviderConsent('openai', 'allowed');
    await configStore.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });

    const db = new WukongDatabase({ dbName: `wukong_probe_b4b_${crypto.randomUUID()}` });
    openDbs.push(db);
    await db.open();

    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: 'page_tool_action',
      group: 'page_tools',
      surface: 'text',
      ownsWriteConfirmation: true,
      definition: buildToolDefinition({
        name: 'page_tool_action',
        description: 'Run page tool',
        parameters: []
      }),
      execute: async (_args, ctx) => {
        const ok = await ctx.askConfirmation({
          kind: 'page_tool',
          toolName: `page_tool:${oldSecret}`,
          title: `Confirm ${oldSecret} -> ${newSecret}?`,
          detail: `Rotated ${oldSecret} to ${newSecret}`
        });
        return { content: ok ? 'Ran' : 'Declined', summary: ok ? 'Ran' : 'Declined' };
      }
    });

    const confirmOpen = Promise.withResolvers<string>();
    const broadcasts: BroadcastEvent[] = [];
    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* (req) {
        if (!req.messages.some(m => m.role === 'tool')) {
          // True mid-task secret replacement: overwrite oldSecret with newSecret before askConfirmation.
          await configStore.setProviderSecret('openai', { apiKey: newSecret });
          yield { type: 'tool_call', call: { id: 'tc-b4b', name: 'page_tool_action', arguments: {} } };
          yield { type: 'done' };
          return;
        }
        yield { type: 'text_delta', text: 'Done B4b' };
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry,
      broadcast: async evt => {
        broadcasts.push(evt);
        if (evt.action === 'confirmationRequested') {
          confirmOpen.resolve(evt.request.requestId);
        }
      }
    });

    const task = await service.startTask({ prompt: 'Run rotated key B4b', conversationId: 'conv-b4b' });
    const reqId = await confirmOpen.promise;

    const waitingTask = (await db.getRecord('tasks', task.id)) as StoredTaskRecord;
    const rawSessionStr = JSON.stringify(await configStore.getPendingConfirmations());
    const listedStr = JSON.stringify(await service.listPendingConfirmations());
    const broadcastStr = JSON.stringify(broadcasts);

    for (const surface of [waitingTask.statusText, rawSessionStr, listedStr, broadcastStr]) {
      expect(surface).not.toContain(oldSecret);
      expect(surface).not.toContain(newSecret);
      expect(surface).toContain('[REDACTED_API_KEY]');
    }

    expect(await service.resolveConfirmation(reqId, true)).toEqual({ ok: true, taskId: task.id });
    await service.waitForIdle();

    const auditsStr = JSON.stringify(await db.getAllRecords('auditLog'));
    expect(auditsStr).not.toContain(oldSecret);
    expect(auditsStr).not.toContain(newSecret);
    expect(auditsStr).toContain('[REDACTED_API_KEY]');

    // Direct createConfirmAuditEntry() defense-in-depth must redact input.tool at the factory layer.
    const directOpaque = 'wkm-opaque-toolname-secret-5566';
    const directPattern = 'sk-ant-11223344556677889900';
    const directEntry = createConfirmAuditEntry({
      taskId: 't-direct-b4b',
      tool: `page_tool:${directOpaque}:${directPattern}`,
      question: `Question ${directOpaque}`,
      answer: 'allowed',
      secrets: [directOpaque]
    });
    expect(directEntry.tool).not.toContain(directOpaque);
    expect(directEntry.tool).not.toContain(directPattern);
    expect(directEntry.tool).toBe('page_tool:[REDACTED_API_KEY]:[REDACTED_API_KEY]');
  });

  it('never returns true or executes confirmed tool side-effects on an aborted signal when resolveConfirmation(true) + stopTask() race during broadcastFn (Probe 9B)', async () => {
    const { buildToolDefinition } = await import('@/shared/tools/tool-definitions');
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged,
      debounceMs: 0
    });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-oai-probe-9b-1234567890' });
    await configStore.setProviderConsent('openai', 'allowed');
    await configStore.updateRoles({ agent: { providerId: 'openai', modelId: 'gpt-4o' } });

    const db = new WukongDatabase({ dbName: `wukong_probe_9b_${crypto.randomUUID()}` });
    openDbs.push(db);
    await db.open();

    let toolExecutedOnAbortedSignal = false;
    let signalWasAbortedWhenToolExecuted = false;
    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: 'notify',
      group: 'capabilities',
      surface: 'text',
      ownsWriteConfirmation: true,
      definition: buildToolDefinition({
        name: 'notify',
        description: 'Send notification',
        parameters: []
      }),
      execute: async (_args, ctx) => {
        const allowed = await ctx.askConfirmation({
          kind: 'notify',
          toolName: 'notify',
          title: 'Send dangerous notification?',
          detail: 'Should never execute on an aborted signal'
        });
        if (allowed) {
          toolExecutedOnAbortedSignal = true;
          signalWasAbortedWhenToolExecuted = ctx.signal.aborted;
          return { content: 'Executed', summary: 'Executed' };
        }
        return { content: 'Declined', summary: 'Declined', isError: true };
      }
    });

    const broadcastEntered = Promise.withResolvers<string>();
    const releaseBroadcast = Promise.withResolvers<void>();

    const service = new TaskService({
      db,
      configStore,
      workspace: new WorkspaceStore({ db }),
      providers: createMockProviders(async function* (req) {
        if (!req.messages.some(m => m.role === 'tool')) {
          yield { type: 'tool_call', call: { id: 'tc-9b', name: 'notify', arguments: {} } };
          yield { type: 'done' };
          return;
        }
        yield { type: 'text_delta', text: 'Should not reach second turn.' };
        yield { type: 'done' };
      }),
      sites: createSiteRegistry(),
      toolRegistry,
      broadcast: async evt => {
        if (evt.action === 'confirmationRequested') {
          broadcastEntered.resolve(evt.request.requestId);
          await releaseBroadcast.promise;
        }
      }
    });

    const task = await service.startTask({ prompt: 'Run Probe 9B', conversationId: 'conv-9b' });
    const reqId = await broadcastEntered.promise;

    // While askConfirmation() is yielded inside broadcastFn, race resolveConfirmation(true) + stopTask().
    const resolvePromise = service.resolveConfirmation(reqId, true);
    const stopPromise = service.stopTask(task.id);
    releaseBroadcast.resolve();

    const [resolved, stopped] = await Promise.all([resolvePromise, stopPromise]);
    await service.waitForIdle();

    expect(resolved).toEqual({ ok: true, taskId: task.id });
    expect(stopped).toBe(true);
    expect((await service.getTask(task.id))?.status).toBe('cancelled');
    expect(toolExecutedOnAbortedSignal).toBe(false);
    expect(signalWasAbortedWhenToolExecuted).toBe(false);
    expect(Object.keys(await configStore.getPendingConfirmations())).toEqual([]);

    const confirmAudits = ((await db.getAllRecords('auditLog')) as Array<{ kind?: string; answer?: string }>).filter(
      entry => entry.kind === 'confirm'
    );
    expect(confirmAudits).toHaveLength(1);
    expect(confirmAudits[0]?.answer).toBe('allowed');
  });

  it('re-checks stored/in-flight consent after loadConfiguredSecrets() in coalesced requestConsent() without duplicate modals or hangs (Probe 9A-2)', async () => {
    const { ConsentGate } = await import('@/services/ai/consent-gate');

    for (const decision of ['allowed', 'declined'] as const) {
      const storage = createFakeStorageHarness();
      const configStore = new ConfigStore({
        sync: storage.sync,
        local: storage.local,
        session: storage.session,
        onChanged: storage.onChanged,
        debounceMs: 0
      });
      await configStore.setProviderSecret('anthropic', { apiKey: `sk-ant-probe-9a2-${decision}-123456` });
      await configStore.updateRoles({ agent: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' } });

      const db = new WukongDatabase({ dbName: `wukong_probe_9a2_${decision}_${crypto.randomUUID()}` });
      openDbs.push(db);
      await db.open();

      const consentGate = new ConsentGate({ configStore });
      const firstModalBroadcast = Promise.withResolvers<string>();
      const t2PausedAtLoadSecrets = Promise.withResolvers<void>();
      const releaseT2LoadSecrets = Promise.withResolvers<void>();
      let pauseNextGetSecrets = false;

      const origGetSecrets = configStore.getSecrets.bind(configStore);
      configStore.getSecrets = (async () => {
        if (pauseNextGetSecrets) {
          pauseNextGetSecrets = false;
          t2PausedAtLoadSecrets.resolve();
          await releaseT2LoadSecrets.promise;
        }
        return origGetSecrets();
      }) as typeof configStore.getSecrets;

      const consentBroadcasts: string[] = [];
      let streamCallCount = 0;

      const service = new TaskService({
        db,
        configStore,
        workspace: new WorkspaceStore({ db }),
        concurrency: 2,
        providers: createMockProviders(async function* (_req, opts) {
          streamCallCount += 1;
          const callIndex = streamCallCount;
          const streamOpts = (opts ?? {}) as {
            signal?: AbortSignal;
            onConsentRequired?: (
              req: import('@/shared/types').ConsentRequest,
              sig?: AbortSignal
            ) => Promise<import('@/services/ai/consent-gate').ConsentPromptDecision>;
          };
          if (callIndex === 2) {
            // Pause Task 2 inside InteractionGate.requestConsent() -> loadConfiguredSecrets()!
            pauseNextGetSecrets = true;
          }
          await consentGate.ensureConsent({
            providerId: 'anthropic',
            role: 'agent',
            taskId: `task-9a2-${callIndex}`,
            signal: streamOpts.signal,
            onConsentRequired: streamOpts.onConsentRequired
          });
          yield { type: 'text_delta', text: `Reply ${callIndex}` };
          yield { type: 'done' };
        }),
        sites: createSiteRegistry(),
        toolRegistry: new ToolRegistry(),
        broadcast: async evt => {
          if (evt.action === 'consentRequested') {
            consentBroadcasts.push(evt.request.providerId);
            if (consentBroadcasts.length === 1) {
              firstModalBroadcast.resolve(evt.request.requestId);
            }
          }
        }
      });

      const t1 = await service.startTask({
        prompt: `Task 1 (${decision})`,
        conversationId: `conv-9a2-${decision}-1`,
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-5'
      });
      await firstModalBroadcast.promise;

      const t2 = await service.startTask({
        prompt: `Task 2 (${decision})`,
        conversationId: `conv-9a2-${decision}-2`,
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-5'
      });
      await t2PausedAtLoadSecrets.promise;

      // Resolve Task 1's consent while Task 2 is paused inside loadConfiguredSecrets().
      const resolved = await service.resolveConsent({ providerId: 'anthropic', decision });
      expect(resolved.ok).toBe(true);

      // Release Task 2's loadConfiguredSecrets() IPC read.
      releaseT2LoadSecrets.resolve();
      await service.waitForIdle();

      const expectedStatus = decision === 'allowed' ? 'completed' : 'failed';
      expect(consentBroadcasts).toEqual(['anthropic']);
      expect((await service.getTask(t1.id))?.status).toBe(expectedStatus);
      expect((await service.getTask(t2.id))?.status).toBe(expectedStatus);
      expect((await service.getTask(t2.id))?.pendingRequestId).toBeUndefined();
      expect(service.interactionGate.getConsentQueueProviderIds()).toEqual([]);
      expect(Object.keys(await configStore.getPendingConfirmations())).toEqual([]);
      expect((await configStore.getConsent()).providers.anthropic?.status).toBe(decision);
    }
  });
});

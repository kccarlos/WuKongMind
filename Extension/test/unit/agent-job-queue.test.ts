import { describe, expect, it, vi } from 'vitest';
import type { AlarmsApiLike, QueuedJobRecord } from '@/background/job-queue';
import { JobQueue, type JobQueueError, TASK_WAKE_ALARM, TASK_WAKE_PERIOD_MINUTES } from '@/background/job-queue';

function makeJob(id: string, resourceKey = `conv:${id}`, status: QueuedJobRecord['status'] = 'queued'): QueuedJobRecord {
  return {
    id,
    resourceKey,
    status,
    phase: status,
    statusText: '',
    createdAt: 1_000,
    updatedAt: 1_000,
    startedAt: 0,
    completedAt: 0
  };
}

function createFakeAlarms(): {
  api: AlarmsApiLike;
  created: Array<{ name: string; info: chrome.alarms.AlarmCreateInfo }>;
  cleared: string[];
} {
  const created: Array<{ name: string; info: chrome.alarms.AlarmCreateInfo }> = [];
  const cleared: string[] = [];
  return {
    created,
    cleared,
    api: {
      create: async (name, info) => {
        created.push({ name, info });
      },
      clear: async name => {
        cleared.push(name);
        return true;
      }
    }
  };
}

describe('job-queue.ts concurrency, serialization, alarms, abort, suspend/resume, and restore', () => {
  it('enforces concurrency cap, per-resourceKey serialization, and clears wake-up alarm when idle', async () => {
    const alarms = createFakeAlarms();
    const active: string[] = [];
    let maxConcurrent = 0;
    const sameKeyTimeline: string[] = [];
    const gates = new Map<string, PromiseWithResolvers<void>>();

    const queue = new JobQueue<QueuedJobRecord>({
      concurrency: 2,
      maxQueued: 10,
      alarmsApi: alarms.api,
      runner: async task => {
        active.push(task.id);
        maxConcurrent = Math.max(maxConcurrent, active.length);
        if (task.resourceKey === 'conv:shared') {
          sameKeyTimeline.push(`start:${task.id}`);
        }
        const gate = gates.get(task.id);
        if (gate) {
          await gate.promise;
        }
        if (task.resourceKey === 'conv:shared') {
          sameKeyTimeline.push(`end:${task.id}`);
        }
        active.splice(active.indexOf(task.id), 1);
      }
    });

    for (const id of ['j1', 'j2', 'j3', 'j4']) {
      gates.set(id, Promise.withResolvers<void>());
    }

    // j1 and j2 share resourceKey -> must run sequentially; j3 has different resourceKey -> runs concurrently with j1; j4 waits for concurrency slot.
    await queue.enqueue(makeJob('j1', 'conv:shared'));
    await queue.enqueue(makeJob('j2', 'conv:shared'));
    await queue.enqueue(makeJob('j3', 'conv:other'));
    await queue.enqueue(makeJob('j4', 'conv:third'));

    // Let microtasks start j1 and j3.
    await Promise.resolve();
    await Promise.resolve();

    expect(queue.runningCount()).toBe(2);
    expect(queue.isRunning('j1')).toBe(true);
    expect(queue.isRunning('j2')).toBe(false);
    expect(queue.isRunning('j3')).toBe(true);
    expect(alarms.created.some(a => a.name === TASK_WAKE_ALARM && a.info.periodInMinutes === TASK_WAKE_PERIOD_MINUTES)).toBe(true);

    gates.get('j1')?.resolve();
    gates.get('j3')?.resolve();
    gates.get('j2')?.resolve();
    gates.get('j4')?.resolve();
    await queue.waitForIdle();

    expect(maxConcurrent).toBe(2);
    expect(sameKeyTimeline).toEqual(['start:j1', 'end:j1', 'start:j2', 'end:j2']);
    expect(queue.activeCount()).toBe(0);
    expect(alarms.cleared).toContain(TASK_WAKE_ALARM);
  });

  it('rejects overflow with QUEUE_FULL and rolls back on enqueue persistence failure', async () => {
    const gate = Promise.withResolvers<void>();
    const failOnThird = vi.fn(async (task: QueuedJobRecord) => {
      if (task.id === 'fail-persist') {
        throw new Error('IDB write failed');
      }
    });

    const queue = new JobQueue<QueuedJobRecord>({
      concurrency: 1,
      maxQueued: 2,
      onTransition: failOnThird,
      runner: async () => {
        await gate.promise;
      }
    });

    await queue.enqueue(makeJob('a'));
    await expect(queue.enqueue(makeJob('fail-persist'))).rejects.toThrow('IDB write failed');
    // Failed enqueue was rolled back so slot 2 is still free.
    expect(queue.get('fail-persist')).toBeUndefined();

    await queue.enqueue(makeJob('b'));
    await expect(queue.enqueue(makeJob('c'))).rejects.toMatchObject({
      name: 'JobQueueError',
      code: 'QUEUE_FULL'
    } satisfies Partial<JobQueueError>);

    gate.resolve();
    await queue.waitForIdle();
  });

  it('aborts running tasks via AbortController and cancels pending tasks immediately', async () => {
    const started = Promise.withResolvers<void>();
    let abortedObserved = false;

    const queue = new JobQueue<QueuedJobRecord>({
      concurrency: 1,
      runner: async (_task, helpers) => {
        started.resolve();
        await new Promise<void>((_, reject) => {
          helpers.signal.addEventListener(
            'abort',
            () => {
              abortedObserved = true;
              reject(new DOMException('Stopped by user.', 'AbortError'));
            },
            { once: true }
          );
        });
      }
    });

    await queue.enqueue(makeJob('running-1'));
    await queue.enqueue(makeJob('pending-2'));
    await started.promise;

    expect(await queue.cancel('pending-2')).toBe(true);
    expect(queue.get('pending-2')?.status).toBe('cancelled');

    expect(await queue.cancel('running-1')).toBe(true);
    await queue.waitForIdle();

    expect(abortedObserved).toBe(true);
    expect(queue.get('running-1')?.status).toBe('cancelled');
  });

  it('supports waiting_user_action suspend/resume, SW restart restore(), and handleAlarm()', async () => {
    const alarms = createFakeAlarms();
    const ranIds: string[] = [];

    const queue = new JobQueue<QueuedJobRecord>({
      concurrency: 2,
      alarmsApi: alarms.api,
      runner: async task => {
        ranIds.push(task.id);
      }
    });

    const waitingTask = makeJob('waiting-1', 'conv:w1', 'waiting_user_action');
    const interruptedRunning = makeJob('running-1', 'conv:r1', 'running');
    const queuedTask = makeJob('queued-1', 'conv:q1', 'queued');

    await queue.restore([waitingTask, interruptedRunning, queuedTask]);
    await queue.waitForIdle();

    // running & queued were resumed automatically; waiting_user_action stayed parked!
    expect(ranIds).toEqual(['running-1', 'queued-1']);
    expect(queue.get('waiting-1')?.status).toBe('waiting_user_action');
    expect(queue.suspendedCount()).toBe(1);

    // handleAlarm returns true only for TASK_WAKE_ALARM and keeps alarm alive while suspended task exists.
    expect(await queue.handleAlarm({ name: 'other-alarm' })).toBe(false);
    expect(await queue.handleAlarm({ name: TASK_WAKE_ALARM })).toBe(true);

    // Explicit resume() re-queues and executes the parked waiting_user_action task.
    await queue.resume('waiting-1');
    await queue.waitForIdle();
    expect(ranIds).toEqual(['running-1', 'queued-1', 'waiting-1']);
    expect(queue.get('waiting-1')?.status).toBe('completed');
    expect(queue.activeCount()).toBe(0);
  });

  it('releases running slot, resourceKey lock, and wake alarm with zero unhandled rejections when startTask emitTransition throws', async () => {
    const alarms = createFakeAlarms();
    let failNextRunningTransition = true;
    const completedIds: string[] = [];

    const queue = new JobQueue<QueuedJobRecord>({
      concurrency: 1,
      alarmsApi: alarms.api,
      onTransition: async task => {
        if (task.id === 'job-bad-start' && task.status === 'running' && failNextRunningTransition) {
          failNextRunningTransition = false;
          throw new Error('Transient IDB write failure on start');
        }
      },
      runner: async task => {
        completedIds.push(task.id);
      }
    });

    await queue.enqueue(makeJob('job-bad-start', 'conv:shared'));
    await queue.enqueue(makeJob('job-follow-up', 'conv:shared'));
    await queue.waitForIdle();

    expect(queue.runningCount()).toBe(0);
    expect(queue.activeCount()).toBe(0);
    expect(queue.get('job-bad-start')?.status).toBe('failed');
    expect(queue.get('job-follow-up')?.status).toBe('completed');
    expect(completedIds).toEqual(['job-follow-up']);
    expect(alarms.cleared).toContain(TASK_WAKE_ALARM);

    // evictTerminal removes finished tasks from memory without touching non-terminal tasks.
    expect(queue.evictTerminal('job-bad-start')).toBe(true);
    expect(queue.get('job-bad-start')).toBeUndefined();
    expect(queue.evictTerminal('job-follow-up')).toBe(true);
    expect(queue.get('job-follow-up')).toBeUndefined();
  });

  it('preserves custom cancel reason for cooperative runners that catch abort and return normally', async () => {
    const started = Promise.withResolvers<void>();
    const queue = new JobQueue<QueuedJobRecord>({
      concurrency: 1,
      runner: async (_task, helpers) => {
        started.resolve();
        await new Promise<void>(resolve => {
          helpers.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return undefined;
      }
    });

    await queue.enqueue(makeJob('coop-1'));
    await started.promise;

    await queue.cancel('coop-1', 'Consent withdrawn for OpenAI');
    await queue.waitForIdle();

    const task = queue.get('coop-1');
    expect(task?.status).toBe('cancelled');
    expect(task?.statusText).toBe('Consent withdrawn for OpenAI');
    expect(task?.error).toBe('Consent withdrawn for OpenAI');
  });
});

// Concurrency-limited MV3 background job queue with per-resourceKey serialization,
// per-job AbortController, waiting_user_action suspend/resume, SW restart restore,
// chrome.alarms wake-up keep-alive, and deterministic waitForIdle().
// Layer: background (zero DOM globals, zero .then() chains).

import type { TaskLifecycleStatus } from '@/shared/types';

export const TASK_WAKE_ALARM = 'wukongmind-task-wakeup';
export const TASK_WAKE_PERIOD_MINUTES = 0.5;
export const DEFAULT_JOB_CONCURRENCY = 2;
export const DEFAULT_MAX_QUEUED_JOBS = 50;

export type JobQueueErrorCode = 'QUEUE_FULL' | 'TASK_NOT_FOUND' | 'INVALID_STATE' | 'ABORTED';

export class JobQueueError extends Error {
  readonly code: JobQueueErrorCode;

  constructor(code: JobQueueErrorCode, message: string) {
    super(message);
    this.name = 'JobQueueError';
    this.code = code;
  }
}

export interface QueuedJobRecord {
  id: string;
  resourceKey: string;
  status: TaskLifecycleStatus;
  phase: string;
  statusText: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
  startedAt: number;
  completedAt: number;
}

export interface TransitionOptions {
  readonly durable: boolean;
}

export interface JobRunHelpers<TTask extends QueuedJobRecord> {
  readonly signal: AbortSignal;
  report(patch: Partial<TTask>, options?: TransitionOptions): Promise<void>;
  suspend(patch?: Partial<TTask>): Promise<void>;
  resumeFromSuspend(patch?: Partial<TTask>): Promise<void>;
}

export interface AlarmsApiLike {
  create(name: string, alarmInfo: chrome.alarms.AlarmCreateInfo): Promise<void> | void;
  clear(name: string): Promise<boolean> | boolean;
  get?(name: string): Promise<chrome.alarms.Alarm | undefined> | chrome.alarms.Alarm | undefined;
}

export interface JobQueueOptions<TTask extends QueuedJobRecord> {
  concurrency?: number;
  maxQueued?: number;
  alarmName?: string;
  alarmPeriodMinutes?: number;
  alarmsApi?: AlarmsApiLike;
  now?: () => number;
  runner: (task: TTask, helpers: JobRunHelpers<TTask>) => Promise<Partial<TTask> | undefined> | Promise<void>;
  onTransition?: (task: TTask, options: TransitionOptions) => Promise<void> | void;
}

interface RunningJob<TTask extends QueuedJobRecord> {
  task: TTask;
  controller: AbortController;
  cancelRequested: boolean;
  cancelReason?: string;
  settled: PromiseWithResolvers<void>;
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return true;
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') {
      return true;
    }
    const code = (error as { code?: unknown }).code;
    if (code === 'ABORTED') {
      return true;
    }
  }
  return false;
}

function isTerminalStatus(status: TaskLifecycleStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

export class JobQueue<TTask extends QueuedJobRecord> {
  private readonly concurrency: number;
  private readonly maxQueued: number;
  private readonly alarmName: string;
  private readonly alarmPeriodMinutes: number;
  private readonly alarmsApi?: AlarmsApiLike;
  private readonly now: () => number;
  private readonly runner: (task: TTask, helpers: JobRunHelpers<TTask>) => Promise<Partial<TTask> | undefined> | Promise<void>;
  private readonly onTransition?: (task: TTask, options: TransitionOptions) => Promise<void> | void;

  private readonly tasks = new Map<string, TTask>();
  private readonly pending: string[] = [];
  private readonly running = new Map<string, RunningJob<TTask>>();
  private readonly suspended = new Set<string>();
  private readonly idleWaiters: Array<PromiseWithResolvers<void>> = [];
  private alarmActive = false;

  constructor(options: JobQueueOptions<TTask>) {
    this.concurrency = Math.max(1, Math.trunc(options.concurrency ?? DEFAULT_JOB_CONCURRENCY));
    this.maxQueued = Math.max(1, Math.trunc(options.maxQueued ?? DEFAULT_MAX_QUEUED_JOBS));
    this.alarmName = options.alarmName ?? TASK_WAKE_ALARM;
    this.alarmPeriodMinutes = options.alarmPeriodMinutes ?? TASK_WAKE_PERIOD_MINUTES;
    this.alarmsApi = options.alarmsApi;
    this.now = options.now ?? (() => Date.now());
    this.runner = options.runner;
    this.onTransition = options.onTransition;
  }

  private resolveAlarmsApi(): AlarmsApiLike | undefined {
    if (this.alarmsApi) {
      return this.alarmsApi;
    }
    if (typeof chrome !== 'undefined' && chrome.alarms) {
      return chrome.alarms as unknown as AlarmsApiLike;
    }
    return undefined;
  }

  get(taskId: string): TTask | undefined {
    return this.tasks.get(taskId);
  }

  listAll(): TTask[] {
    return [...this.tasks.values()];
  }

  activeCount(): number {
    return this.pending.length + this.running.size + this.suspended.size;
  }

  runningCount(): number {
    return this.running.size;
  }

  pendingCount(): number {
    return this.pending.length;
  }

  suspendedCount(): number {
    return this.suspended.size;
  }

  isRunning(taskId: string): boolean {
    return this.running.has(taskId);
  }

  /** Waits until an actively running task has finished its full terminal transition and left `running`. */
  async waitForTaskSettled(taskId: string): Promise<void> {
    const job = this.running.get(taskId);
    if (job) {
      await job.settled.promise;
    }
  }

  /** Removes a terminal task from the in-memory map once pruned from durable storage. */
  evictTerminal(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || !isTerminalStatus(task.status)) {
      return false;
    }
    if (this.running.has(taskId) || this.suspended.has(taskId) || this.pending.includes(taskId)) {
      return false;
    }
    return this.tasks.delete(taskId);
  }

  hasActiveForResource(resourceKey: string): boolean {
    for (const entry of this.running.values()) {
      if (entry.task.resourceKey === resourceKey) {
        return true;
      }
    }
    for (const id of this.pending) {
      const task = this.tasks.get(id);
      if (task && task.resourceKey === resourceKey) {
        return true;
      }
    }
    for (const id of this.suspended) {
      const task = this.tasks.get(id);
      if (task && task.resourceKey === resourceKey) {
        return true;
      }
    }
    return false;
  }

  async enqueue(task: TTask): Promise<TTask> {
    if (this.pending.length + this.running.size >= this.maxQueued) {
      throw new JobQueueError('QUEUE_FULL', `Task queue is full (maximum ${this.maxQueued} queued/running tasks).`);
    }

    const timestamp = this.now();
    task.status = 'queued';
    task.phase = task.phase || 'queued';
    task.statusText = task.statusText || 'Queued';
    task.updatedAt = timestamp;
    if (!task.createdAt) {
      task.createdAt = timestamp;
    }

    this.tasks.set(task.id, task);
    this.pending.push(task.id);

    try {
      await this.emitTransition(task, { durable: true });
    } catch (error: unknown) {
      // Roll back queue state if durable persistence fails so memory never diverges from IDB.
      const idx = this.pending.indexOf(task.id);
      if (idx !== -1) {
        this.pending.splice(idx, 1);
      }
      this.tasks.delete(task.id);
      throw error;
    }

    await this.syncAlarm();
    this.pump();
    return task;
  }

  /**
   * Restores non-terminal tasks after an MV3 Service Worker restart.
   * - `waiting_user_action` tasks stay parked in `suspended` until `resume(taskId)` is explicitly called.
   * - `queued` or `running` tasks are re-queued with `phase: 'queued'` and `statusText: 'Resuming…'`.
   */
  async restore(persistedTasks: readonly TTask[]): Promise<void> {
    const ordered = [...persistedTasks].sort((a, b) => a.createdAt - b.createdAt);
    const timestamp = this.now();

    for (const task of ordered) {
      this.tasks.set(task.id, task);

      if (isTerminalStatus(task.status)) {
        continue;
      }

      if (task.status === 'waiting_user_action') {
        this.suspended.add(task.id);
        continue;
      }

      if (task.status === 'queued' || task.status === 'running') {
        if (!this.pending.includes(task.id) && !this.running.has(task.id)) {
          task.status = 'queued';
          task.phase = 'queued';
          task.statusText = 'Resuming…';
          task.updatedAt = timestamp;
          this.pending.push(task.id);
          await this.emitTransition(task, { durable: true });
        }
      }
    }

    await this.syncAlarm();
    this.pump();
  }

  /** Parks a task in `waiting_user_action` (works both in-flight and when called directly). */
  async suspend(taskId: string, patch: Partial<TTask> = {}): Promise<TTask> {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new JobQueueError('TASK_NOT_FOUND', `Task '${taskId}' not found.`);
    }
    if (isTerminalStatus(task.status)) {
      throw new JobQueueError('INVALID_STATE', `Cannot suspend terminal task '${taskId}'.`);
    }

    const pendingIdx = this.pending.indexOf(taskId);
    if (pendingIdx !== -1) {
      this.pending.splice(pendingIdx, 1);
    }

    Object.assign(task, patch, {
      status: 'waiting_user_action' as const,
      updatedAt: this.now()
    });
    if (!this.running.has(taskId)) {
      this.suspended.add(taskId);
    }

    await this.emitTransition(task, { durable: true });
    await this.syncAlarm();
    return task;
  }

  /**
   * Resumes a `waiting_user_action` task:
   * - If still in-flight (SW stayed alive), transitions status back to `running`.
   * - If parked after SW restart, moves it back to `pending` as `queued` and pumps the queue.
   */
  async resume(taskId: string, patch: Partial<TTask> = {}): Promise<TTask> {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new JobQueueError('TASK_NOT_FOUND', `Task '${taskId}' not found.`);
    }
    if (task.status !== 'waiting_user_action') {
      throw new JobQueueError('INVALID_STATE', `Task '${taskId}' is not waiting for user action.`);
    }

    if (this.running.has(taskId)) {
      Object.assign(task, patch, {
        status: 'running' as const,
        updatedAt: this.now()
      });
      await this.emitTransition(task, { durable: true });
      await this.syncAlarm();
      return task;
    }

    this.suspended.delete(taskId);
    Object.assign(task, patch, {
      status: 'queued' as const,
      phase: 'queued',
      statusText: 'Resuming…',
      updatedAt: this.now()
    });
    if (!this.pending.includes(taskId)) {
      this.pending.push(taskId);
    }

    await this.emitTransition(task, { durable: true });
    await this.syncAlarm();
    this.pump();
    return task;
  }

  async cancel(taskId: string, reason = 'Stopped by user.'): Promise<boolean> {
    const task = this.tasks.get(taskId);
    if (!task || isTerminalStatus(task.status)) {
      return false;
    }

    const runningJob = this.running.get(taskId);
    if (runningJob) {
      runningJob.cancelRequested = true;
      runningJob.cancelReason = reason;
      task.phase = 'cancelling';
      task.statusText = 'Stopping…';
      task.updatedAt = this.now();
      // Abort synchronously BEFORE awaiting emitTransition() so live waiters (e.g., InteractionGate
      // consent/confirmation listeners) detach immediately before any IDB/IPC broadcast latency.
      if (!runningJob.controller.signal.aborted) {
        runningJob.controller.abort(new DOMException(reason, 'AbortError'));
      }
      await this.emitTransition(task, { durable: true });
      return true;
    }

    const pendingIdx = this.pending.indexOf(taskId);
    if (pendingIdx !== -1) {
      this.pending.splice(pendingIdx, 1);
    }
    this.suspended.delete(taskId);

    const timestamp = this.now();
    task.status = 'cancelled';
    task.phase = 'cancelled';
    task.statusText = reason;
    task.error = reason;
    task.updatedAt = timestamp;
    task.completedAt = timestamp;

    await this.emitTransition(task, { durable: true });
    await this.syncAlarm();
    this.notifyIdleIfDrained();
    this.pump();
    return true;
  }

  async syncAlarm(): Promise<void> {
    const api = this.resolveAlarmsApi();
    if (!api) {
      return;
    }
    const shouldBeActive = this.activeCount() > 0;
    try {
      if (shouldBeActive) {
        await api.create(this.alarmName, { periodInMinutes: this.alarmPeriodMinutes });
        this.alarmActive = true;
      } else if (this.alarmActive || typeof api.clear === 'function') {
        await api.clear(this.alarmName);
        this.alarmActive = false;
      }
    } catch (error: unknown) {
      console.warn('WukongMind: failed to sync wake-up alarm:', error instanceof Error ? error.message : String(error));
    }
  }

  async handleAlarm(alarm: { name: string }): Promise<boolean> {
    if (alarm.name !== this.alarmName) {
      return false;
    }
    await this.syncAlarm();
    this.pump();
    return true;
  }

  waitForIdle(): Promise<void> {
    if (this.running.size === 0 && this.pending.length === 0) {
      return Promise.resolve();
    }
    const deferred = Promise.withResolvers<void>();
    this.idleWaiters.push(deferred);
    return deferred.promise;
  }

  private notifyIdleIfDrained(): void {
    if (this.running.size > 0 || this.pending.length > 0) {
      return;
    }
    while (this.idleWaiters.length > 0) {
      const waiter = this.idleWaiters.shift();
      waiter?.resolve();
    }
  }

  private isResourceRunning(resourceKey: string): boolean {
    for (const entry of this.running.values()) {
      if (entry.task.resourceKey === resourceKey) {
        return true;
      }
    }
    return false;
  }

  private pump(): void {
    while (this.running.size < this.concurrency && this.pending.length > 0) {
      const nextIdx = this.pending.findIndex(id => {
        const candidate = this.tasks.get(id);
        return candidate !== undefined && !this.isResourceRunning(candidate.resourceKey);
      });

      if (nextIdx === -1) {
        break;
      }

      const [taskId] = this.pending.splice(nextIdx, 1);
      if (!taskId) {
        break;
      }
      const task = this.tasks.get(taskId);
      if (!task || isTerminalStatus(task.status)) {
        continue;
      }

      void this.startTask(task);
    }

    this.notifyIdleIfDrained();
  }

  private async startTask(task: TTask): Promise<void> {
    const controller = new AbortController();
    const settled = Promise.withResolvers<void>();
    const job: RunningJob<TTask> = {
      task,
      controller,
      cancelRequested: false,
      settled
    };
    this.running.set(task.id, job);

    try {
      const startTime = this.now();
      task.status = 'running';
      task.phase = 'running';
      task.statusText = 'Running…';
      if (!task.startedAt) {
        task.startedAt = startTime;
      }
      task.updatedAt = startTime;

      await this.emitTransition(task, { durable: true });
      await this.syncAlarm();

      const helpers: JobRunHelpers<TTask> = {
        signal: controller.signal,
        report: async (patch, options = { durable: false }) => {
          if (controller.signal.aborted || job.cancelRequested || isTerminalStatus(task.status)) {
            throw new DOMException(job.cancelReason ?? 'Task aborted', 'AbortError');
          }
          Object.assign(task, patch, { updatedAt: this.now() });
          await this.emitTransition(task, options);
        },
        suspend: async (patch = {}) => {
          if (controller.signal.aborted || job.cancelRequested || isTerminalStatus(task.status)) {
            throw new DOMException(job.cancelReason ?? 'Task aborted', 'AbortError');
          }
          Object.assign(task, patch, {
            status: 'waiting_user_action' as const,
            updatedAt: this.now()
          });
          await this.emitTransition(task, { durable: true });
          await this.syncAlarm();
        },
        resumeFromSuspend: async (patch = {}) => {
          if (controller.signal.aborted || job.cancelRequested || isTerminalStatus(task.status)) {
            throw new DOMException(job.cancelReason ?? 'Task aborted', 'AbortError');
          }
          Object.assign(task, patch, {
            status: 'running' as const,
            updatedAt: this.now()
          });
          await this.emitTransition(task, { durable: true });
        }
      };

      const finalPatch = await this.runner(task, helpers);
      const endTime = this.now();

      if (job.cancelRequested || controller.signal.aborted) {
        const cancelMsg = job.cancelReason ?? 'Stopped by user.';
        task.status = 'cancelled';
        task.phase = 'cancelled';
        task.statusText = task.statusText === 'Stopping…' ? cancelMsg : task.statusText;
        if (!task.error) {
          task.error = cancelMsg;
        }
        task.updatedAt = endTime;
        task.completedAt = endTime;
      } else {
        if (finalPatch) {
          Object.assign(task, finalPatch);
        }
        if (!isTerminalStatus(task.status)) {
          task.status = 'completed';
          task.phase = 'completed';
        }
        task.updatedAt = endTime;
        task.completedAt = endTime;
      }
      await this.emitTransition(task, { durable: true });
    } catch (error: unknown) {
      const endTime = this.now();
      if (job.cancelRequested || isAbortLikeError(error, controller.signal)) {
        const msg = job.cancelReason ?? (error instanceof Error && error.message ? error.message : 'Stopped by user.');
        task.status = 'cancelled';
        task.phase = 'cancelled';
        task.statusText = msg;
        task.error = msg;
      } else {
        const msg = error instanceof Error && error.message ? error.message : 'Task failed unexpectedly.';
        task.status = 'failed';
        task.phase = 'failed';
        task.statusText = msg;
        task.error = msg;
      }
      task.updatedAt = endTime;
      task.completedAt = endTime;
      try {
        await this.emitTransition(task, { durable: true });
      } catch (persistError: unknown) {
        console.warn(
          'WukongMind: failed to persist terminal task transition:',
          persistError instanceof Error ? persistError.message : String(persistError)
        );
      }
    } finally {
      this.running.delete(task.id);
      await this.syncAlarm();
      this.pump();
      this.notifyIdleIfDrained();
      job.settled.resolve();
    }
  }

  private async emitTransition(task: TTask, options: TransitionOptions): Promise<void> {
    if (!this.onTransition) {
      return;
    }
    await this.onTransition(task, options);
  }
}

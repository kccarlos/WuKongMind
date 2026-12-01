import { describe, expect, it } from 'vitest';
import {
  ForumRequestGovernor,
  classifyForumResponse,
  createAbortError,
  isAbortError,
  parseRetryAfterMs
} from '../../src/services/sites/governor';
import { ForumAdapterError } from '../../src/shared/sites/shapes';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

describe('services/sites/governor: ForumRequestGovernor & classifyForumResponse', () => {
  it('parses Retry-After delta-seconds and HTTP-date values safely', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    expect(parseRetryAfterMs('5', now)).toBe(5_000);
    expect(parseRetryAfterMs('0', now)).toBe(0);
    expect(parseRetryAfterMs('1.5', now)).toBe(1_500);
    expect(parseRetryAfterMs('Tue, 01 Dec 2026 12:00:12 GMT', now)).toBe(12_000);
    expect(parseRetryAfterMs('Tue, 01 Dec 2026 11:59:50 GMT', now)).toBe(0);
    expect(parseRetryAfterMs('invalid-header', now)).toBeNull();
    expect(parseRetryAfterMs(null, now)).toBeNull();
  });

  it('isolates different hosts while enforcing per-host maxConcurrency and minIntervalMs pacing', async () => {
    let clock = 1_000;
    const sleeps: number[] = [];
    const startTimes = new Map<string, number[]>();
    let activeHostA = 0;
    let peakHostA = 0;
    let activeHostB = 0;
    let bothActiveSimultaneously = false;

    const governor = new ForumRequestGovernor({
      maxConcurrency: 1,
      minIntervalMs: 500,
      nowImpl: () => clock,
      sleepImpl: async ms => {
        sleeps.push(ms);
        clock += ms;
      },
      fetchImpl: async input => {
        const url = new URL(String(input));
        const list = startTimes.get(url.host) ?? [];
        list.push(clock);
        startTimes.set(url.host, list);

        if (url.host === 'host-a.example') {
          activeHostA += 1;
          peakHostA = Math.max(peakHostA, activeHostA);
          if (activeHostB > 0) {
            bothActiveSimultaneously = true;
          }
          await Promise.resolve();
          activeHostA -= 1;
        } else {
          activeHostB += 1;
          if (activeHostA > 0) {
            bothActiveSimultaneously = true;
          }
          await Promise.resolve();
          activeHostB -= 1;
        }
        return jsonResponse({ ok: true });
      }
    });

    await Promise.all([
      governor.fetch('https://host-a.example/1'),
      governor.fetch('https://host-a.example/2'),
      governor.fetch('https://host-b.example/1')
    ]);

    expect(peakHostA).toBe(1);
    expect(bothActiveSimultaneously).toBe(true);
    expect(sleeps).toContain(500);
    expect(startTimes.get('host-a.example')).toEqual([1_000, 1_500]);
    expect(governor.getHostInFlightCount('host-a.example')).toBe(0);
    expect(governor.getHostInFlightCount('host-b.example')).toBe(0);
  });

  it('retries 429 honoring delta-seconds and HTTP-date Retry-After, caps delay, and pushes backoff to queued waiters', async () => {
    let clock = Date.parse('2026-12-01T12:00:00Z');
    const retryEvents: Array<{ status: number; attempt: number; delayMs: number }> = [];
    let callIndex = 0;
    const secondReqStarts: number[] = [];

    const governor = new ForumRequestGovernor({
      maxConcurrency: 1,
      minIntervalMs: 0,
      maxRateLimitRetries: 3,
      minRetryDelayMs: 1_000,
      maxRetryDelayMs: 10_000,
      nowImpl: () => clock,
      sleepImpl: async ms => {
        clock += ms;
      },
      onRetry: evt => {
        retryEvents.push({ status: evt.status, attempt: evt.attempt, delayMs: evt.delayMs });
      },
      fetchImpl: async input => {
        const url = String(input);
        if (url.endsWith('/second')) {
          secondReqStarts.push(clock);
          return jsonResponse({ ok: 'second' });
        }
        callIndex += 1;
        if (callIndex === 1) {
          return new Response('Too many requests', { status: 429, headers: { 'retry-after': '3' } });
        }
        if (callIndex === 2) {
          // HTTP-date 30s ahead -> capped at maxRetryDelayMs (10_000)
          const futureDate = new Date(clock + 30_000).toUTCString();
          return new Response('Too many requests', { status: 429, headers: { 'retry-after': futureDate } });
        }
        return jsonResponse({ ok: 'first' });
      }
    });

    const p1 = governor.fetch('https://rate.example/first');
    const p2 = governor.fetch('https://rate.example/second');
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(retryEvents).toEqual([
      { status: 429, attempt: 1, delayMs: 3_000 },
      { status: 429, attempt: 2, delayMs: 10_000 }
    ]);
    // Queued second request respected host backoff pushed during release of the first 429!
    expect(secondReqStarts[0]).toBeGreaterThanOrEqual(Date.parse('2026-12-01T12:00:03Z'));
    expect(governor.getHostInFlightCount('rate.example')).toBe(0);
  });

  it('retries 5xx responses with exponential backoff and stops after maxServerRetries', async () => {
    let clock = 0;
    const delays: number[] = [];
    let calls = 0;

    const governor = new ForumRequestGovernor({
      minIntervalMs: 0,
      maxServerRetries: 2,
      baseServerDelayMs: 1_000,
      nowImpl: () => clock,
      sleepImpl: async ms => {
        delays.push(ms);
        clock += ms;
      },
      fetchImpl: async () => {
        calls += 1;
        if (calls <= 2) {
          return new Response('Bad gateway', { status: 502 });
        }
        return jsonResponse({ recovered: true });
      }
    });

    const res = await governor.fetch('https://flaky.example/api');
    expect(res.status).toBe(200);
    expect(calls).toBe(3);
    expect(delays).toEqual([1_000, 2_000]);
    expect(governor.getHostInFlightCount('flaky.example')).toBe(0);
  });

  it('aborts cleanly across pre-aborted, queued, sleeping, and in-flight states without leaking slots or retrying', async () => {
    // 1. Pre-aborted signal
    let fetchCalls = 0;
    const preAborted = new AbortController();
    preAborted.abort();

    const gov1 = new ForumRequestGovernor({
      maxConcurrency: 1,
      minIntervalMs: 0,
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({});
      }
    });
    await expect(gov1.fetch('https://abort.example/pre', { signal: preAborted.signal })).rejects.toThrow();
    expect(fetchCalls).toBe(0);
    expect(gov1.getHostInFlightCount('abort.example')).toBe(0);

    // 2. Queued waiter aborted while first request holds the slot
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });

    const gov2 = new ForumRequestGovernor({
      maxConcurrency: 1,
      minIntervalMs: 0,
      fetchImpl: async input => {
        if (String(input).endsWith('/hold')) {
          await firstGate;
        }
        return jsonResponse({ url: String(input) });
      }
    });

    const pHold = gov2.fetch('https://abort.example/hold');
    const queuedController = new AbortController();
    const pQueued = gov2.fetch('https://abort.example/queued', { signal: queuedController.signal });
    queuedController.abort();
    await expect(pQueued).rejects.toSatisfy(isAbortError);

    releaseFirst();
    const holdRes = await pHold;
    expect(holdRes.status).toBe(200);
    expect(gov2.getHostInFlightCount('abort.example')).toBe(0);

    // 3. Aborted during backoff sleep (429) -> never retries
    let sleepStarted!: () => void;
    const sleepReady = new Promise<void>(resolve => {
      sleepStarted = resolve;
    });
    const sleepController = new AbortController();
    let sleepFetchCalls = 0;

    const gov3 = new ForumRequestGovernor({
      maxConcurrency: 1,
      minIntervalMs: 0,
      maxRateLimitRetries: 3,
      sleepImpl: (_ms, signal) =>
        new Promise((_resolve, reject) => {
          sleepStarted();
          signal?.addEventListener('abort', () => reject(createAbortError()), { once: true });
        }),
      fetchImpl: async () => {
        sleepFetchCalls += 1;
        return new Response('limit', { status: 429 });
      }
    });

    const pSleep = gov3.fetch('https://abort.example/sleep', { signal: sleepController.signal });
    await sleepReady;
    sleepController.abort();
    await expect(pSleep).rejects.toSatisfy(isAbortError);
    expect(sleepFetchCalls).toBe(1);
    expect(gov3.getHostInFlightCount('abort.example')).toBe(0);

    // 4. Aborted while in-flight -> releases slot and never retries
    let inFlightStarted!: () => void;
    const inFlightReady = new Promise<void>(resolve => {
      inFlightStarted = resolve;
    });
    const inFlightController = new AbortController();
    let inFlightCalls = 0;
    const gov4 = new ForumRequestGovernor({
      maxConcurrency: 1,
      minIntervalMs: 0,
      fetchImpl: async (_input, init) => {
        inFlightCalls += 1;
        inFlightStarted();
        return new Promise<Response>((_resolve, reject) => {
          if (init?.signal?.aborted) {
            reject(createAbortError());
            return;
          }
          init?.signal?.addEventListener('abort', () => reject(createAbortError()), { once: true });
        });
      }
    });
    const pInFlight = gov4.fetch('https://abort.example/inflight', { signal: inFlightController.signal });
    await inFlightReady;
    inFlightController.abort();
    await expect(pInFlight).rejects.toSatisfy(isAbortError);
    expect(inFlightCalls).toBe(1);
    expect(governorInFlightZero(gov4, 'abort.example')).toBe(true);
  });

  it('classifies forum responses and throws typed ForumAdapterError from fetchJson', async () => {
    expect(
      classifyForumResponse(
        {
          status: 403,
          ok: false,
          url: 'https://f.example/t/1.json',
          redirected: false,
          contentType: 'text/html',
          body: '<html>Just a moment... cf-chl-opt</html>'
        },
        'https://f.example'
      )
    ).toBe('challenge');

    expect(
      classifyForumResponse(
        { status: 200, ok: true, url: 'https://f.example/login', redirected: true, contentType: 'text/html', body: '<html>Login</html>' },
        'https://f.example'
      )
    ).toBe('login_required');

    const gov = new ForumRequestGovernor({
      minIntervalMs: 0,
      maxRateLimitRetries: 0,
      fetchImpl: async input => {
        const u = String(input);
        if (u.endsWith('/401')) return new Response('{"error_type":"not_logged_in"}', { status: 401 });
        if (u.endsWith('/404')) return new Response('Not found', { status: 404 });
        if (u.endsWith('/badjson')) return new Response('{broken', { status: 200, headers: { 'content-type': 'application/json' } });
        return new Response('<html>Checking your browser</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      }
    });

    await expect(gov.fetchJson('https://f.example/401', 'https://f.example')).rejects.toMatchObject({
      name: 'ForumAdapterError',
      code: 'LOGIN_REQUIRED',
      needsUserAction: true
    });
    await expect(gov.fetchJson('https://f.example/404', 'https://f.example')).rejects.toMatchObject({
      code: 'NOT_FOUND'
    });
    await expect(gov.fetchJson('https://f.example/badjson', 'https://f.example')).rejects.toMatchObject({
      code: 'INVALID_RESPONSE'
    });
    await expect(gov.fetchJson('https://f.example/cf', 'https://f.example')).rejects.toBeInstanceOf(ForumAdapterError);
  });

  it('rejects garbage Retry-After values, clamps delta-seconds overflow to finite bounds, and supports RFC 850 / asctime HTTP-dates (D5)', async () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    expect(parseRetryAfterMs('-5', now)).toBeNull();
    expect(parseRetryAfterMs('invalid 1', now)).toBeNull();
    expect(parseRetryAfterMs('retry 2099', now)).toBeNull();
    expect(parseRetryAfterMs('foo 2027', now)).toBeNull();
    expect(parseRetryAfterMs('Tuesday, 01-Dec-26 12:00:10 GMT', now)).toBe(10_000);
    expect(parseRetryAfterMs('Tue Dec  1 12:00:15 2026', now)).toBe(15_000);

    const overflowMs = parseRetryAfterMs('9'.repeat(308), now, 60_000);
    expect(Number.isFinite(overflowMs)).toBe(true);
    expect(overflowMs).toBe(60_000);

    // Non-finite nowMs falls back to Date.now() instead of returning NaN
    const nanNowMs = parseRetryAfterMs('Thu, 14 May 2026 12:00:10 GMT', Number.NaN);
    expect(nanNowMs).not.toBeNull();
    expect(Number.isFinite(nanNowMs)).toBe(true);

    // Full governor flow falls back to exponential backoff on garbage Retry-After and clamps 429 overflow retryAfterMs
    let clock = now;
    const sleeps: number[] = [];
    let attempt = 0;
    const gov = new ForumRequestGovernor({
      minIntervalMs: 0,
      maxRateLimitRetries: 2,
      baseDelayMs: 2_000,
      minRetryDelayMs: 500,
      maxRetryDelayMs: 10_000,
      nowImpl: () => clock,
      sleepImpl: async ms => {
        sleeps.push(ms);
        clock += ms;
      },
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) return new Response('limit', { status: 429, headers: { 'retry-after': '-5' } });
        if (attempt === 2) return new Response('limit', { status: 429, headers: { 'retry-after': 'retry 2099' } });
        return new Response('limit', { status: 429, headers: { 'retry-after': '9'.repeat(308) } });
      }
    });

    let caught: unknown;
    try {
      await gov.fetchJson('https://retry.example/api');
    } catch (err) {
      caught = err;
    }
    expect(sleeps).toEqual([2_000, 4_000]);
    expect(caught).toBeInstanceOf(ForumAdapterError);
    expect((caught as ForumAdapterError).code).toBe('RATE_LIMITED');
    expect((caught as ForumAdapterError).retryAfterMs).toBe(10_000);
  });

  it('does not poison nextStartAt when a pacing waiter aborts (D11) and guards NaN/<=0 options against deadlock (D12)', async () => {
    // D11: aborted pacing waiter rolls back nextStartAt
    let clock = 1_000;
    let releasePacingSleep!: () => void;
    let pacingSleepStarted!: () => void;
    const pacingReady = new Promise<void>(resolve => {
      pacingSleepStarted = resolve;
    });
    const reqStarts: number[] = [];

    const gov = new ForumRequestGovernor({
      maxConcurrency: 1,
      minIntervalMs: 500,
      nowImpl: () => clock,
      sleepImpl: (ms, signal) =>
        new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(createAbortError());
            return;
          }
          pacingSleepStarted();
          const onAbort = (): void => reject(createAbortError());
          signal?.addEventListener('abort', onAbort, { once: true });
          releasePacingSleep = () => {
            signal?.removeEventListener('abort', onAbort);
            clock += ms;
            resolve();
          };
        }),
      fetchImpl: async () => {
        reqStarts.push(clock);
        return jsonResponse({ ok: true });
      }
    });

    await gov.fetch('https://pace.example/1');
    expect(reqStarts).toEqual([1_000]);

    const abortController = new AbortController();
    const abortedReq = gov.fetch('https://pace.example/2', { signal: abortController.signal });
    await pacingReady;
    abortController.abort();
    await expect(abortedReq).rejects.toSatisfy(isAbortError);

    // Advance clock to t=1500 (exact original nextStartAt); req 3 must run immediately with ZERO phantom delay!
    clock = 1_500;
    const thirdRes = await gov.fetch('https://pace.example/3');
    expect(thirdRes.status).toBe(200);
    expect(reqStarts).toEqual([1_000, 1_500]);
    expect(typeof releasePacingSleep).toBe('function');

    // D12: NaN / <=0 options never deadlock
    const nanGov = new ForumRequestGovernor({
      maxConcurrency: Number.NaN,
      minIntervalMs: Number.NaN,
      maxRetryDelayMs: Number.NaN,
      fetchImpl: async () => jsonResponse({ ok: true })
    });
    const okRes = await nanGov.fetch('https://nan.example/ping');
    expect(okRes.status).toBe(200);
    expect(nanGov.getHostInFlightCount('nan.example')).toBe(0);
  });
});

function governorInFlightZero(gov: ForumRequestGovernor, host: string): boolean {
  return gov.getHostInFlightCount(host) === 0;
}

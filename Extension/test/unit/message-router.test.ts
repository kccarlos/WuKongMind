import { describe, expect, it, vi } from 'vitest';
import {
  broadcast,
  CONTENT_SCRIPT_ROUTES,
  classifyMessageSender,
  createMessageRouter,
  respondAsync,
  sanitizeErrorMessage
} from '@/background/message-router';
import type { MessageResponse } from '@/shared/types/messages';
import { contentScriptSender, EXTENSION_PAGE_SENDER, TEST_EXTENSION_ID } from './_helpers/senders';

const DUMMY_SENDER = EXTENSION_PAGE_SENDER;

describe('MV3 message-router.ts', () => {
  it('dispatches known async routes, returns true synchronously, and preserves sync turn before first await', async () => {
    let ranSynchronously = false;
    const router = createMessageRouter({
      ping: async () => {
        ranSynchronously = true;
        await Promise.resolve();
        return { pong: true };
      }
    });

    const response = await new Promise<MessageResponse>(resolve => {
      const keepOpen = router({ action: 'ping' }, DUMMY_SENDER, resolve);
      expect(keepOpen).toBe(true);
      expect(ranSynchronously).toBe(true);
    });

    expect(response).toEqual({ success: true, data: { pong: true } });
  });

  it('rejects prototype keys, malformed requests, and unknown/broadcast actions synchronously without calling sendResponse', () => {
    const router = createMessageRouter({
      ping: () => ({ ok: true })
    });

    const sendResponse = vi.fn();
    const invalidRequests: unknown[] = [
      null,
      undefined,
      'ping',
      42,
      [],
      {},
      new Date(),
      { action: '' },
      { action: 123 },
      { action: 'toString' },
      { action: '__proto__' },
      { action: 'constructor' },
      { action: 'valueOf' },
      { action: 'hasOwnProperty' },
      { action: 'taskStream', taskId: '1', delta: 'hi' },
      Object.create({ action: 'ping' })
    ];

    for (const req of invalidRequests) {
      expect(router(req, DUMMY_SENDER, sendResponse)).toBe(false);
    }
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('sanitizes errors, strips stacks and secrets, preserves error.code, and handles closed sendResponse safely', async () => {
    const errWithCode = Object.assign(
      new Error('Failed with Bearer secret-token-123 and sk-ant-1234567890abcdef and x-api-key: topsecret\n    at secret.ts:10:5'),
      { code: 'AUTH_FAILED' }
    );

    const res1 = await new Promise<MessageResponse>(resolve => {
      respondAsync(async () => {
        throw errWithCode;
      }, resolve);
    });

    expect(res1.success).toBe(false);
    if (!res1.success) {
      expect(res1.code).toBe('AUTH_FAILED');
      expect(res1.error).not.toContain('secret-token-123');
      expect(res1.error).not.toContain('sk-ant-1234567890abcdef');
      expect(res1.error).not.toContain('topsecret');
      expect(res1.error).not.toContain('secret.ts:10:5');
      expect('stack' in res1).toBe(false);
    }

    // Sync throw inside handler is caught cleanly.
    const res2 = await new Promise<MessageResponse>(resolve => {
      respondAsync(() => {
        throw new Error('Sync failure');
      }, resolve);
    });
    expect(res2).toEqual({ success: false, error: 'Sync failure' });

    // Closed sendResponse channel must not cause unhandled rejection.
    expect(() =>
      respondAsync(
        async () => ({ ok: true }),
        () => {
          throw new Error('Port closed');
        }
      )
    ).not.toThrow();

    expect(sanitizeErrorMessage(new Error('AIzaSySecretKey1234567890'))).toBe('[REDACTED]');
    expect(sanitizeErrorMessage(null)).toBe('Unexpected error');
  });

  it('R2: redacts multi-cookie headers, Authorization Basic/Bearer credentials, and URL query/userinfo/hash secrets', () => {
    const cookieMsg = sanitizeErrorMessage(new Error('Cookie: sid=abc123; csrf=xyz789; theme=dark'));
    expect(cookieMsg).toBe('Cookie: [REDACTED]');
    expect(cookieMsg).not.toContain('abc123');
    expect(cookieMsg).not.toContain('xyz789');

    const basicMsg = sanitizeErrorMessage(new Error('Authorization: Basic dXNlcjpwYXNz failed'));
    expect(basicMsg).toBe('Authorization: Basic [REDACTED] failed');
    expect(basicMsg).not.toContain('dXNlcjpwYXNz');

    const shortBearerMsg = sanitizeErrorMessage(new Error('Authorization: Bearer sk-short1 failed'));
    expect(shortBearerMsg).toBe('Authorization: Bearer [REDACTED] failed');
    expect(shortBearerMsg).not.toContain('sk-short1');

    const httpsQueryMsg = sanitizeErrorMessage(new Error('Fetch https://api.example.com?key=secret999&a=1 failed'));
    expect(httpsQueryMsg).not.toContain('secret999');
    expect(httpsQueryMsg).toContain('key=[REDACTED]');
    expect(httpsQueryMsg).toContain('a=1');

    const wssQueryMsg = sanitizeErrorMessage(new Error('Fetch wss://api.example.com/ws?api_key=secret999 failed'));
    expect(wssQueryMsg).not.toContain('secret999');
    expect(wssQueryMsg).toContain('api_key=[REDACTED]');

    const userinfoAndHashMsg = sanitizeErrorMessage(
      new Error('Fetch https://admin:superpass@api.example.com/cb#access_token=tok999 failed')
    );
    expect(userinfoAndHashMsg).not.toContain('superpass');
    expect(userinfoAndHashMsg).not.toContain('tok999');
    expect(userinfoAndHashMsg).toContain('admin:[REDACTED]@api.example.com');
    expect(userinfoAndHashMsg).toContain('#access_token=[REDACTED]');
  });

  it('broadcasts safely, swallows expected no-receiver errors silently, and warns on unexpected errors', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const okRuntime = { sendMessage: vi.fn(async () => undefined) };
    await broadcast({ action: 'taskStream', taskId: 't1', delta: 'hello' }, okRuntime);
    expect(okRuntime.sendMessage).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();

    const noReceiver = {
      sendMessage: vi.fn(async () => {
        throw new Error('Could not establish connection. Receiving end does not exist.');
      })
    };
    await broadcast({ action: 'watchUpdated', watchedId: 'w1' }, noReceiver);
    expect(warnSpy).not.toHaveBeenCalled();

    const portClosed = {
      sendMessage: vi.fn(async () => {
        throw new Error('The message port closed before a response was received.');
      })
    };
    await broadcast({ action: 'userScriptsUpdated' }, portClosed);
    expect(warnSpy).not.toHaveBeenCalled();

    const unexpected = {
      sendMessage: vi.fn(async () => {
        throw new Error('Unexpected IPC failure with sk-1234567890abcdef');
      })
    };
    await broadcast({ action: 'userScriptsUpdated' }, unexpected);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[1])).not.toContain('sk-1234567890abcdef');

    // Undefined runtime safely no-ops.
    await broadcast({ action: 'userScriptsUpdated' }, undefined);
  });
});

describe('message-router sender checks', () => {
  const OTHER_ID = 'otherextensionidotherextensionid';

  it('classifies extension pages, content scripts and foreign senders', () => {
    expect(classifyMessageSender(EXTENSION_PAGE_SENDER, TEST_EXTENSION_ID)).toBe('extensionPage');
    expect(classifyMessageSender(contentScriptSender(3, 'https://example.com/a'), TEST_EXTENSION_ID)).toBe('contentScript');
    // An extension page opened in a tab is still an extension page.
    expect(classifyMessageSender({ ...EXTENSION_PAGE_SENDER, tab: { id: 4 } as chrome.tabs.Tab }, TEST_EXTENSION_ID)).toBe('extensionPage');
    expect(classifyMessageSender({ id: OTHER_ID, url: `chrome-extension://${OTHER_ID}/x.html` }, TEST_EXTENSION_ID)).toBe('foreign');
    expect(classifyMessageSender({}, TEST_EXTENSION_ID)).toBe('foreign');
    expect(
      classifyMessageSender({ id: TEST_EXTENSION_ID, url: `chrome-extension://${TEST_EXTENSION_ID}.evil.test/` }, TEST_EXTENSION_ID)
    ).toBe('contentScript');
  });

  it('ignores messages from other extensions and lets extension pages call every route', async () => {
    const getConfig = vi.fn(() => ({ ok: true }));
    const router = createMessageRouter({ getConfig }, { extensionId: TEST_EXTENSION_ID });
    const sendResponse = vi.fn();
    expect(router({ action: 'getConfig' }, { id: OTHER_ID }, sendResponse)).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();
    expect(getConfig).not.toHaveBeenCalled();
    const response = await new Promise<MessageResponse>(resolve => {
      expect(router({ action: 'getConfig' }, EXTENSION_PAGE_SENDER, resolve)).toBe(true);
    });
    expect(response.success).toBe(true);
  });

  it('limits content scripts to CONTENT_SCRIPT_ROUTES', async () => {
    expect([...CONTENT_SCRIPT_ROUTES]).toEqual(['spaNavigated']);
    const getConfig = vi.fn(() => ({ ok: true }));
    const spaNavigated = vi.fn(() => ({ ok: true }));
    const router = createMessageRouter({ getConfig, spaNavigated }, { extensionId: TEST_EXTENSION_ID });
    const sendResponse = vi.fn();
    expect(router({ action: 'getConfig' }, contentScriptSender(5), sendResponse)).toBe(false);
    expect(getConfig).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'FORBIDDEN' }));
    const spa = await new Promise<MessageResponse>(resolve => {
      expect(router({ action: 'spaNavigated', payload: {} }, contentScriptSender(5), resolve)).toBe(true);
    });
    expect(spa.success).toBe(true);
    expect(spaNavigated).toHaveBeenCalledTimes(1);
  });
});

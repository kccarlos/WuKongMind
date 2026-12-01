import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildLocalModelDnrRule,
  DEFAULT_LOCAL_MODEL_DOMAINS,
  type DnrApiLike,
  extractCustomLocalHosts,
  filterGrantedHosts,
  LOCAL_MODEL_RULE_ID,
  type PermissionsApiLike,
  syncLocalModelDnrRule
} from '@/background/dnr-headers';

const ROOT = resolve(import.meta.dirname, '..', '..');

describe('Local model DNR Origin-header stripping (dnr-headers.ts)', () => {
  it('builds exact MV3 rule ID 1 scoped to initiatorDomains: [extensionId] and xmlhttprequest/other only', () => {
    const rule = buildLocalModelDnrRule('ext-id-123');
    expect(rule).toEqual({
      id: LOCAL_MODEL_RULE_ID,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'origin', operation: 'remove' }]
      },
      condition: {
        initiatorDomains: ['ext-id-123'],
        requestDomains: ['localhost', '127.0.0.1'],
        resourceTypes: ['xmlhttprequest', 'other']
      }
    });
    expect(rule.condition.resourceTypes).not.toContain('main_frame');
    expect(rule.condition.resourceTypes).not.toContain('sub_frame');
  });

  it('matches manifest.json declarativeNetRequestWithHostAccess and loopback host_permissions', () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, 'manifest.json'), 'utf8'));
    expect(manifest.permissions).toContain('declarativeNetRequestWithHostAccess');
    expect(manifest.permissions).not.toContain('declarativeNetRequest');
    for (const domain of DEFAULT_LOCAL_MODEL_DOMAINS) {
      expect(manifest.host_permissions).toContain(`http://${domain}/*`);
    }
  });

  it('extracts custom non-loopback ollama/lmstudio hosts cleanly and ignores invalid or non-local providers', () => {
    const hosts = extractCustomLocalHosts({
      ollama: { baseUrl: 'http://LAN-Box.local:11434/' },
      lmstudio: { baseUrl: 'https://llm.internal:8443/v1' },
      openai: { baseUrl: 'https://should-be-ignored.example.com/v1' }
    });
    expect(hosts).toEqual(['lan-box.local', 'llm.internal']);

    expect(
      extractCustomLocalHosts({
        ollama: { baseUrl: 'http://localhost:11434' },
        lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1' }
      })
    ).toEqual([]);

    expect(
      extractCustomLocalHosts({
        ollama: { baseUrl: 'ftp://bad.example.com' },
        lmstudio: { baseUrl: 'not a url' }
      })
    ).toEqual([]);

    expect(
      extractCustomLocalHosts({
        ollama: { baseUrl: 'http://[::1]:11434' }
      })
    ).toEqual(['::1']);
  });

  it('fails closed in filterGrantedHosts and enforces exact HTTP-vs-HTTPS scheme matching', async () => {
    expect(await filterGrantedHosts(['lan.local'], undefined)).toEqual([]);

    const throwingPerms: PermissionsApiLike = {
      contains: vi.fn(async () => {
        throw new Error('permission error');
      })
    };
    expect(await filterGrantedHosts(['lan.local'], throwingPerms)).toEqual([]);

    const grantedOrigins = new Set<string>(['http://ollama.internal/*']);
    const perms: PermissionsApiLike = {
      contains: vi.fn(async ({ origins }) => Boolean(origins?.[0] && grantedOrigins.has(origins[0])))
    };

    const dynamicRules: chrome.declarativeNetRequest.Rule[] = [];
    const dnr: DnrApiLike = {
      getDynamicRules: vi.fn(async () => [...dynamicRules]),
      updateDynamicRules: vi.fn(async ({ removeRuleIds, addRules }) => {
        if (removeRuleIds) {
          for (const id of removeRuleIds) {
            const idx = dynamicRules.findIndex(r => r.id === id);
            if (idx >= 0) {
              dynamicRules.splice(idx, 1);
            }
          }
        }
        if (addRules) {
          dynamicRules.push(...addRules);
        }
      })
    };

    // HTTPS config MUST NOT match an HTTP-only grant!
    const res1 = await syncLocalModelDnrRule({
      extensionId: 'ext-1',
      secrets: { ollama: { baseUrl: 'https://ollama.internal:8443' } },
      permissions: perms,
      dnr
    });
    expect(res1.updated).toBe(true);
    expect(res1.requestDomains).toEqual(['localhost', '127.0.0.1']);

    // Once HTTPS origin is granted, ollama.internal enters requestDomains.
    grantedOrigins.add('https://ollama.internal/*');
    const res2 = await syncLocalModelDnrRule({
      extensionId: 'ext-1',
      secrets: { ollama: { baseUrl: 'https://ollama.internal:8443' } },
      permissions: perms,
      dnr
    });
    expect(res2.updated).toBe(true);
    expect(res2.requestDomains).toEqual(['localhost', '127.0.0.1', 'ollama.internal']);
  });

  it('is idempotent on repeated syncs and preserves unrelated dynamic rule IDs', async () => {
    const unrelatedRule: chrome.declarativeNetRequest.Rule = {
      id: 99,
      priority: 1,
      action: { type: 'block' },
      condition: { urlFilter: 'example.invalid' }
    };
    const rules: chrome.declarativeNetRequest.Rule[] = [unrelatedRule];

    const dnr: DnrApiLike = {
      getDynamicRules: vi.fn(async () => [...rules]),
      updateDynamicRules: vi.fn(async ({ removeRuleIds, addRules }) => {
        if (removeRuleIds) {
          for (const id of removeRuleIds) {
            const idx = rules.findIndex(r => r.id === id);
            if (idx >= 0) {
              rules.splice(idx, 1);
            }
          }
        }
        if (addRules) {
          rules.push(...addRules);
        }
      })
    };

    const perms: PermissionsApiLike = { contains: vi.fn(async () => false) };

    const first = await syncLocalModelDnrRule({ extensionId: 'ext-id', secrets: {}, dnr, permissions: perms });
    expect(first.updated).toBe(true);
    expect(dnr.updateDynamicRules).toHaveBeenCalledTimes(1);

    const second = await syncLocalModelDnrRule({ extensionId: 'ext-id', secrets: {}, dnr, permissions: perms });
    expect(second.updated).toBe(false);
    expect(dnr.updateDynamicRules).toHaveBeenCalledTimes(1);

    // Unrelated rule 99 must remain intact.
    expect(rules.find(r => r.id === 99)).toEqual(unrelatedRule);

    // Missing DNR or extensionId gracefully no-ops.
    const noop = await syncLocalModelDnrRule({ extensionId: '', dnr, permissions: perms });
    expect(noop).toEqual({ updated: false, requestDomains: [], rule: null });
  });

  it('serializes concurrent sync calls with max concurrency 1 and recovers after errors', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];

    const makeDnr = (label: string, shouldFail = false): DnrApiLike => ({
      updateDynamicRules: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(`start:${label}`);
        await new Promise(resolveDelay => setTimeout(resolveDelay, 10));
        order.push(`end:${label}`);
        inFlight -= 1;
        if (shouldFail) {
          throw new Error(`boom:${label}`);
        }
      }
    });

    const perms: PermissionsApiLike = { contains: async () => false };

    const p1 = syncLocalModelDnrRule({ extensionId: 'ext', secrets: {}, dnr: makeDnr('first', true), permissions: perms });
    const p2 = syncLocalModelDnrRule({ extensionId: 'ext', secrets: {}, dnr: makeDnr('second'), permissions: perms });
    const p3 = syncLocalModelDnrRule({ extensionId: 'ext', secrets: {}, dnr: makeDnr('third'), permissions: perms });

    await expect(p1).rejects.toThrow('boom:first');
    expect((await p2).updated).toBe(true);
    expect((await p3).updated).toBe(true);

    expect(maxInFlight).toBe(1);
    expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second', 'start:third', 'end:third']);
  });

  it('R5b: strips surrounding IPv6 brackets for DNR requestDomains while checking bracketed origin patterns', async () => {
    const checkedOrigins: string[] = [];
    const perms: PermissionsApiLike = {
      contains: vi.fn(async ({ origins }) => {
        if (origins?.[0]) {
          checkedOrigins.push(origins[0]);
        }
        return origins?.[0] === 'http://[fd00::1]/*';
      })
    };
    const addedRules: chrome.declarativeNetRequest.Rule[] = [];
    const dnr: DnrApiLike = {
      getDynamicRules: vi.fn(async () => []),
      updateDynamicRules: vi.fn(async ({ addRules }) => {
        if (addRules) {
          addedRules.push(...addRules);
        }
      })
    };

    const result = await syncLocalModelDnrRule({
      extensionId: 'ext-ipv6',
      secrets: { ollama: { baseUrl: 'http://[fd00::1]:11434/v1' } },
      permissions: perms,
      dnr
    });

    expect(checkedOrigins).toEqual(['http://[fd00::1]/*']);
    expect(result.updated).toBe(true);
    expect(result.requestDomains).toEqual(['localhost', '127.0.0.1', 'fd00::1']);
    expect(addedRules[0]?.condition.requestDomains).toEqual(['localhost', '127.0.0.1', 'fd00::1']);

    // Direct buildLocalModelDnrRule call also strips any brackets.
    const directRule = buildLocalModelDnrRule('ext-ipv6', ['localhost', '[fd00::1]']);
    expect(directRule.condition.requestDomains).toEqual(['localhost', 'fd00::1']);
  });
});

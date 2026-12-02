// Unit tests for @connect policy, SSRF private/loopback/IPv6/non-canonical IPv4 defenses,
// scheme enforcement, same-site checks, and per-hop redirect validation.

import { describe, expect, it } from 'vitest';
import {
  evaluateConnectPolicy,
  isLocalOrPrivateHost,
  isSameSiteHost,
  isSameSiteUrl,
  parseIPv4ToUint32,
  parseIPv6,
  validateConnectHop,
  validateConnectHostEntry
} from '@/shared/scripts';

describe('connect-policy: @connect rules & SSRF defenses', () => {
  it('defaults to self (registrable same-site) when @connect is empty', () => {
    const allowed = evaluateConnectPolicy({
      targetUrl: 'https://api.example.com/v1/data',
      pageUrl: 'https://www.example.com/thread/1',
      connectHosts: []
    });
    expect(allowed.allowed).toBe(true);

    const blocked = evaluateConnectPolicy({
      targetUrl: 'https://evil.org/steal',
      pageUrl: 'https://www.example.com/thread/1',
      connectHosts: []
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain('not in @connect');
  });

  it('supports exact host and subdomain matching, never matching IP literals with hostname rules', () => {
    expect(
      evaluateConnectPolicy({
        targetUrl: 'https://sub.api.example.org/items',
        connectHosts: ['api.example.org']
      }).allowed
    ).toBe(true);

    expect(
      evaluateConnectPolicy({
        targetUrl: 'https://notapi.example.org/items',
        connectHosts: ['api.example.org']
      }).allowed
    ).toBe(false);

    expect(
      evaluateConnectPolicy({
        targetUrl: 'https://93.184.216.34/items',
        connectHosts: ['example.org']
      }).allowed
    ).toBe(false);
  });

  it('blocks ALL SSRF private, loopback, metadata, CGNAT, local, non-canonical IPv4, and private IPv6 hosts on @connect *', () => {
    const ssrfUrls = [
      'http://localhost/admin',
      'http://sub.localhost/admin',
      'http://printer.local/status',
      'http://metadata.internal/latest',
      'http://127.0.0.1/secret',
      'http://127.255.255.254/secret',
      // Non-canonical IPv4 encodings (octal, hex, integer, shortened)
      'http://0177.0.0.1/secret',
      'http://0x7f000001/secret',
      'http://2130706433/secret',
      'http://127.1/secret',
      // RFC1918, CGNAT, link-local / cloud metadata, 0/8, multicast/reserved
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://172.31.255.254/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/',
      'http://0.0.0.0/',
      'http://224.0.0.1/',
      'http://255.255.255.255/',
      // IPv6 loopback, unspecified, ULA, link-local, site-local, IPv4-mapped, NAT64
      'http://[::1]/',
      'http://[::]/',
      'http://[fc00::1]/',
      'http://[fd12:3456::1]/',
      'http://[fe80::1]/',
      'http://[fec0::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://[64:ff9b::10.0.0.1]/'
    ];

    for (const url of ssrfUrls) {
      const res = evaluateConnectPolicy({ targetUrl: url, connectHosts: ['*'] });
      expect(res.allowed, `Expected SSRF URL to be blocked on @connect *: ${url}`).toBe(false);
    }

    // Direct host classifier checks including IPv6 zone IDs (which URL rejects but raw hosts may carry)
    expect(isLocalOrPrivateHost('fe80::1%eth0')).toBe(true);
    expect(isLocalOrPrivateHost('0177.0.0.1')).toBe(true);
    expect(isLocalOrPrivateHost('0x7f000001')).toBe(true);
    expect(isLocalOrPrivateHost('2130706433')).toBe(true);
    expect(parseIPv4ToUint32('0177.0.0.1')).toBe(0x7f000001);
    expect(parseIPv4ToUint32('2130706433')).toBe(0x7f000001);
    expect(parseIPv6('fe80::1%eth0')?.zone).toBe('eth0');

    // Public hosts ARE allowed by @connect *
    expect(evaluateConnectPolicy({ targetUrl: 'https://api.github.com/repos', connectHosts: ['*'] }).allowed).toBe(true);
    expect(evaluateConnectPolicy({ targetUrl: 'https://93.184.216.34/public', connectHosts: ['*'] }).allowed).toBe(true);
    expect(evaluateConnectPolicy({ targetUrl: 'https://[2606:2800:220:1:248:1893:25c8:1946]/', connectHosts: ['*'] }).allowed).toBe(true);
  });

  it('allows explicit @connect localhost or explicit private IP only for that exact host', () => {
    expect(evaluateConnectPolicy({ targetUrl: 'http://localhost:3000/api', connectHosts: ['localhost'] }).allowed).toBe(true);
    expect(evaluateConnectPolicy({ targetUrl: 'http://127.0.0.1:3000/api', connectHosts: ['localhost'] }).allowed).toBe(false);
    expect(evaluateConnectPolicy({ targetUrl: 'http://127.0.0.1:3000/api', connectHosts: ['127.0.0.1'] }).allowed).toBe(true);
    expect(evaluateConnectPolicy({ targetUrl: 'http://169.254.169.254/', connectHosts: ['127.0.0.1'] }).allowed).toBe(false);
  });

  it('rejects non-http/https schemes', () => {
    const badSchemes = [
      'file:///etc/passwd',
      'chrome://settings',
      'chrome-extension://abc/page.html',
      'data:text/plain,hi',
      'javascript:alert(1)',
      'ftp://example.com/a'
    ];
    for (const url of badSchemes) {
      const res = evaluateConnectPolicy({ targetUrl: url, connectHosts: ['*'] });
      expect(res.allowed, `Expected scheme rejection for ${url}`).toBe(false);
    }
  });

  it('enforces @connect and confirmBeforeWrites on every redirect hop', () => {
    // When confirmBeforeWrites is ON, same-site GET is allowed, cross-site or POST is blocked
    expect(
      validateConnectHop({
        targetUrl: 'https://api.example.com/items',
        method: 'GET',
        pageUrl: 'https://www.example.com/home',
        connectHosts: ['*'],
        confirmBeforeWrites: true
      }).allowed
    ).toBe(true);

    expect(
      validateConnectHop({
        targetUrl: 'https://api.example.com/items',
        method: 'POST',
        pageUrl: 'https://www.example.com/home',
        connectHosts: ['*'],
        confirmBeforeWrites: true
      }).allowed
    ).toBe(false);

    expect(
      validateConnectHop({
        targetUrl: 'https://other.org/items',
        method: 'GET',
        pageUrl: 'https://www.example.com/home',
        connectHosts: ['*'],
        confirmBeforeWrites: true,
        isRedirect: true
      }).allowed
    ).toBe(false);

    // Redirect to SSRF target blocked even when confirmBeforeWrites is OFF and @connect is *
    expect(
      validateConnectHop({
        targetUrl: 'http://169.254.169.254/latest/meta-data/',
        method: 'GET',
        pageUrl: 'https://www.example.com/home',
        connectHosts: ['*'],
        confirmBeforeWrites: false,
        isRedirect: true
      }).allowed
    ).toBe(false);
  });

  it('validates @connect entries and same-site helpers accurately', () => {
    expect(validateConnectHostEntry('*')).toBe('*');
    expect(validateConnectHostEntry('self')).toBe('self');
    expect(validateConnectHostEntry('localhost')).toBe('localhost');
    expect(validateConnectHostEntry('API.Example.com')).toBe('api.example.com');
    expect(validateConnectHostEntry('https://api.example.com')).toBeNull();
    expect(validateConnectHostEntry('*.example.com')).toBeNull();
    expect(validateConnectHostEntry('example.com:8080')).toBeNull();

    expect(isSameSiteHost('a.example.co.uk', 'b.example.co.uk')).toBe(true);
    expect(isSameSiteHost('a.example.co.uk', 'other.co.uk')).toBe(false);
    expect(isSameSiteUrl('https://sub.example.com/a', 'https://example.com/b')).toBe(true);
  });

  it('blocks RFC 8215 NAT64, private 6to4, Teredo, and Discard-Only IPv6 transition prefixes on @connect *', () => {
    const blockedTransitionUrls = [
      'http://[64:ff9b:1::127.0.0.1]/',
      'http://[64:ff9b:1::1]/',
      'http://[2002:7f00:0001::1]/',
      'http://[2002:a9fe:a9fe::1]/',
      'http://[2002:0a00:0001::1]/',
      'http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/',
      'http://[2001::1]/',
      'http://[100::1]/'
    ];
    for (const url of blockedTransitionUrls) {
      const res = evaluateConnectPolicy({ targetUrl: url, connectHosts: ['*'] });
      expect(res.allowed, `Expected transition IPv6 SSRF URL to be blocked: ${url}`).toBe(false);
    }

    // Public embedded IPv4 inside 6to4 (93.184.216.34 = 0x5db8d822) remains allowed
    expect(evaluateConnectPolicy({ targetUrl: 'https://[2002:5db8:d822::1]/', connectHosts: ['*'] }).allowed).toBe(true);
  });
});

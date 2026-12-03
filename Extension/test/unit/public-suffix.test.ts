// Unit tests for the bundled Public Suffix List: registrable domains, public-suffix detection, and the
// same-site helpers in http-client and connect-policy that must agree with it.

import { describe, expect, it } from 'vitest';
import { registrableDomain, sameSite, siteOfUrl } from '@/background/tools/http-client';
import { isPublicSuffix, publicSuffixOf, registrableDomainOf } from '@/shared/public-suffix';
import { PUBLIC_SUFFIX_SNAPSHOT_DATE } from '@/shared/public-suffix-data';
import { evaluateConnectPolicy, isSameSiteHost, isSameSiteUrl, scriptRegistrableDomain } from '@/shared/scripts';

describe('public-suffix: registrable domains from the bundled PSL', () => {
  it('records the snapshot date', () => {
    expect(PUBLIC_SUFFIX_SNAPSHOT_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it.each([
    ['www.example.com', 'example.com'],
    ['example.com', 'example.com'],
    ['a.b.example.co.uk', 'example.co.uk'],
    ['shop.example.me.uk', 'example.me.uk'],
    ['news.example.com.cn', 'example.com.cn'],
    ['victim.vercel.app', 'victim.vercel.app'],
    ['www.victim.vercel.app', 'victim.vercel.app'],
    ['user.github.io', 'user.github.io'],
    ['app.herokuapp.com', 'app.herokuapp.com'],
    ['proj.pages.dev', 'proj.pages.dev'],
    ['WWW.Example.COM.', 'example.com'],
    // Wildcard rule *.kawasaki.jp and exception !city.kawasaki.jp.
    ['a.b.kawasaki.jp', 'a.b.kawasaki.jp'],
    ['www.city.kawasaki.jp', 'city.kawasaki.jp'],
    // Wildcard TLD rule *.ck with exception !www.ck.
    ['a.b.co.ck', 'b.co.ck'],
    ['www.ck', 'www.ck'],
    // Unknown TLD falls back to the default rule "*".
    ['a.b.example.unknowntld', 'example.unknowntld'],
    // IDN in Unicode and punycode form.
    ['www.例え.公司.cn', 'xn--r8jz45g.xn--55qx5d.cn'],
    ['www.xn--r8jz45g.xn--55qx5d.cn', 'xn--r8jz45g.xn--55qx5d.cn']
  ])('registrableDomainOf(%s) = %s', (host, expected) => {
    expect(registrableDomainOf(host)).toBe(expected);
    expect(registrableDomain(host)).toBe(expected);
  });

  it('keeps IP literals, localhost and public suffixes as exact hosts', () => {
    expect(registrableDomainOf('127.0.0.1')).toBe('127.0.0.1');
    expect(registrableDomainOf('[::1]')).toBe('::1');
    expect(registrableDomainOf('localhost')).toBe('localhost');
    expect(registrableDomainOf('vercel.app')).toBe('vercel.app');
    expect(registrableDomainOf('co.uk')).toBe('co.uk');
    expect(registrableDomainOf('')).toBe('');
  });

  it('identifies public suffixes from both the ICANN and PRIVATE sections', () => {
    for (const suffix of ['com', 'co.uk', 'me.uk', 'com.cn', 'vercel.app', 'github.io', 'herokuapp.com', 'pages.dev', 'anything.ck']) {
      expect(isPublicSuffix(suffix), suffix).toBe(true);
    }
    for (const host of ['example.com', 'victim.vercel.app', 'www.ck', 'localhost', '127.0.0.1', '::1', 'city.kawasaki.jp']) {
      expect(isPublicSuffix(host), host).toBe(false);
    }
    expect(publicSuffixOf('x.y.vercel.app')).toBe('vercel.app');
  });
});

describe('public-suffix: same-site checks no longer collapse shared hosting suffixes', () => {
  it('http-client sameSite separates tenants of a private suffix', () => {
    expect(sameSite('https://victim.vercel.app/', 'https://attacker.vercel.app/')).toBe(false);
    expect(sameSite('https://a.github.io/', 'https://b.github.io/')).toBe(false);
    expect(sameSite('https://www.victim.vercel.app/x', 'https://victim.vercel.app/y')).toBe(true);
    expect(sameSite('https://a.example.co.uk/', 'https://b.example.co.uk/')).toBe(true);
    expect(sameSite('https://example.co.uk/', 'https://other.co.uk/')).toBe(false);
    expect(siteOfUrl('https://app.herokuapp.com/x')).toBe('https://app.herokuapp.com');
  });

  it('connect-policy same-site agrees with http-client', () => {
    expect(isSameSiteHost('victim.vercel.app', 'attacker.vercel.app')).toBe(false);
    expect(isSameSiteUrl('https://victim.vercel.app/', 'https://attacker.vercel.app/')).toBe(false);
    expect(scriptRegistrableDomain('api.victim.vercel.app')).toBe('victim.vercel.app');
    expect(scriptRegistrableDomain('0x7f.1')).toBe('127.0.0.1');
  });

  it('@connect self does not reach another tenant on the same hosting suffix', () => {
    const result = evaluateConnectPolicy({
      targetUrl: 'https://attacker.vercel.app/steal',
      pageUrl: 'https://victim.vercel.app/',
      connectHosts: ['self']
    });
    expect(result.allowed).toBe(false);
    const sameTenant = evaluateConnectPolicy({
      targetUrl: 'https://api.victim.vercel.app/data',
      pageUrl: 'https://victim.vercel.app/',
      connectHosts: ['self']
    });
    expect(sameTenant.allowed).toBe(true);
  });
});

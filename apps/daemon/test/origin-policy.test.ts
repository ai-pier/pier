import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyRequest } from 'fastify';
import {
  checkRequestOrigin,
  evaluateBrowserAuthRequest,
  isAllowedBrowserAuthRequest,
} from '../src/hub-policy.ts';
import {
  extractRefererOrigin,
  isLoopbackTcpAddress,
  normalizeHttpOrigin,
  resolveEffectiveProtocol,
  resolveSelfOrigin,
} from '../src/origin-policy.ts';

interface FakeReqOptions {
  origin?: string | string[];
  host?: string | string[];
  protocol?: string;
  remoteAddress?: string;
  forwardedProto?: string | string[];
  secFetchSite?: string | string[];
  referer?: string | string[];
  contentType?: string | string[];
}

function fakeReq(options: FakeReqOptions): FastifyRequest {
  const headers: Record<string, unknown> = {};
  if (options.host !== undefined) headers.host = options.host;
  else headers.host = '127.0.0.1:4477';
  if (options.origin !== undefined) headers.origin = options.origin;
  if (options.forwardedProto !== undefined) headers['x-forwarded-proto'] = options.forwardedProto;
  if (options.secFetchSite !== undefined) headers['sec-fetch-site'] = options.secFetchSite;
  if (options.referer !== undefined) headers.referer = options.referer;
  if (options.contentType !== undefined) headers['content-type'] = options.contentType;
  return {
    protocol: options.protocol ?? 'http',
    headers,
    raw: { socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' } },
  } as unknown as FastifyRequest;
}

test('isLoopbackTcpAddress recognises every loopback form and rejects remote peers', () => {
  for (const address of [
    '127.0.0.1',
    '127.1.2.3',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:127.255.255.255',
    '::ffff:7f00:1',
  ]) {
    assert.equal(isLoopbackTcpAddress(address), true, `expected loopback: ${address}`);
  }
  for (const address of [
    undefined,
    null,
    '',
    '10.0.0.1',
    '192.168.1.10',
    '8.8.8.8',
    '::ffff:10.0.0.1',
    '::ffff:8.8.8.8',
    '2001:db8::1',
    '127.999.0.1',
  ]) {
    assert.equal(isLoopbackTcpAddress(address), false, `expected non-loopback: ${String(address)}`);
  }
});

test('resolveEffectiveProtocol honours first-hop https only from loopback peers', () => {
  assert.equal(
    resolveEffectiveProtocol({
      protocol: 'http',
      remoteAddress: '127.0.0.1',
      forwardedProto: 'https',
    }),
    'https',
  );
  assert.equal(
    resolveEffectiveProtocol({ protocol: 'http', remoteAddress: '::1', forwardedProto: 'https' }),
    'https',
  );
  assert.equal(
    resolveEffectiveProtocol({
      protocol: 'http',
      remoteAddress: '::ffff:127.0.0.1',
      forwardedProto: 'https, http',
    }),
    'https',
  );
  // A remote TCP peer forging the header must not be trusted.
  assert.equal(
    resolveEffectiveProtocol({
      protocol: 'http',
      remoteAddress: '10.0.0.9',
      forwardedProto: 'https',
    }),
    'http',
  );
  assert.equal(
    resolveEffectiveProtocol({
      protocol: 'http',
      remoteAddress: '127.0.0.1',
      forwardedProto: 'http',
    }),
    'http',
  );
  // Direct TLS is already https regardless of peer address.
  assert.equal(resolveEffectiveProtocol({ protocol: 'https', remoteAddress: '10.0.0.9' }), 'https');
});

test('resolveSelfOrigin builds the proxied https origin for loopback peers', () => {
  assert.equal(
    resolveSelfOrigin({
      protocol: 'http',
      host: '192.168.1.20:4477',
      remoteAddress: '127.0.0.1',
      forwardedProto: 'https',
    }),
    'https://192.168.1.20:4477',
  );
  assert.equal(
    resolveSelfOrigin({ protocol: 'http', host: '127.0.0.1:4477', remoteAddress: '127.0.0.1' }),
    'http://127.0.0.1:4477',
  );
});

test('checkRequestOrigin allows same-origin https through a loopback TLS proxy', () => {
  const req = fakeReq({
    origin: 'https://192.168.1.20:4477',
    host: '192.168.1.20:4477',
    remoteAddress: '127.0.0.1',
    forwardedProto: 'https',
  });
  assert.deepEqual(checkRequestOrigin(req, new Set()), { allowed: true });
});

test('checkRequestOrigin allows same-origin https through an IPv6 loopback proxy', () => {
  const req = fakeReq({
    origin: 'https://[::1]:4477',
    host: '[::1]:4477',
    remoteAddress: '::1',
    forwardedProto: 'https',
  });
  assert.deepEqual(checkRequestOrigin(req, new Set()), { allowed: true });
});

test('checkRequestOrigin denies a cross-origin request even with loopback xfp https', () => {
  const req = fakeReq({
    origin: 'https://evil.example',
    host: '192.168.1.20:4477',
    remoteAddress: '127.0.0.1',
    forwardedProto: 'https',
  });
  assert.deepEqual(checkRequestOrigin(req, new Set()), { allowed: false });
});

test('checkRequestOrigin never trusts xfp https from a non-loopback peer', () => {
  const req = fakeReq({
    origin: 'https://192.168.1.20:4477',
    host: '192.168.1.20:4477',
    remoteAddress: '10.0.0.9',
    forwardedProto: 'https',
  });
  // Effective self origin stays http, so the https origin is cross-origin.
  assert.deepEqual(checkRequestOrigin(req, new Set()), { allowed: false });
});

test('checkRequestOrigin still matches plain http same-origin without forwarded proto', () => {
  const req = fakeReq({
    origin: 'http://127.0.0.1:4477',
    host: '127.0.0.1:4477',
    remoteAddress: '127.0.0.1',
  });
  assert.deepEqual(checkRequestOrigin(req, new Set()), { allowed: true });
});

test('checkRequestOrigin keeps explicit allowlist and missing-origin behaviour', () => {
  const allowed = new Set(['https://app.example.com']);
  const cross = fakeReq({ origin: 'https://app.example.com', remoteAddress: '10.0.0.9' });
  assert.deepEqual(checkRequestOrigin(cross, allowed), {
    allowed: true,
    corsOrigin: 'https://app.example.com',
  });
  const noOrigin = fakeReq({});
  assert.deepEqual(checkRequestOrigin(noOrigin, new Set()), { allowed: true });
  const denied = fakeReq({ origin: 'https://evil.example', remoteAddress: '10.0.0.9' });
  assert.deepEqual(checkRequestOrigin(denied, allowed), { allowed: false });
});

test('normalizeHttpOrigin and resolveSelfOrigin canonicalize default ports and host case while failing closed', () => {
  assert.equal(normalizeHttpOrigin('HTTPS://EXAMPLE.COM:443'), 'https://example.com');
  assert.equal(normalizeHttpOrigin('http://Example.Com:80'), 'http://example.com');
  assert.equal(normalizeHttpOrigin('https://[::1]:443'), 'https://[::1]');
  assert.equal(normalizeHttpOrigin('https://10.74.61.167:4477'), 'https://10.74.61.167:4477');

  for (const invalid of [
    undefined,
    '',
    'null',
    'NULL',
    'https://example.com/',
    'https://example.com/path',
    'https://example.com?a=1',
    'https://example.com#hash',
    'https://user:pass@example.com',
    'javascript:alert(1)',
    'file://',
    'https://127.0.0.1:99999',
    ['https://example.com'],
  ]) {
    assert.equal(normalizeHttpOrigin(invalid), undefined, `must reject origin: ${String(invalid)}`);
  }

  assert.equal(
    resolveSelfOrigin({
      protocol: 'http',
      host: 'Pier-Host.Local:443',
      remoteAddress: '127.0.0.1',
      forwardedProto: 'https',
    }),
    'https://pier-host.local',
  );
  assert.equal(
    resolveSelfOrigin({
      protocol: 'http',
      host: 'EXAMPLE.COM:80',
      remoteAddress: '127.0.0.1',
    }),
    'http://example.com',
  );
  assert.equal(
    resolveSelfOrigin({
      protocol: 'http',
      host: 'evil.example/path',
      remoteAddress: '127.0.0.1',
    }),
    undefined,
  );
  assert.equal(
    resolveSelfOrigin({
      protocol: 'http',
      host: 'user@127.0.0.1:4477',
      remoteAddress: '127.0.0.1',
    }),
    undefined,
  );

  assert.equal(
    extractRefererOrigin('https://10.74.61.167:443/login?next=1'),
    'https://10.74.61.167',
  );
  assert.equal(
    extractRefererOrigin('https://PIER-HOST.LOCAL:4477/index.html'),
    'https://pier-host.local:4477',
  );
  assert.equal(extractRefererOrigin('about:blank'), undefined);
  assert.equal(extractRefererOrigin('https://user:pass@10.74.61.167:4477/'), undefined);
  assert.equal(extractRefererOrigin('not a url'), undefined);
});

test('checkRequestOrigin matches normalized default ports and host casing, and rejects null or malformed Origin', () => {
  const defaultPortReq = fakeReq({
    origin: 'https://10.74.61.167',
    host: '10.74.61.167:443',
    remoteAddress: '127.0.0.1',
    forwardedProto: 'https',
  });
  assert.deepEqual(checkRequestOrigin(defaultPortReq, new Set()), { allowed: true });

  const caseMismatchReq = fakeReq({
    origin: 'https://MY-HOST.LOCAL:4477',
    host: 'my-host.local:4477',
    remoteAddress: '127.0.0.1',
    forwardedProto: 'https',
  });
  assert.deepEqual(checkRequestOrigin(caseMismatchReq, new Set()), { allowed: true });

  const nullOriginReq = fakeReq({
    origin: 'null',
    host: '10.74.61.167:4477',
    remoteAddress: '127.0.0.1',
    forwardedProto: 'https',
  });
  assert.deepEqual(checkRequestOrigin(nullOriginReq, new Set()), { allowed: false });

  const malformedReq = fakeReq({
    origin: 'https://10.74.61.167:4477/extra',
    host: '10.74.61.167:4477',
    remoteAddress: '127.0.0.1',
    forwardedProto: 'https',
  });
  assert.deepEqual(checkRequestOrigin(malformedReq, new Set()), { allowed: false });
});

test('evaluateBrowserAuthRequest allows legitimate desktop, iOS WKWebView, normalized, and allowlisted JSON requests', () => {
  const baseLan = {
    host: '10.74.61.167:4477',
    remoteAddress: '127.0.0.1',
    forwardedProto: 'https',
    contentType: 'application/json; charset=utf-8',
  };

  // Standard same-origin Origin
  assert.equal(
    isAllowedBrowserAuthRequest(
      fakeReq({ ...baseLan, origin: 'https://10.74.61.167:4477', secFetchSite: 'same-origin' }),
      new Set(),
    ),
    true,
  );
  // Scenario A1: Missing Origin + Sec-Fetch-Site: same-origin
  assert.equal(
    isAllowedBrowserAuthRequest(fakeReq({ ...baseLan, secFetchSite: 'same-origin' }), new Set()),
    true,
  );
  // Scenario A2: Missing Origin + same-origin Referer
  assert.equal(
    isAllowedBrowserAuthRequest(
      fakeReq({ ...baseLan, referer: 'https://10.74.61.167:4477/' }),
      new Set(),
    ),
    true,
  );
  // Scenario B1: Origin: null + Sec-Fetch-Site: same-origin
  assert.equal(
    isAllowedBrowserAuthRequest(
      fakeReq({ ...baseLan, origin: 'null', secFetchSite: 'same-origin' }),
      new Set(),
    ),
    true,
  );
  // Scenario B2: Origin: null + same-origin Referer
  assert.equal(
    isAllowedBrowserAuthRequest(
      fakeReq({ ...baseLan, origin: 'null', referer: 'https://10.74.61.167:4477/index.html' }),
      new Set(),
    ),
    true,
  );
  // Scenario C: Default port & host casing normalization
  assert.equal(
    isAllowedBrowserAuthRequest(
      fakeReq({
        host: 'PIER-HOST.LOCAL:443',
        remoteAddress: '127.0.0.1',
        forwardedProto: 'https',
        origin: 'https://pier-host.local',
        contentType: 'application/json',
      }),
      new Set(),
    ),
    true,
  );
  assert.equal(
    isAllowedBrowserAuthRequest(
      fakeReq({
        host: 'PIER-HOST.LOCAL:443',
        remoteAddress: '127.0.0.1',
        forwardedProto: 'https',
        origin: 'null',
        referer: 'https://pier-host.local/login',
        contentType: 'application/json',
      }),
      new Set(),
    ),
    true,
  );
  // Allowlisted CORS origin
  const allowed = new Set(['https://app.example.com']);
  const corsCheck = evaluateBrowserAuthRequest(
    fakeReq({
      ...baseLan,
      origin: 'https://app.example.com',
      secFetchSite: 'cross-site',
    }),
    allowed,
  );
  assert.equal(corsCheck.allowed, true);
  assert.equal(corsCheck.corsOrigin, 'https://app.example.com');
});

test('evaluateBrowserAuthRequest strictly blocks CSRF, sandboxed Origin: null, cross-site/same-site, cross-origin Referer, and non-JSON bypasses', () => {
  const baseLan = {
    host: '10.74.61.167:4477',
    remoteAddress: '127.0.0.1',
    forwardedProto: 'https',
    contentType: 'application/json',
  };

  const deniedCases: Array<{ name: string; req: FastifyRequest; expectedReason: string }> = [
    {
      name: 'Origin: null without same-origin signal (sandboxed iframe)',
      req: fakeReq({ ...baseLan, origin: 'null' }),
      expectedReason: 'opaque_null_origin_without_same_origin_signal',
    },
    {
      name: 'Origin: null with Sec-Fetch-Site: none only',
      req: fakeReq({ ...baseLan, origin: 'null', secFetchSite: 'none' }),
      expectedReason: 'opaque_null_origin_without_same_origin_signal',
    },
    {
      name: 'bare request without Origin, Sec-Fetch-Site, or Referer',
      req: fakeReq({ ...baseLan }),
      expectedReason: 'missing_same_origin_signal',
    },
    {
      name: 'cross-origin Origin',
      req: fakeReq({ ...baseLan, origin: 'https://evil.example' }),
      expectedReason: 'cross_origin_origin',
    },
    {
      name: 'cross-origin Referer with missing Origin',
      req: fakeReq({ ...baseLan, referer: 'https://evil.example/page' }),
      expectedReason: 'cross_origin_referer',
    },
    {
      name: 'cross-origin Referer with Origin: null and same-origin Sec-Fetch-Site',
      req: fakeReq({
        ...baseLan,
        origin: 'null',
        secFetchSite: 'same-origin',
        referer: 'https://evil.example/page',
      }),
      expectedReason: 'cross_origin_referer',
    },
    {
      name: 'Sec-Fetch-Site: cross-site with same-origin Origin',
      req: fakeReq({
        ...baseLan,
        origin: 'https://10.74.61.167:4477',
        secFetchSite: 'cross-site',
      }),
      expectedReason: 'cross_site_fetch_metadata',
    },
    {
      name: 'Sec-Fetch-Site: cross-site with Origin: null and same-origin Referer',
      req: fakeReq({
        ...baseLan,
        origin: 'null',
        secFetchSite: 'cross-site',
        referer: 'https://10.74.61.167:4477/',
      }),
      expectedReason: 'cross_site_fetch_metadata',
    },
    {
      name: 'Sec-Fetch-Site: same-site without allowedOrigins',
      req: fakeReq({
        ...baseLan,
        origin: 'https://10.74.61.167:4477',
        secFetchSite: 'same-site',
      }),
      expectedReason: 'same_site_fetch_metadata',
    },
    {
      name: 'Sec-Fetch-Site: same-site with Origin: null and same-origin Referer',
      req: fakeReq({
        ...baseLan,
        origin: 'null',
        secFetchSite: 'same-site',
        referer: 'https://10.74.61.167:4477/',
      }),
      expectedReason: 'same_site_fetch_metadata',
    },
    {
      name: 'non-JSON text/plain bypass with same-origin signals',
      req: fakeReq({
        ...baseLan,
        contentType: 'text/plain',
        secFetchSite: 'same-origin',
        referer: 'https://10.74.61.167:4477/',
      }),
      expectedReason: 'non_json_content_type',
    },
    {
      name: 'non-JSON form-urlencoded bypass with Origin: null and same-origin Referer',
      req: fakeReq({
        ...baseLan,
        contentType: 'application/x-www-form-urlencoded',
        origin: 'null',
        referer: 'https://10.74.61.167:4477/',
      }),
      expectedReason: 'non_json_content_type',
    },
    {
      name: 'duplicate/invalid Sec-Fetch-Site header',
      req: fakeReq({
        ...baseLan,
        secFetchSite: 'same-origin, cross-site',
        referer: 'https://10.74.61.167:4477/',
      }),
      expectedReason: 'invalid_sec_fetch_site',
    },
    {
      name: 'forged X-Forwarded-Proto from non-loopback peer with https Referer',
      req: fakeReq({
        ...baseLan,
        remoteAddress: '10.0.0.9',
        referer: 'https://10.74.61.167:4477/',
      }),
      expectedReason: 'cross_origin_referer',
    },
  ];

  for (const item of deniedCases) {
    const result = evaluateBrowserAuthRequest(item.req, new Set());
    assert.equal(result.allowed, false, `must deny: ${item.name}`);
    assert.equal(result.reason, item.expectedReason, `unexpected reason for: ${item.name}`);
  }
});

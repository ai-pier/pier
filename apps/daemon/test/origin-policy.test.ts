import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyRequest } from 'fastify';
import { checkRequestOrigin } from '../src/hub-policy.ts';
import {
  isLoopbackTcpAddress,
  resolveEffectiveProtocol,
  resolveSelfOrigin,
} from '../src/origin-policy.ts';

interface FakeReqOptions {
  origin?: string;
  host?: string;
  protocol?: string;
  remoteAddress?: string;
  forwardedProto?: string | string[];
}

function fakeReq(options: FakeReqOptions): FastifyRequest {
  const headers: Record<string, unknown> = { host: options.host ?? '127.0.0.1:4477' };
  if (options.origin !== undefined) headers.origin = options.origin;
  if (options.forwardedProto !== undefined) headers['x-forwarded-proto'] = options.forwardedProto;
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

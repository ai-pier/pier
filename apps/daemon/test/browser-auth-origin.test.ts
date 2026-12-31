import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierService } from '../../../packages/core/src/service.ts';
import { SendJournal } from '../src/journal.ts';
import { LanTlsManager } from '../src/lan-tls.ts';
import { buildServer } from '../src/server.ts';

function createFixtureService() {
  return new PierService(
    [
      {
        source: 'fixture',
        adapter: {
          agent: 'codex' as const,
          list: async () => [],
          lookup: async () => {
            throw new Error('no session');
          },
          read: async () => {
            throw new Error('no session');
          },
          send: async () => {
            throw new Error('no session');
          },
        },
      },
    ],
    () => true,
  );
}

test('browser auth HTTP routes handle iOS WKWebView same-origin signals, reject CSRF bypasses with 403, and log only safe diagnostics', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-browser-auth-origin-'));
  const logFile = join(dir, 'daemon.log');
  const journal = new SendJournal(dir);
  const password = journal.generatedPassword();
  assert.ok(password);

  const share = journal.createSessionShare(
    'fixture:session-1',
    'read-only',
    journal.passwordVerifier()!,
    null,
  );

  const app = buildServer({
    service: createFixtureService(),
    journal,
    logLevel: 'warn',
    logFile,
    policy: { allowedOrigins: ['https://console.example.test'] },
  });
  await app.ready();
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const lanHost = '192.0.2.10:4477';
  const lanOrigin = `https://${lanHost}`;
  const proxiedBase = {
    host: lanHost,
    'x-forwarded-proto': 'https',
  };

  // --- Positive cases for /api/access/password/login ---

  // 1. Standard desktop same-origin Origin
  {
    const res = await app.inject({
      method: 'POST',
      url: '/api/access/password/login',
      remoteAddress: '127.0.0.1',
      headers: {
        ...proxiedBase,
        'content-type': 'application/json',
        origin: lanOrigin,
        'sec-fetch-site': 'same-origin',
      },
      payload: { password },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(typeof res.json().token, 'string');
  }

  // 2. iOS WKWebView Scenario A1: omitted Origin + Sec-Fetch-Site: same-origin
  {
    const res = await app.inject({
      method: 'POST',
      url: '/api/access/password/login',
      remoteAddress: '127.0.0.1',
      headers: {
        ...proxiedBase,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      payload: { password },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(typeof res.json().token, 'string');
  }

  // 3. iOS WKWebView Scenario A2: omitted Origin + same-origin Referer
  {
    const res = await app.inject({
      method: 'POST',
      url: '/api/access/password/login',
      remoteAddress: '127.0.0.1',
      headers: {
        ...proxiedBase,
        'content-type': 'application/json',
        referer: `${lanOrigin}/`,
      },
      payload: { password },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(typeof res.json().token, 'string');
  }

  // 4. iOS WKWebView Scenario B1: Origin: null + Sec-Fetch-Site: same-origin
  {
    const res = await app.inject({
      method: 'POST',
      url: '/api/access/password/login',
      remoteAddress: '127.0.0.1',
      headers: {
        ...proxiedBase,
        'content-type': 'application/json',
        origin: 'null',
        'sec-fetch-site': 'same-origin',
      },
      payload: { password },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(typeof res.json().token, 'string');
  }

  // 5. iOS WKWebView Scenario B2: Origin: null + same-origin Referer
  {
    const res = await app.inject({
      method: 'POST',
      url: '/api/access/password/login',
      remoteAddress: '127.0.0.1',
      headers: {
        ...proxiedBase,
        'content-type': 'application/json',
        origin: 'null',
        referer: `${lanOrigin}/index.html`,
      },
      payload: { password },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(typeof res.json().token, 'string');
  }

  // 6. Scenario C: default port (:443) and uppercase host normalization
  {
    const res = await app.inject({
      method: 'POST',
      url: '/api/access/password/login',
      remoteAddress: '127.0.0.1',
      headers: {
        host: 'PIER-LAN.LOCAL:443',
        'x-forwarded-proto': 'https',
        'content-type': 'application/json',
        origin: 'https://pier-lan.local',
      },
      payload: { password },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(typeof res.json().token, 'string');
  }

  // 7. Explicitly allowlisted CORS origin
  {
    const res = await app.inject({
      method: 'POST',
      url: '/api/access/password/login',
      remoteAddress: '127.0.0.1',
      headers: {
        ...proxiedBase,
        'content-type': 'application/json',
        origin: 'https://console.example.test',
        'sec-fetch-site': 'cross-site',
      },
      payload: { password },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['access-control-allow-origin'], 'https://console.example.test');
  }

  // --- Negative cases for /api/access/password/login (all MUST be 403 origin_denied) ---
  const secretRefererPath = '/secret-path?token=super-secret-query-value';
  const negativePasswordRequests: Array<{
    name: string;
    headers: Record<string, string>;
    payload: string | object;
    remoteAddress?: string;
  }> = [
    {
      name: 'Origin: null without same-origin signal',
      headers: { ...proxiedBase, 'content-type': 'application/json', origin: 'null' },
      payload: { password },
    },
    {
      name: 'bare POST without Origin, Sec-Fetch-Site, or Referer',
      headers: { ...proxiedBase, 'content-type': 'application/json' },
      payload: { password },
    },
    {
      name: 'cross-origin Origin',
      headers: {
        ...proxiedBase,
        'content-type': 'application/json',
        origin: 'https://evil.example',
      },
      payload: { password },
    },
    {
      name: 'cross-origin Referer with sensitive path/query',
      headers: {
        ...proxiedBase,
        'content-type': 'application/json',
        referer: `https://evil.example${secretRefererPath}`,
      },
      payload: { password },
    },
    {
      name: 'Sec-Fetch-Site: cross-site with same-origin Origin',
      headers: {
        ...proxiedBase,
        'content-type': 'application/json',
        origin: lanOrigin,
        'sec-fetch-site': 'cross-site',
      },
      payload: { password },
    },
    {
      name: 'Sec-Fetch-Site: same-site without allowlist',
      headers: {
        ...proxiedBase,
        'content-type': 'application/json',
        origin: lanOrigin,
        'sec-fetch-site': 'same-site',
      },
      payload: { password },
    },
    {
      name: 'non-JSON text/plain bypass with same-origin signals',
      headers: {
        ...proxiedBase,
        'content-type': 'text/plain',
        'sec-fetch-site': 'same-origin',
        referer: `${lanOrigin}/`,
      },
      payload: JSON.stringify({ password }),
    },
    {
      name: 'non-JSON text/plain bypass with Origin: null and same-origin Referer',
      headers: {
        ...proxiedBase,
        'content-type': 'text/plain',
        origin: 'null',
        referer: `${lanOrigin}/`,
      },
      payload: JSON.stringify({ password }),
    },
  ];

  for (const item of negativePasswordRequests) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/access/password/login',
      remoteAddress: item.remoteAddress ?? '127.0.0.1',
      headers: item.headers,
      payload: item.payload,
    });
    assert.equal(res.statusCode, 403, `expected 403 for ${item.name}, got ${res.statusCode}`);
    assert.equal(
      res.json().error?.code,
      'origin_denied',
      `expected origin_denied for ${item.name}`,
    );
  }

  // --- /api/access/redeem: WKWebView same-origin allowed, bare/null/text-plain denied ---
  {
    const invite = journal.issueAccessLink();
    const deniedBare = await app.inject({
      method: 'POST',
      url: '/api/access/redeem',
      remoteAddress: '127.0.0.1',
      headers: { ...proxiedBase, 'content-type': 'application/json' },
      payload: { invite },
    });
    assert.equal(deniedBare.statusCode, 403);
    assert.equal(deniedBare.json().error?.code, 'origin_denied');

    const deniedNull = await app.inject({
      method: 'POST',
      url: '/api/access/redeem',
      remoteAddress: '127.0.0.1',
      headers: { ...proxiedBase, 'content-type': 'application/json', origin: 'null' },
      payload: { invite },
    });
    assert.equal(deniedNull.statusCode, 403);

    const deniedTextPlain = await app.inject({
      method: 'POST',
      url: '/api/access/redeem',
      remoteAddress: '127.0.0.1',
      headers: {
        ...proxiedBase,
        'content-type': 'text/plain',
        'sec-fetch-site': 'same-origin',
      },
      payload: JSON.stringify({ invite }),
    });
    assert.equal(deniedTextPlain.statusCode, 403);
    assert.equal(deniedTextPlain.json().error?.code, 'origin_denied');

    const allowedWkWebView = await app.inject({
      method: 'POST',
      url: '/api/access/redeem',
      remoteAddress: '127.0.0.1',
      headers: {
        ...proxiedBase,
        'content-type': 'application/json',
        origin: 'null',
        referer: `${lanOrigin}/`,
      },
      payload: { invite },
    });
    assert.equal(allowedWkWebView.statusCode, 200);
    const redeemed = allowedWkWebView.json();
    assert.equal(typeof redeemed.token, 'string');
    assert.notEqual(redeemed.token, journal.token);
    assert.match(
      String(allowedWkWebView.headers['set-cookie'] ?? ''),
      /pier_refresh=[A-Za-z0-9_-]{43};.*HttpOnly;.*SameSite=Lax; Secure/,
    );
  }

  // --- /api/shares/:shareId/login: WKWebView + headerless SDK allowed, null-without-proof & CSRF denied ---
  {
    const shareUrl = `/api/shares/${share.id}/login`;
    const deniedNull = await app.inject({
      method: 'POST',
      url: shareUrl,
      remoteAddress: '127.0.0.1',
      headers: { ...proxiedBase, 'content-type': 'application/json', origin: 'null' },
      payload: { password },
    });
    assert.equal(deniedNull.statusCode, 403);
    assert.equal(deniedNull.json().error?.code, 'origin_denied');

    const deniedTextPlain = await app.inject({
      method: 'POST',
      url: shareUrl,
      remoteAddress: '127.0.0.1',
      headers: {
        ...proxiedBase,
        'content-type': 'text/plain',
        'sec-fetch-site': 'same-origin',
      },
      payload: JSON.stringify({ password }),
    });
    assert.equal(deniedTextPlain.statusCode, 403);
    assert.equal(deniedTextPlain.json().error?.code, 'origin_denied');

    const allowedNullWithProof = await app.inject({
      method: 'POST',
      url: shareUrl,
      remoteAddress: '127.0.0.1',
      headers: {
        ...proxiedBase,
        'content-type': 'application/json',
        origin: 'null',
        'sec-fetch-site': 'same-origin',
      },
      payload: { password },
    });
    assert.equal(allowedNullWithProof.statusCode, 200);

    const allowedHeaderlessSdk = await app.inject({
      method: 'POST',
      url: shareUrl,
      remoteAddress: '127.0.0.1',
      headers: {
        ...proxiedBase,
        'content-type': 'application/json',
      },
      payload: { password },
    });
    assert.equal(allowedHeaderlessSdk.statusCode, 200);
  }

  // --- Safe diagnostic logging verification ---
  await app.close();
  const logText = readFileSync(logFile, 'utf8');
  const originDeniedLogs = logText
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.msg === 'pier.auth.origin_denied');

  assert.ok(originDeniedLogs.length >= negativePasswordRequests.length);
  for (const entry of originDeniedLogs) {
    assert.equal(typeof entry.reason, 'string');
    assert.equal(typeof entry.hasOrigin, 'boolean');
    assert.equal(typeof entry.hasSameOriginReferer, 'boolean');
    assert.ok(
      entry.secFetchSite === null || typeof entry.secFetchSite === 'string',
      'secFetchSite must be string or null',
    );
  }
  assert.doesNotMatch(logText, new RegExp(password.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(logText, /super-secret-query-value/);
  assert.doesNotMatch(logText, /secret-path/);
});

async function allocatePort(host = '127.0.0.1'): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, host, () => resolve());
  });
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function httpsPost(
  url: string,
  caPem: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: 'POST',
        ca: caPem,
        rejectUnauthorized: true,
        headers: {
          ...headers,
          'content-length': String(Buffer.byteLength(body)),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('real LanTlsManager HTTPS proxy accepts iOS WKWebView password login and blocks CSRF bypasses', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-lan-wkwebview-login-'));
  const journal = new SendJournal(dir);
  const password = journal.generatedPassword();
  assert.ok(password);

  let daemonPort = 0;
  const tlsPort = await allocatePort('127.0.0.1');
  const lanTls = new LanTlsManager({
    stateDir: dir,
    defaultPort: tlsPort,
    getTargetPort: () => daemonPort,
    detectIp: () => '127.0.0.1',
  });
  const app = buildServer({
    service: createFixtureService(),
    journal,
    lanTls,
  });
  t.after(async () => {
    await lanTls.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.server.address();
  assert.ok(addr && typeof addr === 'object');
  daemonPort = addr.port;

  const status = await lanTls.enable({ host: '127.0.0.1', port: tlsPort });
  assert.equal(status.active, true);
  assert.ok(status.origin);
  const caPem = lanTls.caCertificate()?.certPem;
  assert.ok(caPem);

  const loginUrl = `${status.origin}/api/access/password/login`;
  const payload = JSON.stringify({ password });

  // Omitted Origin + same-origin Referer (iOS WKWebView over self-signed LAN HTTPS)
  const wkReferer = await httpsPost(
    loginUrl,
    caPem,
    {
      'content-type': 'application/json',
      referer: `${status.origin}/`,
    },
    payload,
  );
  assert.equal(wkReferer.status, 200);
  assert.equal(typeof wkReferer.body.token, 'string');

  // Origin: null + Sec-Fetch-Site: same-origin
  const wkNull = await httpsPost(
    loginUrl,
    caPem,
    {
      'content-type': 'application/json',
      origin: 'null',
      'sec-fetch-site': 'same-origin',
    },
    payload,
  );
  assert.equal(wkNull.status, 200);
  assert.equal(typeof wkNull.body.token, 'string');

  // Sandboxed Origin: null without same-origin signal -> 403 origin_denied
  const sandboxedNull = await httpsPost(
    loginUrl,
    caPem,
    {
      'content-type': 'application/json',
      origin: 'null',
    },
    payload,
  );
  assert.equal(sandboxedNull.status, 403);
  assert.equal((sandboxedNull.body.error as { code?: string } | undefined)?.code, 'origin_denied');

  // Non-JSON text/plain bypass -> 403 origin_denied
  const textPlainBypass = await httpsPost(
    loginUrl,
    caPem,
    {
      'content-type': 'text/plain',
      'sec-fetch-site': 'same-origin',
      referer: `${status.origin}/`,
    },
    payload,
  );
  assert.equal(textPlainBypass.status, 403);
  assert.equal(
    (textPlainBypass.body.error as { code?: string } | undefined)?.code,
    'origin_denied',
  );
});

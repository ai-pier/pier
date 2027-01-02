import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import {
  createPostgresHubStorage,
  createSqliteHubStorage,
  type PierHubStorage,
} from '../packages/hub/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { openPierEventStream } from '../packages/sdk/src/sse-stream.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  summarizeDeviceLabel,
  WEB_SESSION_ACCESS_TTL_MS,
  WEB_SESSION_REFRESH_GRACE_MS,
  WEB_SESSION_REFRESH_SLIDING_MS,
} from '../apps/daemon/src/storage/web-session-logic.ts';

function createEmptyService() {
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

function parseSetCookies(header: string | string[] | undefined): string[] {
  if (!header) return [];
  return Array.isArray(header) ? header : [header];
}

function extractRefreshCookieValue(header: string | string[] | undefined): string | undefined {
  for (const cookie of parseSetCookies(header)) {
    const match = /^pier_refresh=([^;]+)/.exec(cookie.trim());
    if (match) return match[1];
  }
  return undefined;
}

async function runWebSessionStorageContract(
  t: test.TestContext,
  driverLabel: string,
  storage: PierHubStorage,
): Promise<void> {
  const store = storage.journal.webSessions;
  assert.ok(store, `${driverLabel}: journal.webSessions must be initialized`);

  let now = Date.UTC(2026, 0, 1, 0, 0, 0);
  const clock = t.mock.method(Date, 'now', () => now);
  t.after(() => clock.mock.restore());

  // 1. Issue across all four auth methods.
  const sInvite = await store.issue('invite', 'Chrome · macOS');
  const sPassword = await store.issue('password', 'Safari · iOS');
  const sLocal = await store.issue('local_approval', 'Edge · Windows');
  const sMigrated = await store.issue('migrated', 'Firefox · Linux');
  assert.notEqual(sInvite.accessToken, storage.journal.token);
  assert.notEqual(sInvite.refreshToken, storage.journal.token);
  assert.equal(sInvite.refreshMaxAgeSeconds, 2_592_000);

  // Active access resolution before 30m expiry.
  assert.deepEqual(await store.resolveAccess(sInvite.accessToken), {
    id: sInvite.sessionId,
    authMethod: 'invite',
  });
  assert.equal((await store.resolveAccess(sPassword.accessToken))?.authMethod, 'password');
  assert.equal((await store.resolveAccess(sLocal.accessToken))?.authMethod, 'local_approval');
  assert.equal((await store.resolveAccess(sMigrated.accessToken))?.authMethod, 'migrated');

  // 2. Listing marks current session accurately and excludes tokens/digests.
  const listed = await store.list(sInvite.sessionId);
  assert.equal(listed.length, 4);
  assert.equal(listed.find((item) => item.id === sInvite.sessionId)?.current, true);
  assert.equal(listed.find((item) => item.id === sPassword.sessionId)?.current, false);

  // 3. Access token expires after 30 minutes while refresh token stays valid.
  now += WEB_SESSION_ACCESS_TTL_MS + 1;
  assert.equal(await store.resolveAccess(sInvite.accessToken), undefined);

  // 4. Refresh rotates refresh token and keeps 30s concurrent-tab grace window.
  const rotated1 = await store.refresh(sInvite.refreshToken, 'Chrome · macOS');
  assert.ok(rotated1 && rotated1.rotated && rotated1.refreshToken);
  assert.notEqual(rotated1.refreshToken, sInvite.refreshToken);
  assert.notEqual(rotated1.accessToken, sInvite.accessToken);
  assert.deepEqual(await store.resolveAccess(rotated1.accessToken), {
    id: sInvite.sessionId,
    authMethod: 'invite',
  });

  // 4a. Concurrent tabs replaying both R1 and R2 inside the 30s grace window reuse the valid
  // access token without chain-rotating R2 or evicting Tab A's access token.
  // Crucially, replaying stale R1 inside grace re-emits R2 so a dropped Set-Cookie response
  // heals immediately, while presenting current R2 confirms the rotation with no redundant cookie.
  now += 15_000;
  const graceHit = await store.refresh(sInvite.refreshToken);
  assert.ok(graceHit);
  assert.equal(graceHit.rotated, false);
  assert.equal(
    graceHit.refreshToken,
    rotated1.refreshToken,
    `${driverLabel}: stale R1 replay inside grace must re-emit R2 to heal dropped Set-Cookie`,
  );
  assert.ok((graceHit.refreshMaxAgeSeconds ?? 0) > 0);
  assert.equal(graceHit.accessToken, rotated1.accessToken);
  const graceHitCurrent = await store.refresh(rotated1.refreshToken);
  assert.ok(graceHitCurrent);
  assert.equal(graceHitCurrent.rotated, false);
  assert.equal(graceHitCurrent.refreshToken, undefined);
  assert.equal(graceHitCurrent.accessToken, rotated1.accessToken);
  assert.ok(await store.resolveAccess(graceHit.accessToken));
  assert.ok(
    await store.resolveAccess(rotated1.accessToken),
    `${driverLabel}: Tab A access token must stay valid during concurrent grace refresh`,
  );

  // 4b. Because R2 was confirmed in 4a, replaying R1 after the 30s grace window strictly fails
  // and classifies as stale_rotation (not revoked), while R2 rotates cleanly to R3.
  now += WEB_SESSION_REFRESH_GRACE_MS;
  assert.equal(await store.refresh(sInvite.refreshToken), undefined);
  assert.equal(await store.inspectRefreshFailure?.(sInvite.refreshToken), 'stale_rotation');
  const rotated2 = await store.refresh(rotated1.refreshToken);
  assert.ok(rotated2 && rotated2.rotated && rotated2.refreshToken);

  // 4c. Lost Set-Cookie across >30s mobile sleep: rotated2 issued R3 (unconfirmed because client
  // dropped Set-Cookie and never presented R3). When the client wakes 45m later still presenting
  // R2, the store recovers cleanly by rotating R2 -> R4 instead of forcing password re-login.
  now += 45 * 60 * 1000;
  const recoveredFromSleep = await store.refresh(rotated1.refreshToken);
  assert.ok(
    recoveredFromSleep && recoveredFromSleep.rotated && recoveredFromSleep.refreshToken,
    `${driverLabel}: unconfirmed rotation must recover when client replays previous token after >30s`,
  );
  assert.notEqual(recoveredFromSleep.refreshToken, rotated2.refreshToken);
  assert.notEqual(recoveredFromSleep.refreshToken, rotated1.refreshToken);
  // Once client presents R4, R4 rotates to R5 and confirms progression; old R2 is now strictly rejected.
  now += WEB_SESSION_REFRESH_GRACE_MS + 1_000;
  const confirmedNext = await store.refresh(recoveredFromSleep.refreshToken);
  assert.ok(confirmedNext && confirmedNext.rotated && confirmedNext.refreshToken);
  assert.equal(
    await store.refresh(rotated1.refreshToken),
    undefined,
    `${driverLabel}: superseded R2 must be rejected once R4 progressed the session`,
  );

  // 5. Sliding 30-day renewal + absolute 90-day ceiling.
  let currentRefresh = confirmedNext.refreshToken;
  // Day 20 -> slides to Day 50
  now = Date.UTC(2026, 0, 1) + 20 * 24 * 60 * 60 * 1000;
  const d20 = await store.refresh(currentRefresh);
  assert.ok(d20 && d20.refreshToken);
  currentRefresh = d20.refreshToken;
  // Day 45 (past original 30d window!) -> succeeds thanks to sliding window!
  now = Date.UTC(2026, 0, 1) + 45 * 24 * 60 * 60 * 1000;
  const d45 = await store.refresh(currentRefresh);
  assert.ok(d45 && d45.refreshToken);
  currentRefresh = d45.refreshToken;
  // Day 70 -> refresh_expires capped at Day 90 (20 days remaining, not 30 days!)
  now = Date.UTC(2026, 0, 1) + 70 * 24 * 60 * 60 * 1000;
  const d70 = await store.refresh(currentRefresh);
  assert.ok(d70 && d70.refreshToken);
  assert.equal(
    Date.parse(d70.refreshExpiresAt),
    Date.UTC(2026, 0, 1) + 90 * 24 * 60 * 60 * 1000,
    `${driverLabel}: refresh_expires must respect absolute 90-day ceiling`,
  );
  assert.equal(d70.refreshMaxAgeSeconds, 20 * 24 * 60 * 60);
  currentRefresh = d70.refreshToken;
  // Day 90 + 1ms -> strictly rejected despite sliding activity.
  now = Date.UTC(2026, 0, 1) + 90 * 24 * 60 * 60 * 1000 + 1;
  assert.equal(await store.refresh(currentRefresh), undefined);

  // 6. Revocation immediately invalidates access, refresh, and isActive() (reset clock to fresh session).
  now = Date.UTC(2026, 5, 1, 0, 0, 0);
  const revokable = await store.issue('invite', 'Chrome · Linux');
  assert.equal(await store.isActive(revokable.sessionId), true);
  const revokableRotated = await store.refresh(revokable.refreshToken);
  assert.ok(revokableRotated && revokableRotated.refreshToken);
  assert.equal(await store.revokeById(revokable.sessionId), revokable.sessionId);
  assert.equal(await store.revokeById(revokable.sessionId), undefined);
  assert.equal(await store.isActive(revokable.sessionId), false);
  assert.equal(await store.resolveAccess(revokableRotated.accessToken), undefined);
  assert.equal(await store.resolveAccess(revokable.accessToken), undefined);
  assert.equal(await store.refresh(revokableRotated.refreshToken), undefined);
  assert.equal(await store.inspectRefreshFailure?.(revokableRotated.refreshToken), 'revoked');

  // Revoke by refresh & revoke by access return revoked sessionId.
  const byRefresh = await store.issue('password', 'Safari · macOS');
  assert.equal(await store.revokeByRefresh(byRefresh.refreshToken), byRefresh.sessionId);
  assert.equal(await store.isActive(byRefresh.sessionId), false);
  assert.equal(await store.resolveAccess(byRefresh.accessToken), undefined);

  const byAccess = await store.issue('local_approval', 'Edge · macOS');
  assert.equal(await store.revokeByAccess(byAccess.accessToken), byAccess.sessionId);
  assert.equal(await store.isActive(byAccess.sessionId), false);
  assert.equal(await store.refresh(byAccess.refreshToken), undefined);

  // 7. One-time consumption of legacy password_sessions & browser_grants.
  const verifier = await storage.journal.passwordVerifier();
  assert.ok(verifier);
  const legacyPw = await storage.journal.issuePasswordSession(verifier);
  assert.ok(legacyPw);
  assert.equal(await storage.journal.consumePasswordSession?.(legacyPw), true);
  assert.equal(await storage.journal.consumePasswordSession?.(legacyPw), false);
  assert.equal(await storage.journal.hasPasswordSession(legacyPw), false);

  const legacyGrant = await storage.journal.issueBrowserGrant();
  assert.equal(await storage.journal.consumeBrowserGrant?.(legacyGrant), true);
  assert.equal(await storage.journal.consumeBrowserGrant?.(legacyGrant), false);
  assert.equal(await storage.journal.hasBrowserGrant(legacyGrant), false);

  // Silence unused constant lint check while confirming sliding TTL is 30d.
  assert.equal(WEB_SESSION_REFRESH_SLIDING_MS, 30 * 24 * 60 * 60 * 1000);
}

test('web_sessions storage contract is 100% symmetric across SQLite and PostgreSQL (PGlite)', async (t) => {
  const sqliteDir = await mkdtemp(join(tmpdir(), 'pier-websess-sqlite-'));
  const pgDir = await mkdtemp(join(tmpdir(), 'pier-websess-pg-'));
  const sqliteStorage = createSqliteHubStorage({ stateDir: sqliteDir, name: 'SQLite Hub' });
  await sqliteStorage.init();
  t.after(async () => {
    await sqliteStorage.close();
    await rm(sqliteDir, { recursive: true, force: true });
  });

  await runWebSessionStorageContract(t, 'sqlite', sqliteStorage);

  const pglite = new PGlite();
  await pglite.waitReady;
  const pgSocket = new PGLiteSocketServer({
    db: pglite,
    host: '127.0.0.1',
    port: 0,
    maxConnections: 16,
  });
  await pgSocket.start();
  const [host, portRaw] = pgSocket.getServerConn().split(':');
  const pgStorage = createPostgresHubStorage({
    stateDir: pgDir,
    name: 'Postgres Hub',
    connectionString: `postgres://postgres@${host}:${portRaw}/postgres`,
  });
  t.after(async () => {
    await pgStorage.close();
    await pgSocket.stop();
    await pglite.close();
    await rm(pgDir, { recursive: true, force: true });
  });
  await pgStorage.init();

  await runWebSessionStorageContract(t, 'postgres', pgStorage);
});

test('summarizeDeviceLabel extracts privacy-safe browser and OS labels without raw UA leakage', () => {
  assert.equal(
    summarizeDeviceLabel(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    ),
    'Chrome · macOS',
  );
  assert.equal(
    summarizeDeviceLabel(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    ),
    'Safari · iOS',
  );
  assert.equal(
    summarizeDeviceLabel(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
    ),
    'Edge · Windows',
  );
  assert.equal(summarizeDeviceLabel(undefined), 'Browser');
});

test('web session HTTP endpoints enforce CSRF, dynamic Secure/Path cookie attributes, revocation, and legacy auth compatibility', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-websess-http-'));
  const journal = new SendJournal(dir);
  const password = journal.generatedPassword();
  assert.ok(password);
  const serviceToken = 'S'.repeat(43);

  const app = buildServer({
    service: createEmptyService(),
    journal,
    publicBasePath: '/pier',
    trustForwardedPrefix: true,
    policy: {
      serviceTokens: [serviceToken],
      resolvePrincipal(req) {
        if (req.headers.authorization === 'Bearer non-admin-user') {
          return { id: 'bob', role: 'user' as const };
        }
        return undefined;
      },
    },
  });
  await app.ready();
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Plain HTTP LAN test IP (RFC 5737): cookie omits Secure and honors publicBasePath.
  const invite1 = journal.issueAccessLink();
  const httpRedeem = await app.inject({
    method: 'POST',
    url: '/api/access/redeem',
    remoteAddress: '192.0.2.50',
    headers: {
      host: '192.0.2.10:4477',
      origin: 'http://192.0.2.10:4477',
      'content-type': 'application/json',
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0 Safari/537.36',
    },
    payload: { invite: invite1 },
  });
  assert.equal(httpRedeem.statusCode, 200);
  const httpRedeemBody = httpRedeem.json();
  assert.notEqual(httpRedeemBody.token, journal.token);
  const httpCookie = parseSetCookies(httpRedeem.headers['set-cookie'])[0] ?? '';
  assert.match(httpCookie, /^pier_refresh=[A-Za-z0-9_-]{43}; /);
  assert.match(httpCookie, /Path=\/pier\/api\/access\/session;/);
  assert.match(httpCookie, /Max-Age=2592000;/);
  assert.match(httpCookie, /HttpOnly;/);
  assert.match(httpCookie, /SameSite=Lax/);
  assert.doesNotMatch(httpCookie, /;\s*Secure/i, 'plain HTTP must omit Secure attribute');

  // 2. HTTPS behind loopback proxy + X-Forwarded-Prefix: cookie includes Secure and forwarded Path.
  const httpsLogin = await app.inject({
    method: 'POST',
    url: '/api/access/password/login',
    remoteAddress: '127.0.0.1',
    headers: {
      host: '192.0.2.10:4477',
      origin: 'https://192.0.2.10:4477',
      'x-forwarded-proto': 'https',
      'x-forwarded-prefix': '/custom-prefix',
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
    },
    payload: { password },
  });
  assert.equal(httpsLogin.statusCode, 200);
  const httpsCookie = parseSetCookies(httpsLogin.headers['set-cookie'])[0] ?? '';
  assert.match(httpsCookie, /Path=\/custom-prefix\/api\/access\/session;/);
  assert.match(httpsCookie, /;\s*Secure$/);

  // 3. CSRF protection on /api/access/session/refresh and /api/access/session/logout.
  const rawRefreshToken = extractRefreshCookieValue(httpRedeem.headers['set-cookie']);
  if (!rawRefreshToken) {
    assert.fail('expected pier_refresh cookie from /api/access/redeem');
  }
  const refreshToken: string = rawRefreshToken;
  for (const endpoint of ['/api/access/session/refresh', '/api/access/session/logout']) {
    const missingOrigin = await app.inject({
      method: 'POST',
      url: endpoint,
      headers: {
        host: '192.0.2.10:4477',
        'content-type': 'application/json',
        cookie: `pier_refresh=${refreshToken}`,
      },
      payload: {},
    });
    assert.equal(missingOrigin.statusCode, 403);
    assert.equal(missingOrigin.json().error.code, 'origin_denied');

    const crossSite = await app.inject({
      method: 'POST',
      url: endpoint,
      headers: {
        host: '192.0.2.10:4477',
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
        cookie: `pier_refresh=${refreshToken}`,
      },
      payload: {},
    });
    assert.equal(crossSite.statusCode, 403);
  }

  // 4. Valid same-origin refresh rotates cookie and returns new access token.
  const refreshed = await app.inject({
    method: 'POST',
    url: '/api/access/session/refresh',
    headers: {
      host: '192.0.2.10:4477',
      origin: 'http://192.0.2.10:4477',
      'content-type': 'application/json',
      cookie: `pier_refresh=${refreshToken}`,
    },
    payload: {},
  });
  assert.equal(refreshed.statusCode, 200);
  const rotatedCookieVal = extractRefreshCookieValue(refreshed.headers['set-cookie']);
  assert.ok(rotatedCookieVal && rotatedCookieVal !== refreshToken);
  const newAccessToken = refreshed.json().token as string;
  assert.ok(newAccessToken && newAccessToken !== httpRedeemBody.token);

  // 4a. Dropped Set-Cookie recovery inside 30s grace window: replaying the previous cookie
  // immediately re-emits Set-Cookie for the rotated refresh token so mobile/PWA jars heal.
  const graceHealRes = await app.inject({
    method: 'POST',
    url: '/api/access/session/refresh',
    headers: {
      host: '192.0.2.10:4477',
      origin: 'http://192.0.2.10:4477',
      'content-type': 'application/json',
      cookie: `pier_refresh=${refreshToken}`,
    },
    payload: {},
  });
  assert.equal(graceHealRes.statusCode, 200);
  assert.equal(graceHealRes.json().token, newAccessToken);
  assert.equal(
    extractRefreshCookieValue(graceHealRes.headers['set-cookie']),
    rotatedCookieVal,
    'replaying prev_refresh_digest inside grace window must re-emit Set-Cookie with current refresh token',
  );

  // 4b. Presenting the already-healed current cookie inside grace does NOT emit a redundant cookie.
  const graceCurrentRes = await app.inject({
    method: 'POST',
    url: '/api/access/session/refresh',
    headers: {
      host: '192.0.2.10:4477',
      origin: 'http://192.0.2.10:4477',
      'content-type': 'application/json',
      cookie: `pier_refresh=${rotatedCookieVal}`,
    },
    payload: {},
  });
  assert.equal(graceCurrentRes.statusCode, 200);
  assert.equal(graceCurrentRes.json().token, newAccessToken);
  assert.equal(extractRefreshCookieValue(graceCurrentRes.headers['set-cookie']), undefined);

  // 5. GET /api/access/sessions & DELETE /api/access/sessions/:id authz & revocation.
  assert.equal((await app.inject({ method: 'GET', url: '/api/access/sessions' })).statusCode, 401);
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: '/api/access/sessions',
        headers: { authorization: 'Bearer non-admin-user' },
      })
    ).statusCode,
    403,
  );
  const sessionsRes = await app.inject({
    method: 'GET',
    url: '/api/access/sessions',
    headers: { authorization: 'Bearer ' + newAccessToken },
  });
  assert.equal(sessionsRes.statusCode, 200);
  const sessions = sessionsRes.json().sessions as Array<{
    id: string;
    current: boolean;
    authMethod: string;
    deviceLabel: string;
  }>;
  assert.equal(sessions.length, 2);
  assert.equal(sessions.find((s) => s.id === httpRedeemBody.sessionId)?.current, true);
  assert.equal(sessions.find((s) => s.id === httpsLogin.json().sessionId)?.current, false);

  // Revoking the second session immediately breaks its access token.
  const otherSessionId = httpsLogin.json().sessionId as string;
  const otherAccessToken = httpsLogin.json().token as string;
  const delRes = await app.inject({
    method: 'DELETE',
    url: `/api/access/sessions/${otherSessionId}`,
    headers: { authorization: 'Bearer ' + newAccessToken },
  });
  assert.equal(delRes.statusCode, 200);
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: '/api/access',
        headers: { authorization: 'Bearer ' + otherAccessToken },
      })
    ).statusCode,
    401,
  );

  // 6. Logout revokes active session and clears cookie with Max-Age=0.
  const logoutRes = await app.inject({
    method: 'POST',
    url: '/api/access/session/logout',
    headers: {
      host: '192.0.2.10:4477',
      origin: 'http://192.0.2.10:4477',
      'content-type': 'application/json',
      cookie: `pier_refresh=${rotatedCookieVal}`,
    },
    payload: {},
  });
  assert.equal(logoutRes.statusCode, 200);
  assert.equal(logoutRes.json().revoked, true);
  assert.match(String(logoutRes.headers['set-cookie'] ?? ''), /pier_refresh=;.*Max-Age=0/);
  assert.match(
    String(logoutRes.headers['set-cookie'] ?? ''),
    /pier_assets=; Path=\/pier\/api\/plugins\/; Max-Age=0/,
  );
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: '/api/access',
        headers: { authorization: 'Bearer ' + newAccessToken },
      })
    ).statusCode,
    401,
  );

  // 7. Backward compatibility: Master Token, serviceTokens, and legacy password_sessions still work.
  const legacyPwToken = journal.issuePasswordSession(journal.passwordVerifier()!);
  assert.ok(legacyPwToken);
  for (const credential of [journal.token, serviceToken, legacyPwToken]) {
    const res = await app.inject({
      method: 'GET',
      url: '/api/access',
      headers: { authorization: 'Bearer ' + credential },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().isAdmin, true);
  }
});

test('web_sessions recovers dropped Set-Cookie across fresh daemon restart (cold grace cache) and supports unconfirmed logout', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-websess-restart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const first = createSqliteHubStorage({ stateDir: dir, name: 'Restart Hub 1' });
  await first.init();
  const issued = await first.journal.webSessions!.issue('password', 'Chrome · Android');
  // Rotate R1 -> R2 (unconfirmed; simulates dropped Set-Cookie before restart).
  const rot = await first.journal.webSessions!.refresh(issued.refreshToken, 'Chrome · Android');
  assert.ok(rot && rot.rotated && rot.refreshToken);
  await first.close();

  // Brand-new storage instance (cold in-memory graceCache) immediately after restart:
  // replaying R1 inside 30s grace must rotate to a fresh R3 (never returning 200 without cookie).
  const second = createSqliteHubStorage({ stateDir: dir, name: 'Restart Hub 2' });
  await second.init();
  t.after(() => second.close());

  const healed = await second.journal.webSessions!.refresh(issued.refreshToken, 'Chrome · Android');
  assert.ok(healed && healed.rotated && healed.refreshToken);
  assert.notEqual(healed.refreshToken, issued.refreshToken);
  assert.notEqual(healed.refreshToken, rot.refreshToken);

  // Logout presenting the still-unconfirmed R1 cookie must still revoke the session cleanly.
  const revokedId = await second.journal.webSessions!.revokeByRefresh(issued.refreshToken);
  assert.equal(revokedId, issued.sessionId);
  assert.equal(await second.journal.webSessions!.isActive(issued.sessionId), false);
});

test('PierClient HTTP and SSE share single-flight 401 refresh and preserve transient 503 errors', async () => {
  let refreshCount = 0;
  let currentServerToken = 'token-v2';

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const auth = new Headers(init?.headers).get('authorization');
    if (url.endsWith('/api/access')) {
      if (auth === `Bearer ${currentServerToken}`) {
        return new Response(JSON.stringify({ id: 'admin', role: 'admin', isAdmin: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'expired' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(null, { status: 404 });
  };

  const client = new PierClient({
    baseUrl: 'http://127.0.0.1:4477',
    token: 'token-v1',
    fetch: mockFetch,
    onTokenExpired: async () => {
      refreshCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return currentServerToken;
    },
  });

  // Two concurrent 401s coalesce onto one single-flight refresh and retry transparently.
  const [a, b] = await Promise.all([client.access(), client.access()]);
  assert.equal(a.isAdmin, true);
  assert.equal(b.isAdmin, true);
  assert.equal(refreshCount, 1);

  // Subsequent request already uses token-v2 without triggering another refresh.
  const c = await client.access();
  assert.equal(c.isAdmin, true);
  assert.equal(refreshCount, 1);

  // Transient 503 from onTokenExpired propagates as 503 (never misclassified as 401).
  currentServerToken = 'token-v3';
  const flakyClient = new PierClient({
    baseUrl: 'http://127.0.0.1:4477',
    token: 'token-v2',
    fetch: mockFetch,
    onTokenExpired: async () => {
      throw new PierClientError('server_shutting_down', 'restarting', 503);
    },
  });
  await assert.rejects(
    () => flakyClient.access(),
    (err: unknown) => err instanceof PierClientError && err.status === 503,
  );

  // SSE stream also refreshes on 401 and reads updated token cleanly.
  let sseRefreshed = 0;
  let sseReady = false;
  const sseFetch: typeof fetch = async (_input, init) => {
    const auth = new Headers(init?.headers).get('authorization');
    if (auth !== 'Bearer sse-token-2') {
      return new Response(null, { status: 401, statusText: 'Unauthorized' });
    }
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('id: 1\nevent: ready\ndata: {}\n\n'));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SSE ready timeout')), 5000);
    const stop = openPierEventStream({
      base: 'http://127.0.0.1:4477',
      token: 'sse-token-1',
      transport: sseFetch,
      onEvent: () => undefined,
      options: {
        onTokenExpired: async () => {
          sseRefreshed += 1;
          return 'sse-token-2';
        },
        onReady: () => {
          sseReady = true;
          clearTimeout(timer);
          stop();
          resolve();
        },
        onError: (msg, closed) => {
          if (closed) {
            clearTimeout(timer);
            stop();
            reject(new Error(`Unexpected SSE close: ${msg}`));
          }
        },
      },
    });
  });
  assert.equal(sseReady, true);
  assert.equal(sseRefreshed, 1);
});

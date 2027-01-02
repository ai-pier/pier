import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Pool } from 'pg';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type Session,
} from '../packages/core/src/index.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import {
  createHubStorage,
  createPierHub,
  createPostgresHubStorage,
  createSqliteHubStorage,
  type PierHubStorage,
} from '../packages/hub/src/index.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PostgresJournalStorage } from '../apps/daemon/src/storage/postgres-journal.ts';
import { postgresTables } from '../apps/daemon/src/storage/postgres-schema.ts';
import type { PgRunner } from '../apps/daemon/src/storage/postgres.ts';
import { pairWithCode } from '../apps/daemon/src/device-pairing.ts';
import { PierService } from '../packages/core/src/service.ts';

const execFileAsync = promisify(execFile);

interface PgFixture {
  db: PGlite;
  server: PGLiteSocketServer;
  host: string;
  port: number;
  connectionString: string;
  close(): Promise<void>;
}

async function startEmbeddedPostgres(): Promise<PgFixture> {
  const db = new PGlite();
  await db.waitReady;
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 16 });
  await server.start();
  const [host, portRaw] = server.getServerConn().split(':');
  const port = Number(portRaw);
  return {
    db,
    server,
    host,
    port,
    connectionString: `postgres://postgres@${host}:${port}/postgres`,
    async close() {
      await server.stop();
      await db.close();
    },
  };
}

/**
 * Minimal PG v3 CleartextPassword auth proxy in front of PGLiteSocketServer so real `pg.Pool`
 * clients execute the full authentication handshake and invoke `password: async () => token`.
 */
async function startCleartextAuthProxy(
  upstreamHost: string,
  upstreamPort: number,
  expectedToken: () => string,
): Promise<{ port: number; receivedPasswords: string[]; close(): Promise<void> }> {
  const receivedPasswords: string[] = [];
  const sockets = new Set<Socket>();

  const encodePgError = (code: string, message: string): Buffer => {
    const payload = Buffer.concat([
      Buffer.from('SERROR\0', 'utf8'),
      Buffer.from(`C${code}\0`, 'utf8'),
      Buffer.from(`M${message}\0`, 'utf8'),
      Buffer.from([0]),
    ]);
    const out = Buffer.alloc(1 + 4 + payload.length);
    out[0] = 0x45; // 'E' ErrorResponse
    out.writeInt32BE(4 + payload.length, 1);
    payload.copy(out, 5);
    return out;
  };

  const server = createServer((client) => {
    sockets.add(client);
    let phase: 'startup' | 'password' | 'proxy' = 'startup';
    let buffer = Buffer.alloc(0);
    let savedStartup = Buffer.alloc(0);
    let upstream: Socket | undefined;

    client.on('close', () => {
      sockets.delete(client);
      upstream?.destroy();
    });

    const cleanup = () => {
      upstream?.destroy();
      client.destroy();
    };
    client.on('error', cleanup);

    const onData = (chunk: Buffer) => {
      if (phase === 'proxy') {
        upstream?.write(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);

      while (true) {
        if (phase === 'startup') {
          if (buffer.length < 8) return;
          const length = buffer.readInt32BE(0);
          if (buffer.length < length) return;
          const code = buffer.readInt32BE(4);
          // Reject SSLRequest (80877103) with 'N' so client proceeds in cleartext on loopback.
          if (length === 8 && code === 80877103) {
            buffer = buffer.subarray(8);
            client.write(Buffer.from('N', 'ascii'));
            continue;
          }
          savedStartup = Buffer.from(buffer.subarray(0, length));
          buffer = buffer.subarray(length);
          phase = 'password';
          // Send AuthenticationCleartextPassword ('R', len=8, authType=3).
          const authReq = Buffer.alloc(9);
          authReq[0] = 0x52; // 'R'
          authReq.writeInt32BE(8, 1);
          authReq.writeInt32BE(3, 5);
          client.write(authReq);
          continue;
        }

        if (phase === 'password') {
          if (buffer.length < 5) return;
          const msgType = buffer[0];
          const msgLen = buffer.readInt32BE(1);
          if (buffer.length < 1 + msgLen) return;
          const body = buffer.subarray(5, 1 + msgLen);
          buffer = buffer.subarray(1 + msgLen);
          if (msgType !== 0x70) {
            client.end(encodePgError('08P01', 'expected PasswordMessage'));
            return;
          }
          const nul = body.indexOf(0);
          const password = (nul >= 0 ? body.subarray(0, nul) : body).toString('utf8');
          receivedPasswords.push(password);
          if (password !== expectedToken()) {
            client.end(encodePgError('28P01', 'password authentication failed for user'));
            return;
          }
          phase = 'proxy';
          upstream = createConnection({ host: upstreamHost, port: upstreamPort }, () => {
            upstream!.write(savedStartup);
            if (buffer.length > 0) {
              upstream!.write(buffer);
              buffer = Buffer.alloc(0);
            }
          });
          upstream.on('data', (uChunk) => client.write(uChunk));
          upstream.on('close', () => client.end());
          upstream.on('error', cleanup);
          return;
        }
      }
    };

    client.on('data', onData);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    port: addr.port,
    receivedPasswords,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function getClosedLoopbackPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function makeSampleSession(id: string, agent: 'codex' | 'claude' = 'codex'): Session {
  return {
    id,
    nativeId: id.split('.').pop()!,
    agent,
    cwd: '/workspace/demo',
    title: 'Sample ' + id,
    updatedAt: '2026-12-16T00:00:00.000Z',
    activity: { state: 'idle' },
  };
}

/**
 * Symmetric contract suite executed identically against SQLite and PostgreSQL storage backends.
 */
async function runSymmetricStorageContract(
  createBackend: () => Promise<{ storage: PierHubStorage; reopen: () => Promise<PierHubStorage> }>,
) {
  const { storage, reopen } = await createBackend();
  try {
    await storage.init();
    // Idempotent second init() must succeed cleanly.
    await storage.init();

    assert.equal(await storage.ping(), true);
    assert.equal(await storage.devices.ping(), true);
    assert.equal(await storage.journal.ping(), true);
    assert.ok(storage.devices.id.length > 0);
    assert.ok(storage.journal.token.length >= 32);

    const hubId = storage.devices.id;
    const masterToken = storage.journal.token;

    // -----------------------------------------------------------------------
    // 1. DevicesStorage: invitations, concurrent one-time anti-replay, CRUD
    // -----------------------------------------------------------------------
    const raceCode = await storage.devices.issueInvitation('alice');
    const raceDeviceIds = Array.from({ length: 5 }, () => randomUUID());
    const raceTokens = raceDeviceIds.map(() => randomBytes(32).toString('base64url'));
    const raceResults = await Promise.allSettled(
      raceDeviceIds.map((devId, idx) =>
        storage.devices.redeem(raceCode, devId, `Node-${idx}`, raceTokens[idx]),
      ),
    );
    const winners = raceResults.filter((r) => r.status === 'fulfilled');
    const losers = raceResults.filter((r) => r.status === 'rejected');
    assert.equal(winners.length, 1, 'exactly one concurrent racer may redeem a one-time pair code');
    assert.equal(losers.length, 4);
    for (const loser of losers) {
      assert.equal(loser.status, 'rejected');
      assert.ok(loser.reason instanceof PierError);
      assert.equal(loser.reason.code, 'pair_expired');
      assert.equal(loser.reason.status, 410);
    }

    const winnerIdx = raceResults.findIndex((r) => r.status === 'fulfilled');
    const aliceDeviceId = raceDeviceIds[winnerIdx];
    const aliceDeviceToken = raceTokens[winnerIdx];
    // Idempotent retry with identical (code, deviceId, token) succeeds.
    assert.deepEqual(
      await storage.devices.redeem(raceCode, aliceDeviceId, `Node-${winnerIdx}`, aliceDeviceToken),
      { hubId },
    );
    assert.equal(await storage.devices.authorized(aliceDeviceId, aliceDeviceToken), true);
    assert.equal(await storage.devices.authorized(aliceDeviceId, 'wrong-token'), false);

    // Owner conflict protection on redeem & enroll.
    const bobInvite = await storage.devices.issueInvitation('bob');
    await assert.rejects(
      () =>
        storage.devices.redeem(
          bobInvite,
          aliceDeviceId,
          'Hijack',
          randomBytes(32).toString('base64url'),
        ),
      (err: unknown) =>
        err instanceof PierError && err.code === 'device_owner_conflict' && err.status === 409,
    );
    // Because hijack rolled back, bobInvite must still be usable by Bob's own device!
    const bobDeviceId = randomUUID();
    const bobDeviceToken = randomBytes(32).toString('base64url');
    assert.deepEqual(
      await storage.devices.redeem(bobInvite, bobDeviceId, 'Bob Linux', bobDeviceToken),
      { hubId },
    );

    // Enroll refresh + owner conflict.
    const bobRefreshedToken = randomBytes(32).toString('base64url');
    const enrolled = await storage.devices.enroll(
      bobDeviceId,
      'Bob Devbox',
      bobRefreshedToken,
      'bob',
    );
    assert.deepEqual(enrolled, { hubId, ownerId: 'bob' });
    assert.equal(await storage.devices.authorized(bobDeviceId, bobDeviceToken), false);
    assert.equal(await storage.devices.authorized(bobDeviceId, bobRefreshedToken), true);
    await assert.rejects(
      () => storage.devices.enroll(bobDeviceId, 'Steal', bobRefreshedToken, 'charlie'),
      (err: unknown) => err instanceof PierError && err.code === 'device_owner_conflict',
    );

    const maintenance = {
      state: 'upgrading',
      fromVersion: '1.0.0',
      targetVersion: '2.0.0',
      expectedReturnSec: 180,
      at: new Date().toISOString(),
    } as const;
    await storage.devices.setMaintenance(aliceDeviceId, maintenance);
    // Metadata, snapshots (preserving failed-agent sessions), list filtering, rename.
    await storage.devices.updateMetadata(aliceDeviceId, {
      platform: 'linux/x64',
      nodeVersion: 'v24.17.0',
    });
    const sCodex = makeSampleSession('codex.111111111111111111111111.s1', 'codex');
    const sClaude = makeSampleSession('claude.222222222222222222222222.s2', 'claude');
    await storage.devices.snapshot(aliceDeviceId, [sCodex, sClaude], []);
    // When claude reports an issue, its previous session snapshot must be preserved!
    await storage.devices.snapshot(
      aliceDeviceId,
      [sCodex],
      [{ agent: 'claude', code: 'source_unavailable', message: 'offline' }],
    );
    const aliceFetched = await storage.devices.get(aliceDeviceId);
    assert.ok(aliceFetched);
    assert.equal(aliceFetched.platform, 'linux/x64');
    assert.equal(aliceFetched.nodeVersion, 'v24.17.0');
    assert.equal(aliceFetched.sessions.length, 2);
    assert.equal(aliceFetched.issues.length, 1);
    assert.deepEqual(aliceFetched.maintenance, maintenance);
    assert.deepEqual((await storage.devices.list('alice'))[0].maintenance, maintenance);
    assert.equal((await storage.devices.list('bob'))[0].maintenance, undefined);
    await storage.devices.setMaintenance(aliceDeviceId, undefined);
    assert.equal((await storage.devices.get(aliceDeviceId))?.maintenance, undefined);

    assert.equal((await storage.devices.list()).length, 2);
    assert.deepEqual(
      (await storage.devices.list('alice')).map((d) => d.id),
      [aliceDeviceId],
    );
    assert.equal(
      await storage.devices.rename(aliceDeviceId, 'Alice Workstation'),
      'Alice Workstation',
    );
    await assert.rejects(
      () => storage.devices.rename(randomUUID(), 'Nope'),
      (err: unknown) => err instanceof PierError && err.code === 'device_not_found',
    );

    // Remote operation routing idempotency + conflict detection.
    const opId = randomUUID();
    await storage.devices.registerOperation(opId, aliceDeviceId, sCodex.id, 'message', {
      text: 'hi',
    });
    await storage.devices.registerOperation(opId, aliceDeviceId, sCodex.id, 'message', {
      text: 'hi',
    });
    assert.equal((await storage.devices.operationRoute(opId))?.device, aliceDeviceId);
    await assert.rejects(
      () =>
        storage.devices.registerOperation(opId, aliceDeviceId, sCodex.id, 'message', {
          text: 'different',
        }),
      (err: unknown) => err instanceof PierError && err.code === 'request_conflict',
    );

    // Prune offline skips online devices and removes stale offline ones.
    const pruned = await storage.devices.pruneOffline(0, (id) => id === aliceDeviceId);
    assert.deepEqual(
      pruned.map((item) => item.id),
      [bobDeviceId],
    );
    assert.equal(await storage.devices.get(bobDeviceId), undefined);

    // -----------------------------------------------------------------------
    // 2. JournalStorage: permission locks, isolation, shares, grants, sends
    // -----------------------------------------------------------------------
    const lockedSessionId = 'codex.111111111111111111111111.locked-sess';
    const initialLock = await storage.journal.lockSessionPermissionMode(lockedSessionId, 'auto');
    assert.equal(initialLock.maxPermissionMode, 'auto');
    // Idempotent repeat returns same lockedAt.
    assert.deepEqual(
      await storage.journal.lockSessionPermissionMode(lockedSessionId, 'auto'),
      initialLock,
    );
    // Raising ceiling above lock is rejected with 403 permission_locked.
    await assert.rejects(
      () => storage.journal.lockSessionPermissionMode(lockedSessionId, 'full-access'),
      (err: unknown) =>
        err instanceof PierError && err.code === 'permission_locked' && err.status === 403,
    );
    // Tightening ceiling to read-only succeeds and updates remembered permission mode.
    const tightened = await storage.journal.lockSessionPermissionMode(lockedSessionId, 'read-only');
    assert.equal(tightened.maxPermissionMode, 'read-only');
    assert.equal(await storage.journal.sessionPermissionMode(lockedSessionId), 'read-only');
    // Remembering a mode above the lock is ignored.
    await storage.journal.rememberSessionPermissionMode(lockedSessionId, 'full-access');
    assert.equal(await storage.journal.sessionPermissionMode(lockedSessionId), 'read-only');
    // Raising back to 'auto' is still forbidden.
    await assert.rejects(
      () => storage.journal.lockSessionPermissionMode(lockedSessionId, 'auto'),
      (err: unknown) => err instanceof PierError && err.code === 'permission_locked',
    );
    assert.equal(
      (await storage.journal.allSessionPermissionLocks()).get(lockedSessionId)?.maxPermissionMode,
      'read-only',
    );

    // Revisioned durable preference + optimistic CAS, identical on every backend.
    const casSessionId = 'codex.222222222222222222222222.cas-sess';
    assert.deepEqual(await storage.journal.sessionPermissionPreference(casSessionId), {
      revision: 0,
    });
    assert.equal(await storage.journal.rememberSessionPermissionMode(casSessionId, 'plan'), true);
    assert.deepEqual(await storage.journal.sessionPermissionPreference(casSessionId), {
      mode: 'plan',
      revision: 1,
    });
    assert.equal(
      await storage.journal.rememberSessionPermissionMode(casSessionId, 'acceptEdits'),
      true,
    );
    assert.deepEqual(await storage.journal.sessionPermissionPreference(casSessionId), {
      mode: 'acceptEdits',
      revision: 2,
    });
    // A stale expected revision loses: the newer preference survives untouched.
    assert.equal(
      await storage.journal.rememberSessionPermissionMode(casSessionId, 'plan', {
        expectedRevision: 1,
      }),
      false,
    );
    assert.deepEqual(await storage.journal.sessionPermissionPreference(casSessionId), {
      mode: 'acceptEdits',
      revision: 2,
    });
    // The current revision CAS succeeds and bumps.
    assert.equal(
      await storage.journal.rememberSessionPermissionMode(casSessionId, 'auto', {
        expectedRevision: 2,
      }),
      true,
    );
    assert.deepEqual(await storage.journal.sessionPermissionPreference(casSessionId), {
      mode: 'auto',
      revision: 3,
    });
    // A missing row is baseline revision 0: only expectedRevision 0 may insert it.
    const casBaselineId = 'codex.333333333333333333333333.cas-baseline';
    assert.equal(
      await storage.journal.rememberSessionPermissionMode(casBaselineId, 'read-only', {
        expectedRevision: 1,
      }),
      false,
    );
    assert.deepEqual(await storage.journal.sessionPermissionPreference(casBaselineId), {
      revision: 0,
    });
    assert.equal(
      await storage.journal.rememberSessionPermissionMode(casBaselineId, 'read-only', {
        expectedRevision: 0,
      }),
      true,
    );
    assert.deepEqual(await storage.journal.sessionPermissionPreference(casBaselineId), {
      mode: 'read-only',
      revision: 1,
    });

    // Hidden / ephemeral session isolation + delegatedOwnerId.
    const iso = await storage.journal.setSessionIsolation(lockedSessionId, {
      visibility: 'hidden',
      ephemeral: true,
      delegatedOwnerId: 'bob',
    });
    assert.equal(iso.visibility, 'hidden');
    assert.equal(iso.ephemeral, true);
    assert.equal(iso.delegatedOwnerId, 'bob');
    assert.deepEqual(await storage.journal.sessionIsolation(lockedSessionId), iso);
    assert.equal(
      (await storage.journal.allSessionIsolations()).get(lockedSessionId)?.delegatedOwnerId,
      'bob',
    );

    // Session custom titles: normalize, update, length guard, clear, and persist across restart.
    assert.equal(await storage.journal.sessionTitle(lockedSessionId), undefined);
    const savedTitle = await storage.journal.setSessionTitle(
      lockedSessionId,
      '  Release\r\n\tChecklist \u0007 v1  ',
    );
    assert.equal(savedTitle, 'Release Checklist v1');
    assert.equal(await storage.journal.sessionTitle(lockedSessionId), 'Release Checklist v1');
    assert.equal(
      (await storage.journal.allSessionTitles()).get(lockedSessionId),
      'Release Checklist v1',
    );
    await assert.rejects(
      () => storage.journal.setSessionTitle(lockedSessionId, 'a'.repeat(161)),
      (err: unknown) => err instanceof PierError && err.code === 'invalid_request',
    );
    const secondTitleSession = 'codex.bbbbbbbbbbbbbbbbbbbbbbbb.reset-me';
    assert.equal(
      await storage.journal.setSessionTitle(secondTitleSession, 'Temp Title'),
      'Temp Title',
    );
    assert.equal(await storage.journal.setSessionTitle(secondTitleSession, '  \n\t  '), null);
    assert.equal(await storage.journal.sessionTitle(secondTitleSession), undefined);
    assert.equal((await storage.journal.allSessionTitles()).has(secondTitleSession), false);

    // An unescaped LIKE on the encoded scope "team%25_ops" would also match "teamX25Yops".
    const scope = 'team%_ops';
    const { journal } = storage;
    assert.equal(await journal.setSessionArchived(sCodex.id, true), true);
    assert.equal(await journal.isSessionArchived(sCodex.id, 'admin'), true);
    assert.equal(await journal.isSessionArchived(sCodex.id, scope), false);
    await journal.setSessionArchived(lockedSessionId, true, 'teamX25Yops');
    await journal.setSessionArchived(sCodex.id, true, scope);
    await journal.setSessionArchived(` ${sClaude.id} `, true, ` ${scope} `);
    assert.deepEqual(await journal.archivedSessionIds(scope), new Set([sCodex.id, sClaude.id]));
    assert.equal(await journal.setSessionArchived(sCodex.id, false, scope), false);
    assert.equal(await journal.isSessionArchived(sCodex.id, scope), false);
    assert.deepEqual(await journal.archivedSessionIds(), new Set([sCodex.id]));
    await assert.rejects(() => journal.setSessionArchived(' ', true), {
      code: 'invalid_request',
      status: 400,
    });
    await assert.rejects(() => journal.archivedSessionIds(' '), {
      code: 'invalid_request',
      status: 400,
    });

    // SessionGrant lifecycle: validation, issue, resolve, list, revoke.
    await assert.rejects(
      () => storage.journal.issueSessionGrant(lockedSessionId, 'read-only', { ttlSeconds: 30 }),
      (err: unknown) => err instanceof PierError && err.code === 'invalid_request',
    );
    const grant = await storage.journal.issueSessionGrant(lockedSessionId, 'read-only', {
      ttlSeconds: 3600,
      subject: 'reviewer@example.com',
    });
    const resolvedGrant = await storage.journal.resolveSessionGrant(grant.token);
    assert.deepEqual(resolvedGrant, {
      shareId: 'grant:' + grant.grantId,
      grantId: grant.grantId,
      sessionId: lockedSessionId,
      mode: 'read-only',
      subject: 'reviewer@example.com',
    });
    // resolveShareSession also resolves capability grants seamlessly.
    assert.deepEqual(await storage.journal.resolveShareSession(grant.token), resolvedGrant);
    assert.equal((await storage.journal.listSessionGrants(lockedSessionId)).length, 1);

    // Password-protected SessionShare lifecycle.
    const share = await storage.journal.createSessionShare(
      lockedSessionId,
      'reply',
      'salt:hash-v1',
      Date.now() + 3600_000,
    );
    assert.equal((await storage.journal.listSessionShares(lockedSessionId)).length, 1);
    const shareSess = await storage.journal.issueShareSession(share.id, 'salt:hash-v1');
    assert.ok(shareSess);
    assert.equal((await storage.journal.resolveShareSession(shareSess.token))?.shareId, share.id);
    // Rotating share password invalidates prior share sessions.
    assert.equal(
      await storage.journal.updateSessionSharePassword(lockedSessionId, share.id, 'salt:hash-v2'),
      true,
    );
    assert.equal(await storage.journal.resolveShareSession(shareSess.token), undefined);
    assert.equal(await storage.journal.revokeSessionShare(lockedSessionId, share.id), true);

    // One-time access links & browser grants.
    const inviteLink = await storage.journal.issueAccessLink();
    assert.equal(await storage.journal.redeemAccessLink(inviteLink), masterToken);
    await assert.rejects(
      () => storage.journal.redeemAccessLink(inviteLink),
      (err: unknown) => err instanceof PierError && err.code === 'access_link_expired',
    );
    const bGrant = await storage.journal.issueBrowserGrant();
    assert.equal(await storage.journal.hasBrowserGrant(bGrant), true);

    // Password auth + session + rate limit (20 allowed, 21st rejected with 429).
    const genPw = await storage.journal.generatedPassword();
    assert.ok(genPw && genPw.length === 20);
    const verifier = await storage.journal.passwordVerifier();
    assert.ok(verifier);
    const pwSession = await storage.journal.issuePasswordSession(verifier);
    assert.ok(pwSession);
    assert.equal(await storage.journal.hasPasswordSession(pwSession), true);
    for (let i = 0; i < 20; i++) {
      await storage.journal.takePasswordAttempt();
    }
    await assert.rejects(
      () => storage.journal.takePasswordAttempt(),
      (err: unknown) =>
        err instanceof PierError && err.code === 'login_rate_limited' && err.status === 429,
    );

    // SendJournal dispatch: idempotency, conflict, concurrent lock, failure persistence, operation lookup.
    const req1 = randomUUID();
    let sendCalls = 0;
    const receipt1 = await storage.journal.dispatch(
      lockedSessionId,
      'hello world',
      req1,
      async () => {
        sendCalls++;
        return { nativeId: 'locked-sess', turnId: 'turn-1' };
      },
      { cwd: '/workspace/demo', kind: 'message', settings: { permissionMode: 'read-only' } },
    );
    assert.equal(sendCalls, 1);
    assert.equal(receipt1.turnId, 'turn-1');
    // Replaying identical requestId + payload returns persisted receipt without calling send().
    const replay1 = await storage.journal.dispatch(
      lockedSessionId,
      'hello world',
      req1,
      async () => {
        sendCalls++;
        return { nativeId: 'locked-sess', turnId: 'turn-2' };
      },
      { cwd: '/workspace/demo', kind: 'message', settings: { permissionMode: 'read-only' } },
    );
    assert.equal(sendCalls, 1);
    assert.deepEqual(replay1, receipt1);
    // Reusing requestId with modified payload throws 409 request_conflict.
    await assert.rejects(
      () =>
        storage.journal.dispatch(
          lockedSessionId,
          'tampered text',
          req1,
          async () => ({ nativeId: 'locked-sess', turnId: 'turn-3' }),
          { cwd: '/workspace/demo', kind: 'message' },
        ),
      (err: unknown) => err instanceof PierError && err.code === 'request_conflict',
    );
    assert.equal(await storage.journal.hasOperation(req1), true);
    const opRecord = await storage.journal.operation(req1);
    assert.equal(opRecord.state, 'completed');
    assert.equal(opRecord.receipt?.turnId, 'turn-1');

    // Concurrent dispatch on the SAME session is rejected with 409 send_in_progress.
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const reqBusy1 = randomUUID();
    const reqBusy2 = randomUUID();
    const inFlight = storage.journal.dispatch(
      lockedSessionId,
      'slow message',
      reqBusy1,
      async () => {
        await firstBlocked;
        return { nativeId: 'locked-sess', turnId: 'turn-busy' };
      },
      { cwd: '/workspace/demo', kind: 'message' },
    );
    // Give the first dispatch a microtask to acquire the session lock.
    await delay(30);
    await assert.rejects(
      () =>
        storage.journal.dispatch(
          lockedSessionId,
          'concurrent message',
          reqBusy2,
          async () => ({ nativeId: 'locked-sess', turnId: 'turn-should-not-run' }),
          { cwd: '/workspace/demo', kind: 'message' },
        ),
      (err: unknown) =>
        err instanceof PierError && err.code === 'send_in_progress' && err.status === 409,
    );
    releaseFirst();
    assert.equal((await inFlight).turnId, 'turn-busy');

    // Attention dismissals + restore.
    const dismissed = await storage.journal.dismissAttention(
      [{ sessionId: lockedSessionId, updatedAt: '2026-12-16T01:00:00.000Z' }],
      'alice',
    );
    assert.equal(dismissed[lockedSessionId], '2026-12-16T01:00:00.000Z');
    const restored = await storage.journal.restoreAttention([lockedSessionId], 'alice');
    assert.deepEqual(restored, {});

    // Runtime sync caches (sessionMcp & sessionProviders).
    const mcp = storage.journal.sessionMcp('codex:default', () => ({}));
    mcp.remember('native-1', 'read-write');
    assert.equal(mcp.access('native-1'), 'read-write');
    const prov = storage.journal.sessionProviders('codex:default');
    await prov.remember('native-1', 'proxy-a');
    assert.equal(prov.assigned('native-1'), 'proxy-a');
    const launchScope = { quotaScopeId: 'launch-scope', accountGeneration: 'launch-generation' };
    await prov.remember('explicit-native', 'native', launchScope);
    await prov.remember('scoped-proxy', 'proxy-a', launchScope);
    await prov.remember('cleared-scope', 'native', launchScope);
    await prov.remember('cleared-scope', 'native');
    await assert.rejects(async () => {
      await prov.remember('explicit-native', 'proxy-a', {
        quotaScopeId: '',
        accountGeneration: 'invalid-scope',
      });
    });
    assert.deepEqual(prov.scope?.('explicit-native'), launchScope);
    assert.equal(prov.scope?.('native-1'), undefined);
    assert.equal(prov.scope?.('cleared-scope'), undefined);
    assert.equal(prov.assigned('explicit-native'), 'native');
    assert.equal(prov.assigned('legacy-absent'), undefined);
    // Awaited producer completion is durable even while the original journal remains live.
    const simultaneous = await reopen();
    try {
      await simultaneous.init();
      assert.deepEqual(
        simultaneous.journal.sessionProviders('codex:default').scope?.('explicit-native'),
        launchScope,
      );
      assert.deepEqual(
        simultaneous.journal.sessionProviders('codex:default').scope?.('scoped-proxy'),
        launchScope,
      );
      assert.equal(
        simultaneous.journal.sessionProviders('codex:default').scope?.('cleared-scope'),
        undefined,
      );
      assert.equal(
        simultaneous.journal.sessionProviders('codex:default').scope?.('native-1'),
        undefined,
      );
      assert.equal(
        simultaneous.journal.sessionProviders('codex:default').assigned('explicit-native'),
        'native',
      );
      assert.equal(
        simultaneous.journal.sessionProviders('codex:default').assigned('native-1'),
        'proxy-a',
      );
      assert.equal(
        simultaneous.journal.sessionProviders('codex:default').assigned('legacy-absent'),
        undefined,
      );
    } finally {
      await simultaneous.close();
    }

    // Close and reopen a brand-new storage instance against the same durable store!
    await storage.close();
    assert.equal(await storage.ping(), false);

    const reopened = await reopen();
    try {
      await reopened.init();
      assert.equal(reopened.devices.id, hubId);
      assert.equal(reopened.journal.token, masterToken);
      assert.deepEqual(
        reopened.journal.sessionProviders('codex:default').scope?.('explicit-native'),
        launchScope,
      );
      assert.deepEqual(
        reopened.journal.sessionProviders('codex:default').scope?.('scoped-proxy'),
        launchScope,
      );
      assert.equal(
        reopened.journal.sessionProviders('codex:default').scope?.('cleared-scope'),
        undefined,
      );
      assert.equal(
        reopened.journal.sessionProviders('codex:default').scope?.('native-1'),
        undefined,
      );
      assert.equal(await reopened.devices.authorized(aliceDeviceId, aliceDeviceToken), true);
      assert.equal((await reopened.devices.get(aliceDeviceId))?.name, 'Alice Workstation');
      assert.equal(
        (await reopened.journal.sessionPermissionLock(lockedSessionId))?.maxPermissionMode,
        'read-only',
      );
      assert.equal(
        (await reopened.journal.sessionIsolation(lockedSessionId))?.delegatedOwnerId,
        'bob',
      );
      assert.equal(await reopened.journal.sessionTitle(lockedSessionId), 'Release Checklist v1');
      assert.equal(
        (await reopened.journal.allSessionTitles()).get(lockedSessionId),
        'Release Checklist v1',
      );
      assert.equal(await reopened.journal.setSessionTitle(lockedSessionId, null), null);
      assert.equal(await reopened.journal.sessionTitle(lockedSessionId), undefined);
      assert.equal(await reopened.journal.isSessionArchived(sCodex.id), true);
      assert.equal(await reopened.journal.isSessionArchived(sClaude.id, scope), true);
      assert.deepEqual(await reopened.journal.archivedSessionIds(scope), new Set([sClaude.id]));
      assert.equal(
        (await reopened.journal.resolveSessionGrant(grant.token))?.grantId,
        grant.grantId,
      );
      assert.equal(await reopened.journal.revokeSessionGrant(lockedSessionId, grant.grantId), true);
      assert.equal(await reopened.journal.resolveSessionGrant(grant.token), undefined);
      assert.equal(
        reopened.journal.sessionMcp('codex:default', () => ({})).access('native-1'),
        'read-write',
      );
      assert.equal(
        reopened.journal.sessionProviders('codex:default').assigned('native-1'),
        'proxy-a',
      );
      assert.equal(
        reopened.journal.sessionProviders('codex:default').assigned('explicit-native'),
        'native',
      );
      assert.equal(
        reopened.journal.sessionProviders('codex:default').assigned('legacy-absent'),
        undefined,
      );
    } finally {
      await reopened.close();
    }
  } finally {
    await storage.close();
  }
}

test(
  '1. Symmetric contract suite passes identically on SQLite, PostgreSQL (TCP pg.Pool), and PostgreSQL (SqlExecutor)',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-storage-contract-'));
    const pg = await startEmbeddedPostgres();
    t.after(async () => {
      await pg.close();
      await rm(root, { recursive: true, force: true });
    });

    // (a) SQLite backend
    const sqliteDir = join(root, 'sqlite');
    await mkdir(sqliteDir, { mode: 0o700 });
    await runSymmetricStorageContract(async () => ({
      storage: createSqliteHubStorage({ stateDir: sqliteDir, name: 'contract-hub' }),
      reopen: async () => createSqliteHubStorage({ stateDir: sqliteDir, name: 'contract-hub' }),
    }));

    // (b) Real PostgreSQL over TCP wire protocol using real `pg.Pool` + custom schema.
    // Note: PGlite is a single-session WASM backend, so max: 1 prevents PGLiteSocketServer
    // from interleaving unnamed prepared statements across multiplexed connections.
    const pgDir1 = join(root, 'pg-tcp-1');
    const pgDir2 = join(root, 'pg-tcp-2');
    await Promise.all([mkdir(pgDir1, { mode: 0o700 }), mkdir(pgDir2, { mode: 0o700 })]);
    await runSymmetricStorageContract(async () => ({
      storage: createPostgresHubStorage({
        stateDir: pgDir1,
        name: 'contract-hub',
        connectionString: pg.connectionString,
        schema: 'pier_contract_tcp',
        max: 1,
      }),
      reopen: async () =>
        createPostgresHubStorage({
          stateDir: pgDir2,
          name: 'contract-hub',
          connectionString: pg.connectionString,
          schema: 'pier_contract_tcp',
          max: 1,
        }),
    }));

    // Verify the complete migration ledger in the custom schema: 1-8 plus the
    // integration line's 9/10 (009_event_live_input / 010_stream_ends), the
    // send line's permission-revision migration at 11, and Multi-Hub Uplink at 12.
    const migRes = await pg.db.query<{ version: number; name: string }>(
      'SELECT version, name FROM "pier_contract_tcp"."pier_schema_migrations" ORDER BY version ASC',
    );
    assert.deepEqual(
      migRes.rows.map((r) => ({ version: Number(r.version), name: r.name })),
      [
        { version: 1, name: '001_phase1_devices_and_journal' },
        { version: 2, name: '002_phase2_events' },
        { version: 3, name: '003_session_titles' },
        { version: 4, name: '004_device_maintenance' },
        { version: 5, name: '005_session_provider_quota_scope' },
        { version: 6, name: '006_event_wait_signature' },
        { version: 7, name: '007_journal_instance_leases' },
        { version: 8, name: '008_event_marks_resync' },
        { version: 9, name: '009_event_live_input' },
        { version: 10, name: '010_stream_ends' },
        { version: 11, name: '011_session_permission_revision' },
        { version: 12, name: '012_hub_uplinks' },
        { version: 13, name: '013_session_message_queue' },
        { version: 14, name: '014_session_read_cursors' },
        { version: 15, name: '015_plugin_state_kv' },
        { version: 16, name: '016_session_search_index' },
        { version: 17, name: '017_sends_claim_token_and_route_claims' },
        { version: 18, name: '018_session_search_monotonic_version_and_ordering' },
        { version: 19, name: '019_devices_last_verified_pin' },
        { version: 20, name: '020_devices_and_invitations_verified_endpoint' },
        { version: 21, name: '021_sends_active_operation_meta' },
        { version: 22, name: '022_catalog_change_log' },
        { version: 23, name: '023_web_sessions' },
        { version: 24, name: '024_input_bindings_and_controlled_assets' },
        { version: 25, name: '025_session_groups' },
        { version: 26, name: '026_session_group_sync_intents' },
        { version: 27, name: '027_session_group_sync_intents_scopes_and_plugins' },
        { version: 28, name: '028_web_sessions_refresh_confirmed' },
      ],
    );

    // (c) Direct SqlExecutor injection (e.g. embedded PGlite / custom host queryable)
    const execDir1 = join(root, 'pg-exec-1');
    const execDir2 = join(root, 'pg-exec-2');
    await Promise.all([mkdir(execDir1, { mode: 0o700 }), mkdir(execDir2, { mode: 0o700 })]);
    await runSymmetricStorageContract(async () => ({
      storage: createPostgresHubStorage({
        stateDir: execDir1,
        name: 'contract-hub',
        executor: pg.db,
        schema: 'pier_contract_exec',
      }),
      reopen: async () =>
        createPostgresHubStorage({
          stateDir: execDir2,
          name: 'contract-hub',
          executor: pg.db,
          schema: 'pier_contract_exec',
        }),
    }));
  },
);

test(
  '2. Full Hub cross-restart persistence with PostgreSQL and brand-new empty stateDir',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-pg-restart-'));
    const hubDir1 = join(root, 'hub-pod-1');
    const hubDir2 = join(root, 'hub-pod-2');
    const nodeDir = join(root, 'remote-node');
    const workspaceDir = join(root, 'repo');
    await Promise.all([
      mkdir(hubDir1, { mode: 0o700 }),
      mkdir(hubDir2, { mode: 0o700 }),
      mkdir(nodeDir, { mode: 0o700 }),
      mkdir(workspaceDir, { mode: 0o700 }),
    ]);

    const pg = await startEmbeddedPostgres();
    t.after(async () => {
      await pg.close();
      await rm(root, { recursive: true, force: true });
    });

    // Shared in-memory native adapter simulating persistent native runtime transcripts across Hub pod restarts.
    const nativeSessions = new Map<string, NativeSession>();
    const sentModes: string[] = [];
    const makeAdapter = (): Adapter => ({
      agent: 'codex',
      list: async () => [...nativeSessions.values()],
      lookup: async (id) => {
        const s = nativeSessions.get(id);
        if (!s) throw new PierError('session_not_found', '会话不存在。', 404);
        return s;
      },
      read: async (id) => {
        const s = nativeSessions.get(id);
        if (!s) throw new PierError('session_not_found', '会话不存在。', 404);
        return {
          session: s,
          access: { mode: 'reply' },
          messages: [{ id: 'm1', role: 'user', text: s.title }],
        };
      },
      permissionModes: async () => [
        { id: 'read-only', label: 'Read Only', description: 'Read only' },
        { id: 'full-access', label: 'Full Access', description: 'Full access' },
      ],
      create: async (cwd, text, _images, settings) => {
        const nativeId = randomUUID();
        if (settings?.permissionMode) sentModes.push(settings.permissionMode);
        nativeSessions.set(nativeId, {
          nativeId,
          cwd,
          title: text,
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        });
        return { nativeId, turnId: 'turn-create' };
      },
      send: async (nativeId, _text, _images, settings) => {
        if (!nativeSessions.has(nativeId)) {
          throw new PierError('session_not_found', '会话不存在。', 404);
        }
        if (settings?.permissionMode) sentModes.push(settings.permissionMode);
        return { nativeId, turnId: 'turn-send' };
      },
    });

    const policy = {
      resolvePrincipal(req: { headers: Record<string, unknown> }) {
        const auth = String(req.headers.authorization ?? '');
        if (auth === 'Bearer user-bob') return { id: 'bob', role: 'user' as const };
        if (auth === 'Bearer user-charlie') return { id: 'charlie', role: 'user' as const };
        return undefined;
      },
    };

    // The full Hub fans out concurrent queries and owns a LISTEN connection.
    // PGLiteSocketServer multiplexes several TCP connections over one PGlite
    // WASM backend and can cross extended-protocol results under that load, so
    // the restart scenario drives the same embedded PostgreSQL engine through
    // its direct executor (all real migrations/SQL/CAS/LISTEN-NOTIFY). The
    // TCP `pg.Pool` topology remains covered by tests 1(b)/1(c) and 4, and a
    // full Hub run against real PostgreSQL 16 is recorded in the round-2 evidence.
    const pgDatabase = { executor: pg.db, schema: 'pier_pod_restart' } as const;

    // --- Hub Instance #1 ---
    const hub1 = await createPierHub({
      stateDir: hubDir1,
      name: 'cloud-hub',
      database: pgDatabase,
      bindings: [{ adapter: makeAdapter(), source: workspaceDir }],
      policy,
    });
    assert.equal(hub1.storage.driver, 'postgres');
    assert.equal(existsSync(join(hubDir1, 'devices.sqlite')), false);
    assert.equal(existsSync(join(hubDir1, 'pier.sqlite')), false);
    assert.equal(existsSync(join(hubDir1, 'events.sqlite')), false);

    const hubUrl1 = await hub1.listen({ host: '127.0.0.1', port: 0 });
    const readyz1 = await fetch(hubUrl1 + '/readyz');
    assert.equal(readyz1.status, 200);

    // 1. Pair a remote device on Hub #1 via pair code.
    const nodeStore = new DevicesStore(nodeDir, 'Developer Laptop');
    t.after(() => nodeStore.close());
    const pairCode = await hub1.issuePairCode({ ownerId: 'alice', origin: hubUrl1 });
    const paired = await pairWithCode(nodeStore, { origin: hubUrl1, code: pairCode.code });
    assert.equal(paired.hubId, hub1.hubId);
    const pairedCred = nodeStore.joined()!;
    assert.ok(pairedCred.token);

    // 2. Create a hidden ephemeral session with an unbreakable `read-only` lock & delegated owner Bob.
    const admin1 = new PierClient({ baseUrl: hubUrl1, token: hub1.masterToken });
    const created = await admin1.create(
      'codex',
      workspaceDir,
      'Secret audit session',
      randomUUID(),
      {
        maxPermissionMode: 'read-only',
        visibility: 'hidden',
        ephemeral: true,
        delegatedOwnerId: 'bob',
      },
    );
    assert.ok(created.sessionId);
    const sessionId = created.sessionId!;

    // 3. Issue a SessionGrant on Hub #1.
    const grant = await hub1.issueSessionGrant(sessionId, {
      mode: 'read-only',
      ttlSeconds: 3600,
      subject: 'external-auditor',
    });

    const originalHubId = hub1.hubId;
    const originalMasterToken = hub1.masterToken;

    // Shut down Hub #1 completely.
    await hub1.close();

    // --- Hub Instance #2: BRAND-NEW EMPTY stateDir, SAME PostgreSQL ---
    const hub2 = await createPierHub({
      stateDir: hubDir2,
      name: 'cloud-hub',
      database: pgDatabase,
      bindings: [{ adapter: makeAdapter(), source: workspaceDir }],
      policy,
    });
    t.after(() => hub2.close());

    assert.equal(hub2.storage.driver, 'postgres');
    assert.equal(hub2.hubId, originalHubId, 'Hub UUID survives stateless pod replacement');
    assert.equal(
      hub2.masterToken,
      originalMasterToken,
      'Hub master token survives stateless pod replacement',
    );
    assert.equal(existsSync(join(hubDir2, 'devices.sqlite')), false);
    assert.equal(existsSync(join(hubDir2, 'pier.sqlite')), false);
    assert.equal(existsSync(join(hubDir2, 'events.sqlite')), false);

    const hubUrl2 = await hub2.listen({ host: '127.0.0.1', port: 0 });
    assert.equal((await fetch(hubUrl2 + '/readyz')).status, 200);

    // 4. Original device credential authenticates against Hub #2 without re-pairing!
    assert.equal(await hub2.hub.store.authorized(nodeStore.id, pairedCred.token), true);
    const listedDevices = await hub2.listDevices('alice');
    assert.deepEqual(
      listedDevices.map((d) => ({ id: d.id, ownerId: d.ownerId })),
      [{ id: nodeStore.id, ownerId: 'alice' }],
    );

    // 5. Permission ceiling lock survives restart: escalating to full-access returns 403 permission_locked!
    const admin2 = new PierClient({ baseUrl: hubUrl2, token: originalMasterToken });
    await assert.rejects(
      () =>
        admin2.send(sessionId, 'try escalate', randomUUID(), {
          settings: { permissionMode: 'full-access' },
        }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'permission_locked',
    );
    // Sending within ceiling succeeds.
    await admin2.send(sessionId, 'safe read-only query', randomUUID(), {
      settings: { permissionMode: 'read-only' },
    });

    // 6. Hidden/ephemeral session isolation + delegatedOwnerId survives restart!
    const defaultList = await admin2.list();
    assert.equal(
      defaultList.sessions.some((s) => s.id === sessionId),
      false,
      'hidden session stays filtered out of default catalog after restart',
    );
    const withHidden = await admin2.list({ includeHidden: true });
    const foundHidden = withHidden.sessions.find((s) => s.id === sessionId);
    assert.ok(foundHidden);
    assert.equal(foundHidden.visibility, 'hidden');
    assert.equal(foundHidden.ephemeral, true);
    assert.equal(foundHidden.maxPermissionMode, 'read-only');

    // Bob (delegatedOwnerId) can still read the hidden session; Charlie is denied 403!
    const bobClient = new PierClient({ baseUrl: hubUrl2, token: 'user-bob' });
    const bobDetail = await bobClient.read(sessionId);
    assert.equal(bobDetail.session.id, sessionId);
    assert.equal(bobDetail.session.visibility, 'hidden');
    assert.equal(bobDetail.session.maxPermissionMode, 'read-only');

    const charlieClient = new PierClient({ baseUrl: hubUrl2, token: 'user-charlie' });
    await assert.rejects(
      () => charlieClient.read(sessionId),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );

    // 7. Original SessionGrant token still works on Hub #2 and stops working immediately after revocation!
    const grantClient = new PierClient({ baseUrl: hubUrl2, token: grant.token });
    const grantRead = await grantClient.read(sessionId);
    assert.equal(grantRead.session.id, sessionId);
    assert.equal(await hub2.revokeSessionGrant(sessionId, grant.grantId), true);
    await assert.rejects(
      () => grantClient.read(sessionId),
      (err: unknown) => err instanceof PierClientError && err.status === 401,
    );
  },
);

test(
  '3. Fail-Fast validation rejects bad/unreachable PostgreSQL config without falling back to SQLite',
  { timeout: 30_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-pg-failfast-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    // 3a. Invalid protocol
    const badProtoDir = join(root, 'bad-proto');
    await assert.rejects(
      () =>
        createPierHub({
          stateDir: badProtoDir,
          databaseUrl: 'mysql://127.0.0.1:3306/pier',
        }),
      /unsupported protocol/i,
    );
    assert.equal(existsSync(join(badProtoDir, 'devices.sqlite')), false);
    assert.equal(existsSync(join(badProtoDir, 'pier.sqlite')), false);

    // 3b. SQL injection / invalid schema identifier
    const badSchemaDir = join(root, 'bad-schema');
    await assert.rejects(
      () =>
        createPierHub({
          stateDir: badSchemaDir,
          databaseUrl: 'postgres://postgres@127.0.0.1:5432/pier',
          database: { schema: 'public; DROP TABLE users;--' },
        }),
      /Invalid PostgreSQL schema/,
    );

    // 3c. Invalid SSL env value
    const badSslDir = join(root, 'bad-ssl');
    await assert.rejects(
      () =>
        createPierHub({
          stateDir: badSslDir,
          env: {
            ...process.env,
            PIER_DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/pier',
            PIER_DATABASE_SSL: 'invalid-mode',
          },
        }),
      /Invalid PIER_DATABASE_SSL/,
    );

    // 3d. Conflicting storage + databaseUrl
    const conflictDir = join(root, 'conflict');
    await assert.rejects(
      () =>
        createPierHub({
          stateDir: conflictDir,
          storage: createSqliteHubStorage({ stateDir: conflictDir }),
          databaseUrl: 'postgres://postgres@127.0.0.1:5432/pier',
        }),
      /cannot combine options\.storage/i,
    );

    // 3e. Unreachable PostgreSQL port fails fast on startup and never silently falls back to SQLite
    const closedPort = await getClosedLoopbackPort();
    const unreachableDir = join(root, 'unreachable');
    await assert.rejects(
      () =>
        createPierHub({
          stateDir: unreachableDir,
          database: {
            connectionString: `postgres://postgres:secret@127.0.0.1:${closedPort}/pier`,
            connectionTimeoutMillis: 2_000,
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to initialize PostgreSQL storage/);
        // Ensure raw password is NEVER leaked into error message!
        assert.equal(err.message.includes('secret'), false);
        return true;
      },
    );
    assert.equal(existsSync(join(unreachableDir, 'devices.sqlite')), false);
    assert.equal(existsSync(join(unreachableDir, 'pier.sqlite')), false);

    // 3f. `pier serve` CLI subprocess fails fast with non-zero exit when PIER_DATABASE_URL is unreachable
    const cliPath = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
    const cliDir = join(root, 'cli-failfast');
    await mkdir(cliDir, { mode: 0o700 });
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [cliPath, 'serve'], {
          env: {
            ...process.env,
            PIER_STATE_DIR: cliDir,
            PIER_PORT: '0',
            PIER_DATABASE_URL: `postgres://postgres:topsecret@127.0.0.1:${closedPort}/pier`,
          },
          timeout: 15_000,
        }),
      (err: unknown) => {
        const execErr = err as { code?: number; stderr?: string };
        assert.ok(typeof execErr.code === 'number' && execErr.code !== 0);
        assert.equal(String(execErr.stderr ?? '').includes('topsecret'), false);
        return true;
      },
    );
    assert.equal(existsSync(join(cliDir, 'devices.sqlite')), false);
    assert.equal(existsSync(join(cliDir, 'pier.sqlite')), false);

    // 3g. Unset PIER_DATABASE_URL defaults cleanly to zero-config local SQLite.
    const defaultSqliteDir = join(root, 'default-sqlite');
    const sqliteStorage = createHubStorage({
      stateDir: defaultSqliteDir,
      env: {},
    });
    assert.equal(sqliteStorage.driver, 'sqlite');
    await sqliteStorage.init();
    assert.equal(existsSync(join(defaultSqliteDir, 'devices.sqlite')), true);
    assert.equal(existsSync(join(defaultSqliteDir, 'pier.sqlite')), true);
    await sqliteStorage.close();
  },
);

test(
  '4. Dynamic async password callback (short-lived IAM token) and external pg.Pool reuse',
  { timeout: 45_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-pg-hooks-'));
    const pg = await startEmbeddedPostgres();
    let activeToken = 'iam-short-token-v1';
    const proxy = await startCleartextAuthProxy(pg.host, pg.port, () => activeToken);
    t.after(async () => {
      await proxy.close();
      await pg.close();
      await rm(root, { recursive: true, force: true });
    });

    // 4a. Async password() hook invoked on real pg.Pool connection even when connectionString is also set!
    let tokenFetchCount = 0;
    const hubDir = join(root, 'iam-hub');
    const hub = await createPierHub({
      stateDir: hubDir,
      database: {
        connectionString: `postgres://iam_user@127.0.0.1:${proxy.port}/postgres`,
        schema: 'pier_iam_auth',
        max: 1,
        password: async () => {
          tokenFetchCount++;
          return activeToken;
        },
      },
    });
    assert.ok(tokenFetchCount >= 1, 'async password callback must be called by pg.Pool');
    assert.ok(proxy.receivedPasswords.includes('iam-short-token-v1'));
    const code = await hub.issuePairCode({ ownerId: 'alice' });
    assert.equal(code.hubId, hub.hubId);
    await hub.close();

    // Rotate active short-lived token and verify a new Hub / connection fetches the fresh token.
    activeToken = 'iam-short-token-v2';
    const hubDirRotated = join(root, 'iam-hub-rotated');
    const hubRotated = await createPierHub({
      stateDir: hubDirRotated,
      database: {
        connectionString: `postgres://iam_user@127.0.0.1:${proxy.port}/postgres`,
        schema: 'pier_iam_auth',
        max: 1,
        password: async () => {
          tokenFetchCount++;
          return activeToken;
        },
      },
    });
    assert.equal(hubRotated.hubId, hub.hubId);
    assert.ok(proxy.receivedPasswords.includes('iam-short-token-v2'));
    await hubRotated.close();

    // 4b. Auth rejection via wrong dynamic token fails fast!
    const badAuthDir = join(root, 'bad-iam-hub');
    await assert.rejects(
      () =>
        createPierHub({
          stateDir: badAuthDir,
          database: {
            connectionString: `postgres://iam_user@127.0.0.1:${proxy.port}/postgres`,
            schema: 'pier_iam_auth',
            max: 1,
            password: async () => 'expired-or-invalid-token',
          },
        }),
      /password authentication failed/i,
    );

    // 4c. External pg.Pool injection: Hub uses host pool and does NOT end it on hub.close()!
    const extDir = join(root, 'ext-pool-hub');
    const externalPool = new Pool({
      connectionString: pg.connectionString,
      max: 1,
    });
    externalPool.on('error', () => {});
    try {
      const hubWithExtPool = await createPierHub({
        stateDir: extDir,
        storage: createPostgresHubStorage({
          stateDir: extDir,
          pool: externalPool,
          schema: 'pier_external_pool',
        }),
      });
      const extGrant = await hubWithExtPool.issueSessionGrant(
        'codex.111111111111111111111111.ext',
        {
          mode: 'read-only',
          subject: 'pool-check',
        },
      );
      assert.ok(extGrant.grantId);
      await hubWithExtPool.close();

      // External pool MUST remain usable after Hub shutdown!
      const stillAlive = await externalPool.query<{ count: string }>(
        'SELECT count(*) AS count FROM "pier_external_pool"."pier_session_grants"',
      );
      assert.equal(Number(stillAlive.rows[0].count), 1);

      // Non-C collation guard: under ICU collation (matching glibc UTF-8 locales where punctuation
      // sorts differently from ASCII), starts_with() MUST still return archived sessions.
      const collationStorage = createPostgresHubStorage({
        stateDir: join(root, 'icu-collation'),
        pool: externalPool,
        schema: 'pier_archive_icu',
      });
      await collationStorage.init();
      await externalPool.query(
        'ALTER TABLE "pier_archive_icu"."pier_journal_settings" ALTER COLUMN key TYPE TEXT COLLATE "und-x-icu"',
      );
      await collationStorage.journal.setSessionArchived('codex.a123.b', true, 'admin');
      await collationStorage.journal.setSessionArchived('codex.a123.c', true, 'team%_ops');
      await collationStorage.journal.setSessionArchived('codex.a123.d', true, 'teamX25Yops');
      assert.deepEqual(
        await collationStorage.journal.archivedSessionIds('admin'),
        new Set(['codex.a123.b']),
      );
      assert.deepEqual(
        await collationStorage.journal.archivedSessionIds('team%_ops'),
        new Set(['codex.a123.c']),
      );
      await collationStorage.close();
    } finally {
      await externalPool.end();
    }
  },
);

test('PG awaited session provenance exposes a durable write failure to the launch producer', async () => {
  const failure = new Error('provenance persistence rejected');
  const writes: { sql: string; params?: readonly unknown[] }[] = [];
  const runner: PgRunner = {
    async query(sql, params) {
      writes.push({ sql, params });
      throw failure;
    },
    async transaction() {
      throw new Error('Unused transaction in provenance fixture');
    },
    async withAdvisoryLock<T>(_key: string, fn: () => Promise<T>) {
      return { acquired: true as const, value: await fn() };
    },
    async ping() {
      return false;
    },
    async close() {},
  };
  const journal = new PostgresJournalStorage(
    runner,
    postgresTables('quota_provenance_failure'),
    '/tmp/pier-quota-provenance-fixture',
  );
  await assert.rejects(
    async () => {
      await journal.sessionProviders('source').remember('existing', 'native', {
        quotaScopeId: 'launch-scope',
        accountGeneration: 'launch-generation',
      });
    },
    (error) => error === failure,
  );
  assert.equal(writes.length, 1);
  assert.match(writes[0].sql, /provider_id, quota_scope/);
  assert.equal(writes[0].params?.[2], 'native');
  assert.deepEqual(JSON.parse(String(writes[0].params?.[3])), {
    quotaScopeId: 'launch-scope',
    accountGeneration: 'launch-generation',
  });
  await assert.rejects(
    journal.flushPendingWrites(),
    (error) => error instanceof AggregateError && error.errors[0] === failure,
  );
});

test(
  'R2-P1-13b: Dual Hub instances sharing PostgreSQL serialize live permission switches and reject stale-revision writes with 409 permission_conflict without overwriting newer C with older B',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-pg-perm-dual-hub-'));
    const pg = await startEmbeddedPostgres();
    t.after(async () => {
      await pg.close();
      await rm(root, { recursive: true, force: true });
    });

    const dir1 = join(root, 'hub1');
    const dir2 = join(root, 'hub2');
    const schema = 'pier_perm_dual_hub';
    const storage1 = createPostgresHubStorage({
      stateDir: dir1,
      connectionString: pg.connectionString,
      schema,
      max: 1,
    });
    const storage2 = createPostgresHubStorage({
      stateDir: dir2,
      connectionString: pg.connectionString,
      schema,
      max: 1,
    });
    await storage1.init();
    await storage2.init();
    t.after(async () => {
      await storage2.close();
      await storage1.close();
    });

    // Shared runtime backing both Hub instances
    const nativeId = 'dual-hub-perm-s1';
    let runtimeMode = 'ask-user';
    const startedOrder: string[] = [];
    const completedOrder: string[] = [];
    let slowAutoReviewMs = 140;
    const makeSharedAdapter = (): Adapter => ({
      agent: 'codex',
      permissionModes: async () => [
        { id: 'ask-user', label: 'Ask', description: 'Ask', isDefault: true },
        { id: 'auto-review', label: 'Auto', description: 'Auto' },
        { id: 'read-only', label: 'Read Only', description: 'Read Only' },
        { id: 'full-access', label: 'Full Access', description: 'Full Access' },
      ],
      setPermissionMode: async (_id, mode) => {
        startedOrder.push(mode);
        if (mode === 'auto-review' && slowAutoReviewMs > 0) {
          await delay(slowAutoReviewMs);
        } else {
          await delay(5);
        }
        runtimeMode = mode;
        completedOrder.push(mode);
        return { permissionMode: mode };
      },
      list: async () => [
        {
          nativeId,
          title: 'Dual Hub Permission Session',
          cwd: root,
          updatedAt: new Date().toISOString(),
          activity: { state: 'running' },
        },
      ],
      lookup: async (id) => {
        if (id !== nativeId) throw new PierError('session_not_found', 'missing', 404);
        return {
          nativeId,
          title: 'Dual Hub Permission Session',
          cwd: root,
          updatedAt: new Date().toISOString(),
          activity: { state: 'running' },
        };
      },
      read: async (id) => {
        if (id !== nativeId) throw new PierError('session_not_found', 'missing', 404);
        return {
          session: {
            nativeId,
            title: 'Dual Hub Permission Session',
            cwd: root,
            updatedAt: new Date().toISOString(),
            activity: { state: 'running' },
          },
          messages: [],
          access: { mode: 'reply' as const },
          canConfigureReply: true,
          replySelection: { model: 'gpt-5.4', permissionMode: runtimeMode },
        };
      },
      send: async (id) => ({ nativeId: id, turnId: 't-1' }),
    });

    const service1 = new PierService(
      [{ adapter: makeSharedAdapter(), source: 'dual-codex', identityNamespace: 'codex' }],
      () => true,
    );
    const service2 = new PierService(
      [{ adapter: makeSharedAdapter(), source: 'dual-codex', identityNamespace: 'codex' }],
      () => true,
    );
    const sessionId = (await service1.list()).sessions[0]!.id;

    // 1. Concurrent dual-Hub requests serialize via shared PostgreSQL session lock
    const server1 = buildServer({ service: service1, journal: storage1.journal });
    const server2 = buildServer({ service: service2, journal: storage2.journal });
    const url1 = await server1.listen({ host: '127.0.0.1', port: 0 });
    const url2 = await server2.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await server2.close();
      await server1.close();
    });

    const client1 = new PierClient({ baseUrl: url1, token: storage1.journal.token });
    const client2 = new PierClient({ baseUrl: url2, token: storage2.journal.token });

    const reqB = client1.setSessionPermissionMode(sessionId, 'auto-review');
    await delay(25);
    const reqC = client2.setSessionPermissionMode(sessionId, 'read-only');
    await Promise.all([reqB, reqC]);

    assert.deepEqual(
      startedOrder,
      ['auto-review', 'read-only'],
      'Dual Hubs sharing PostgreSQL MUST serialize per-session permission switches',
    );
    assert.deepEqual(completedOrder, ['auto-review', 'read-only']);
    assert.equal(runtimeMode, 'read-only');
    assert.deepEqual(await storage1.journal.sessionPermissionPreference(sessionId), {
      mode: 'read-only',
      revision: 2,
    });
    assert.deepEqual(await storage2.journal.sessionPermissionPreference(sessionId), {
      mode: 'read-only',
      revision: 2,
    });

    // 2. Stale-revision CAS conflict: Hub 1 applies B and pauses before persisting while Hub 2 commits C.
    //    When Hub 1 resumes with stale expectedRevision, it MUST NEVER re-read the new revision to overwrite C,
    //    MUST return explicit 409 permission_conflict, and DB + runtime MUST strictly remain C!
    slowAutoReviewMs = 0;
    let bPausedAtPersist!: () => void;
    const bReachedPersist = new Promise<void>((resolve) => {
      bPausedAtPersist = resolve;
    });
    let resumeBPersist!: () => void;
    const holdBPersist = new Promise<void>((resolve) => {
      resumeBPersist = resolve;
    });
    let pauseNextPersistOnHub1 = true;

    const pausedJournal1 = new Proxy(storage1.journal, {
      get(target, prop) {
        if (prop === 'withSessionPermissionLock') {
          // Simulate B losing its distributed lock lease during the post-apply pause so Hub 2 can commit C
          return async <T>(_sid: string, fn: () => Promise<T>) => fn();
        }
        if (prop === 'rememberSessionPermissionMode') {
          return async (
            sid: string,
            mode: string,
            options?: { expectedRevision?: number },
          ): Promise<boolean> => {
            if (pauseNextPersistOnHub1 && mode === 'auto-review') {
              pauseNextPersistOnHub1 = false;
              bPausedAtPersist();
              await holdBPersist;
            }
            return target.rememberSessionPermissionMode(sid, mode, options);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const raceServer1 = buildServer({ service: service1, journal: pausedJournal1 });
    const raceUrl1 = await raceServer1.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => raceServer1.close());
    const raceClient1 = new PierClient({ baseUrl: raceUrl1, token: storage1.journal.token });

    const staleBReq = raceClient1.setSessionPermissionMode(sessionId, 'auto-review');
    await bReachedPersist;

    // Hub 2 commits C ('full-access') while Hub 1's B is paused before persisting
    const winnerC = await client2.setSessionPermissionMode(sessionId, 'full-access');
    assert.equal(winnerC.permissionMode, 'full-access');
    assert.equal(runtimeMode, 'full-access');
    assert.deepEqual(await storage2.journal.sessionPermissionPreference(sessionId), {
      mode: 'full-access',
      revision: 3,
    });

    // Resume B -> MUST fail with 409 permission_conflict and MUST NOT overwrite C with B!
    resumeBPersist();
    await assert.rejects(
      () => staleBReq,
      (err: unknown) =>
        err instanceof PierClientError && err.status === 409 && err.code === 'permission_conflict',
      'stale-revision permission write MUST fail with explicit 409 permission_conflict',
    );
    assert.equal(runtimeMode, 'full-access', 'runtime authoritative mode MUST strictly remain C');
    assert.deepEqual(
      await storage1.journal.sessionPermissionPreference(sessionId),
      { mode: 'full-access', revision: 3 },
      'PostgreSQL durable preference MUST strictly remain C at revision 3 (never overwritten by stale B)',
    );
    assert.deepEqual(await storage2.journal.sessionPermissionPreference(sessionId), {
      mode: 'full-access',
      revision: 3,
    });
  },
);

test(
  'R3-#11: PostgreSQL pg_advisory_xact_lock transaction eliminates lease-expiry split-brain, blocks stale expectedRevision/drift BEFORE touching runtime, and preserves single-executor PGlite parity',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-pg-perm-r3-11-'));
    const pg = await startEmbeddedPostgres();
    t.after(async () => {
      await pg.close();
      await rm(root, { recursive: true, force: true });
    });

    const schema = 'pier_perm_r3_11';
    const storageA = createPostgresHubStorage({
      stateDir: join(root, 'hubA'),
      connectionString: pg.connectionString,
      schema,
      max: 1,
    });
    const storageB = createPostgresHubStorage({
      stateDir: join(root, 'hubB'),
      connectionString: pg.connectionString,
      schema,
      max: 1,
    });
    await storageA.init();
    await storageB.init();
    t.after(async () => {
      await storageB.close();
      await storageA.close();
    });

    const nativeId = 'r3-11-session';
    let runtimeMode = 'ask-user';
    const runtimeApplied: string[] = [];
    let holdHubAInPermissionModes = false;
    let hubAEnteredModes!: () => void;
    let hubAModesWait = new Promise<void>((resolve) => {
      hubAEnteredModes = resolve;
    });
    let releaseHubAModes!: () => void;
    let hubAModesGate = new Promise<void>((resolve) => {
      releaseHubAModes = resolve;
    });
    let failNextApply = false;

    const makeAdapter = (hubTag: 'A' | 'B'): Adapter => ({
      agent: 'codex',
      permissionModes: async () => {
        if (hubTag === 'A' && holdHubAInPermissionModes) {
          holdHubAInPermissionModes = false;
          hubAEnteredModes();
          await hubAModesGate;
        }
        return [
          { id: 'ask-user', label: 'Ask', description: 'Ask', isDefault: true },
          { id: 'auto-review', label: 'Auto', description: 'Auto' },
          { id: 'read-only', label: 'Read Only', description: 'Read Only' },
          { id: 'full-access', label: 'Full Access', description: 'Full Access' },
        ];
      },
      setPermissionMode: async (_id, mode) => {
        if (failNextApply) {
          failNextApply = false;
          throw new PierError('runtime_error', 'simulated runtime failure', 502);
        }
        runtimeApplied.push(`${hubTag}:${mode}`);
        runtimeMode = mode;
        return { permissionMode: mode };
      },
      list: async () => [
        {
          nativeId,
          title: 'R3-11 Permission Session',
          cwd: root,
          updatedAt: new Date().toISOString(),
          activity: { state: 'running' },
        },
      ],
      lookup: async (id) => {
        if (id !== nativeId) throw new PierError('session_not_found', 'missing', 404);
        return {
          nativeId,
          title: 'R3-11 Permission Session',
          cwd: root,
          updatedAt: new Date().toISOString(),
          activity: { state: 'running' },
        };
      },
      read: async (id) => {
        if (id !== nativeId) throw new PierError('session_not_found', 'missing', 404);
        return {
          session: {
            nativeId,
            title: 'R3-11 Permission Session',
            cwd: root,
            updatedAt: new Date().toISOString(),
            activity: { state: 'running' },
          },
          messages: [],
          access: { mode: 'reply' as const },
          canConfigureReply: true,
          replySelection: { model: 'gpt-5.4', permissionMode: runtimeMode },
        };
      },
      send: async (id) => ({ nativeId: id, turnId: 't-1' }),
    });

    const serviceA = new PierService(
      [{ adapter: makeAdapter('A'), source: 'r3-11-codex', identityNamespace: 'codex' }],
      () => true,
    );
    const serviceB = new PierService(
      [{ adapter: makeAdapter('B'), source: 'r3-11-codex', identityNamespace: 'codex' }],
      () => true,
    );
    const sessionId = (await serviceA.list()).sessions[0]!.id;

    const serverA = buildServer({ service: serviceA, journal: storageA.journal });
    const serverB = buildServer({ service: serviceB, journal: storageB.journal });
    const urlA = await serverA.listen({ host: '127.0.0.1', port: 0 });
    const urlB = await serverB.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      releaseHubAModes();
      await serverB.close();
      await serverA.close();
    });

    const clientA = new PierClient({ baseUrl: urlA, token: storageA.journal.token });
    const clientB = new PierClient({ baseUrl: urlB, token: storageB.journal.token });

    // 1. Hub A pauses inside the locked critical section while Hub B concurrently switches to read-only.
    //    No TTL perm-lock:* row may exist in pier_journal_settings; PG transaction advisory lock MUST hold
    //    until A commits so B waits strictly behind A, leaving DB === runtime === 'read-only'.
    holdHubAInPermissionModes = true;
    const reqA = clientA.setSessionPermissionMode(sessionId, 'auto-review');
    await hubAModesWait;

    // Verify no TTL lease row was written to pier_journal_settings
    const leaseRows = await pg.db.query<{ key: string }>(
      `SELECT key FROM ${schema}.pier_journal_settings WHERE key LIKE 'perm-lock:%'`,
    );
    assert.deepEqual(
      leaseRows.rows,
      [],
      'PostgreSQL permission lock MUST use transaction-scoped pg_advisory_xact_lock with ZERO TTL lease rows',
    );

    let bSettled = false;
    const reqB = clientB.setSessionPermissionMode(sessionId, 'read-only').finally(() => {
      bSettled = true;
    });
    await delay(120);
    assert.equal(
      bSettled,
      false,
      'Hub B MUST wait on PostgreSQL pg_advisory_xact_lock while Hub A holds the transaction',
    );
    assert.deepEqual(runtimeApplied, [], 'Hub B MUST NOT touch runtime while Hub A holds the lock');

    releaseHubAModes();
    await Promise.all([reqA, reqB]);
    assert.deepEqual(runtimeApplied, ['A:auto-review', 'B:read-only']);
    assert.equal(runtimeMode, 'read-only');
    assert.deepEqual(await storageA.journal.sessionPermissionPreference(sessionId), {
      mode: 'read-only',
      revision: 2,
    });
    assert.deepEqual(await storageB.journal.sessionPermissionPreference(sessionId), {
      mode: 'read-only',
      revision: 2,
    });

    // 2. Stale expectedRevision MUST be intercepted with 409 permission_conflict BEFORE calling runtime!
    const callsBeforeStale = runtimeApplied.length;
    const staleRes = await fetch(
      `${urlA}/api/sessions/${encodeURIComponent(sessionId)}/permission-mode`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${storageA.journal.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ mode: 'full-access', expectedRevision: 1 }),
      },
    );
    assert.equal(staleRes.status, 409);
    const staleBody = (await staleRes.json()) as { error?: { code?: string } };
    assert.equal(staleBody.error?.code, 'permission_conflict');
    assert.equal(
      runtimeApplied.length,
      callsBeforeStale,
      'Stale expectedRevision MUST NEVER invoke adapter.setPermissionMode (zero runtime split-brain)',
    );
    assert.equal(runtimeMode, 'read-only');
    assert.deepEqual(await storageA.journal.sessionPermissionPreference(sessionId), {
      mode: 'read-only',
      revision: 2,
    });

    // 3. Pre-apply revision drift (even if lock were lost before adapter.setPermissionMode) MUST be
    //    blocked by beforeApply BEFORE touching runtime — zero split-brain!
    hubAModesWait = new Promise<void>((resolve) => {
      hubAEnteredModes = resolve;
    });
    hubAModesGate = new Promise<void>((resolve) => {
      releaseHubAModes = resolve;
    });
    const unlockedJournalA = new Proxy(storageA.journal, {
      get(target, prop) {
        if (prop === 'withSessionPermissionLock') {
          return async <T>(_sid: string, fn: () => Promise<T>) => fn();
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const driftServerA = buildServer({ service: serviceA, journal: unlockedJournalA });
    const driftUrlA = await driftServerA.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => driftServerA.close());
    const driftClientA = new PierClient({ baseUrl: driftUrlA, token: storageA.journal.token });

    holdHubAInPermissionModes = true;
    const driftReqA = driftClientA.setSessionPermissionMode(sessionId, 'full-access');
    await hubAModesWait;

    // While Hub A is paused before apply, Hub B advances revision to 3 with 'ask-user' -> then 'read-only' rev 4
    await clientB.setSessionPermissionMode(sessionId, 'ask-user');
    await clientB.setSessionPermissionMode(sessionId, 'read-only');
    assert.equal(runtimeMode, 'read-only');
    const callsBeforeDriftResume = runtimeApplied.length;

    releaseHubAModes();
    await assert.rejects(
      () => driftReqA,
      (err: unknown) =>
        err instanceof PierClientError && err.status === 409 && err.code === 'permission_conflict',
      'Hub A resuming after revision drift MUST fail with 409 permission_conflict before apply',
    );
    assert.equal(
      runtimeApplied.length,
      callsBeforeDriftResume,
      'Hub A MUST NEVER escalate runtime to full-access after revision drifted (zero DB/runtime split-brain)',
    );
    assert.equal(runtimeMode, 'read-only');
    assert.deepEqual(await storageB.journal.sessionPermissionPreference(sessionId), {
      mode: 'read-only',
      revision: 4,
    });

    // 4. Dropped/aborted PG transaction connection detected right before apply MUST abort with 409 and 0 runtime calls
    const droppedLockJournal = new Proxy(storageA.journal, {
      get(target, prop) {
        if (prop === 'withSessionPermissionLock') {
          return async <T>(
            _sid: string,
            fn: (ctx: { assertLockHeld(): Promise<void> }) => Promise<T>,
          ) => {
            let calls = 0;
            return fn({
              assertLockHeld: async () => {
                calls += 1;
                if (calls >= 2) {
                  throw new PierError(
                    'permission_conflict',
                    '该会话的权限锁事务连接已断开，请刷新后重试。',
                    409,
                  );
                }
              },
            });
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const droppedServer = buildServer({ service: serviceA, journal: droppedLockJournal });
    const droppedUrl = await droppedServer.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => droppedServer.close());
    const droppedClient = new PierClient({ baseUrl: droppedUrl, token: storageA.journal.token });
    const callsBeforeDrop = runtimeApplied.length;
    await assert.rejects(
      () => droppedClient.setSessionPermissionMode(sessionId, 'full-access'),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 409 && err.code === 'permission_conflict',
      'Dropped PG lock connection before apply MUST fail with 409 permission_conflict',
    );
    assert.equal(
      runtimeApplied.length,
      callsBeforeDrop,
      'Dropped PG lock connection MUST NEVER invoke adapter.setPermissionMode (zero split-brain)',
    );

    // 5. Runtime failure inside transaction MUST rollback cleanly and release pg_advisory_xact_lock
    failNextApply = true;
    await assert.rejects(() => clientA.setSessionPermissionMode(sessionId, 'auto-review'));
    assert.deepEqual(await storageA.journal.sessionPermissionPreference(sessionId), {
      mode: 'read-only',
      revision: 4,
    });
    await clientB.setSessionPermissionMode(sessionId, 'auto-review');
    assert.equal(runtimeMode, 'auto-review');
    assert.deepEqual(await storageB.journal.sessionPermissionPreference(sessionId), {
      mode: 'auto-review',
      revision: 5,
    });

    // 5. Embedded single-connection PGlite (SingleExecutorPgRunner) re-entrant tx parity
    const embeddedDb = new PGlite();
    await embeddedDb.waitReady;
    const singleStorage = createPostgresHubStorage({
      stateDir: join(root, 'embedded'),
      executor: embeddedDb,
      schema: 'pier_perm_single_exec',
    });
    await singleStorage.init();
    t.after(async () => {
      await singleStorage.close();
      await embeddedDb.close();
    });
    const singleService = new PierService(
      [{ adapter: makeAdapter('B'), source: 'r3-11-single', identityNamespace: 'codex' }],
      () => true,
    );
    const singleSessionId = (await singleService.list()).sessions[0]!.id;
    const singleServer = buildServer({ service: singleService, journal: singleStorage.journal });
    const singleUrl = await singleServer.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => singleServer.close());
    const singleClient = new PierClient({ baseUrl: singleUrl, token: singleStorage.journal.token });

    await singleClient.setSessionPermissionMode(singleSessionId, 'read-only');
    assert.deepEqual(await singleStorage.journal.sessionPermissionPreference(singleSessionId), {
      mode: 'read-only',
      revision: 1,
    });
    const singleStale = await fetch(
      `${singleUrl}/api/sessions/${encodeURIComponent(singleSessionId)}/permission-mode`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${singleStorage.journal.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ mode: 'full-access', expectedRevision: 0 }),
      },
    );
    assert.equal(singleStale.status, 409);
    assert.deepEqual(await singleStorage.journal.sessionPermissionPreference(singleSessionId), {
      mode: 'read-only',
      revision: 1,
    });
  },
);

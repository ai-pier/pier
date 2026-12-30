import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pierDatabase } from '@ai-pier/core/local';
import { PGlite } from '@electric-sql/pglite';
import { createPostgresHubStorage, createSqliteHubStorage } from '../src/storage/index.ts';
import { permissionRevision } from '../src/storage/permission-revision.ts';

const invalid: unknown[] = [
  -1,
  0.25,
  NaN,
  Infinity,
  -Infinity,
  2 ** 31,
  2 ** 53,
  '1',
  '',
  '0',
  null,
  undefined,
  true,
  1n,
  [1],
  {},
];
const invalidRevision = /Invalid session permission revision/;

test('permission revisions are numbers in the nonnegative PostgreSQL INTEGER range', () => {
  assert.equal(permissionRevision(0), 0);
  assert.equal(permissionRevision(2 ** 31 - 1), 2 ** 31 - 1);
  for (const revision of invalid)
    assert.throws(() => permissionRevision(revision), invalidRevision);
});

for (const backend of ['sqlite', 'postgres'] as const) {
  test(`${backend} validates revisions before write, merge and settlement, including after reopen`, async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), 'revision-'));
    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const sqlite = pg ? undefined : new DatabaseSync(join(stateDir, pierDatabase));
    const exec = async (sql: string) => {
      if (pg) await pg.exec(sql);
      else {
        assert.ok(sqlite);
        sqlite.exec(sql);
      }
    };
    const open = () =>
      pg
        ? createPostgresHubStorage({ stateDir, executor: pg })
        : createSqliteHubStorage({ stateDir });
    const permissions = pg ? 'pier_session_permissions' : 'session_permissions';
    const settings = pg ? 'pier_journal_settings' : 'settings';
    const sends = pg ? 'pier_sends' : 'sends';
    let storage = open();
    t.after(async () => {
      await storage.close();
      sqlite?.close();
      await pg?.close();
      await rm(stateDir, { recursive: true, force: true });
    });

    if (sqlite) {
      sqlite.exec(`CREATE TABLE session_permissions (
          session_id TEXT PRIMARY KEY, permission_mode TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO session_permissions VALUES ('old', 'plan', 'before')`);
    }
    await storage.init();
    if (pg)
      await exec(
        `INSERT INTO ${permissions} (session_id,permission_mode,updated_at) VALUES ('old','plan','before')`,
      );
    const { journal } = storage;
    const write = (expectedRevision: number) =>
      journal.rememberSessionPermissionMode('old', 'auto', { expectedRevision });
    assert.deepEqual(await journal.sessionPermissionPreference('old'), {
      mode: 'plan',
      revision: 0,
    });
    assert.equal(await write(0), true);
    for (const value of invalid) {
      const revision = value as number;
      await assert.rejects(write(revision), invalidRevision);
      await assert.rejects(
        journal.savePendingOperationSecurity('bad', {
          permissionMode: 'plan',
          permissionRevision: revision,
        }),
        invalidRevision,
      );
    }
    assert.equal(await journal.applyPendingOperationSecurity('bad', 'old'), false);
    assert.equal(await write(0), false);
    assert.equal(await write(99), false);
    assert.deepEqual(await journal.sessionPermissionPreference('old'), {
      mode: 'auto',
      revision: 1,
    });

    for (const id of ['missing', 'old']) {
      const expectedRevision = id === 'missing' ? 0 : 1;
      const winners = await Promise.all(
        ['plan', 'acceptEdits'].map((mode) =>
          journal.rememberSessionPermissionMode(id, mode, { expectedRevision }),
        ),
      );
      assert.equal(winners.filter(Boolean).length, 1);
      assert.deepEqual(await journal.sessionPermissionPreference(id), {
        mode: winners[0] ? 'plan' : 'acceptEdits',
        revision: expectedRevision + 1,
      });
    }
    const latest = await journal.sessionPermissionPreference('old');
    await journal.savePendingOperationSecurity('stale', {
      permissionMode: 'auto',
      persistPermission: true,
      permissionRevision: 1,
    });
    await assert.rejects(
      journal.savePendingOperationSecurity('stale', { permissionRevision: undefined }),
      invalidRevision,
    );
    await journal.savePendingOperationSecurity('stale', { humanSend: { delivery: 'start' } });
    // Legacy op-meta without explicit persistPermission must fail closed and never escalate.
    await journal.savePendingOperationSecurity('legacy', { permissionMode: 'full-access' });
    await journal.savePendingOperationSecurity('durable-create', {
      permissionMode: 'plan',
      persistPermission: true,
    });
    await exec(`INSERT INTO ${sends} (id, session, cwd, kind, digest, state, created)
        VALUES ('local','old','/','message','digest','submitted','before'),
               ('legacy-send','old','/','message','digest2','submitted','before');
      INSERT INTO ${settings} (key,value) VALUES
        ('op-meta:local','{"permissionMode":"auto","persistPermission":true,"permissionRevision":"2"}'),
        ('op-meta:remote','{"permissionMode":"auto","persistPermission":true,"permissionRevision":null}'),
        ('op-meta:legacy-send','{"permissionMode":"full-access","permissionRevision":2}')`);
    await storage.close();
    storage = open();
    await storage.init();
    const reopened = storage.journal;
    const outcome = { state: 'completed', receipt: { nativeId: 'old', sessionId: 'old' } } as const;
    await assert.rejects(reopened.reconcileOperation('local', outcome), invalidRevision);
    await assert.rejects(reopened.applyPendingOperationSecurity('remote', 'old'), invalidRevision);
    await assert.rejects(
      reopened.savePendingOperationSecurity('remote', { permissionRevision: 2 }),
      invalidRevision,
    );
    assert.equal(await reopened.applyPendingOperationSecurity('stale', 'old'), true);
    assert.equal(await reopened.applyPendingOperationSecurity('stale', 'old'), false);
    assert.deepEqual(await reopened.sessionPermissionPreference('old'), latest);
    // QA1-D005 P0: legacy pending op-meta without persistPermission=true must never write session_permissions.
    assert.equal(await reopened.applyPendingOperationSecurity('legacy', 'legacy'), true);
    assert.deepEqual(await reopened.sessionPermissionPreference('legacy'), { revision: 0 });
    assert.equal(await reopened.reconcileOperation('legacy-send', outcome), true);
    assert.deepEqual(await reopened.sessionPermissionPreference('old'), latest);
    assert.equal(
      await reopened.applyPendingOperationSecurity('durable-create', 'durable-create'),
      true,
    );
    assert.deepEqual(await reopened.sessionPermissionPreference('durable-create'), {
      mode: 'plan',
      revision: 1,
    });

    // Correct only the injected bad values. Both pending entries and the submitted send must survive rollback.
    await exec(`UPDATE ${settings} SET value='{"permissionMode":"auto","persistPermission":true,"permissionRevision":2}'
      WHERE key IN ('op-meta:local','op-meta:remote')`);
    assert.equal(await reopened.reconcileOperation('local', outcome), true);
    assert.deepEqual(await reopened.sessionPermissionPreference('old'), {
      mode: 'auto',
      revision: 3,
    });
    assert.equal(await reopened.reconcileOperation('local', outcome), false);
    assert.equal(await reopened.applyPendingOperationSecurity('remote', 'old'), true);
    assert.deepEqual(await reopened.sessionPermissionPreference('old'), {
      mode: 'auto',
      revision: 3,
    });

    await exec(`UPDATE ${permissions} SET revision=2147483647 WHERE session_id='old'`);
    const lock = await reopened.lockSessionPermissionMode('old', 'auto');
    await assert.rejects(reopened.lockSessionPermissionMode('old', 'plan'), invalidRevision);
    assert.deepEqual(await reopened.sessionPermissionLock('old'), lock);
    await assert.rejects(reopened.rememberSessionPermissionMode('old', 'plan'), invalidRevision);
    assert.deepEqual(await reopened.sessionPermissionPreference('old'), {
      mode: 'auto',
      revision: 2147483647,
    });
    for (const raw of pg ? ['-1', "'1'"] : ['-1', '1.5', "'bad'", "x'31'", '2147483648']) {
      if (pg && raw === "'1'")
        await exec(`ALTER TABLE ${permissions} ALTER COLUMN revision TYPE TEXT`);
      await exec(`UPDATE ${permissions} SET revision=${raw} WHERE session_id='old'`);
      await assert.rejects(reopened.sessionPermissionPreference('old'), invalidRevision);
      await assert.rejects(reopened.rememberSessionPermissionMode('old', 'plan'), invalidRevision);
      await assert.rejects(
        reopened.rememberSessionPermissionMode('old', 'plan', { expectedRevision: 0 }),
        invalidRevision,
      );
    }
  });
}

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import {
  JournalLeaseOwner,
  renewJournalSendLease,
} from '../apps/daemon/src/storage/postgres-journal-lease.ts';
import {
  createPostgresHubStorage,
  postgresEventTables,
  postgresTables,
  type PierHubStorage,
} from '../apps/daemon/src/storage/index.ts';
import type { Session } from '../packages/core/src/index.ts';

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    nativeId: id.split('.').pop() ?? id,
    title: `Session ${id}`,
    cwd: `/workspaces/${id}`,
    agent: 'codex',
    updatedAt: new Date().toISOString(),
    activity: { state: 'idle' },
    ...overrides,
  } as Session;
}

interface PgHarness {
  db: PGlite;
  storage: PierHubStorage;
  schema: string;
}

async function withPgHarness(
  schema: string,
  options: { instanceId?: string; leaseDurationMs?: number } = {},
  fn: (harness: PgHarness) => Promise<void>,
): Promise<void> {
  const db = new PGlite();
  await db.waitReady;
  const stateDir = mkdtempSync(join(tmpdir(), `pier-w2-${schema}-`));
  const storage = createPostgresHubStorage({
    stateDir,
    name: 'wave2-security',
    executor: db,
    schema,
    ...(options.instanceId ? { instanceId: options.instanceId } : {}),
    ...(options.leaseDurationMs !== undefined
      ? { journalLeaseDurationMs: options.leaseDurationMs }
      : {}),
  });
  await storage.init();
  try {
    await fn({ db, storage, schema });
  } finally {
    await storage.close();
    await db.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
}

function countRows(db: DatabaseSync, sql: string, params: Array<string | number> = []): number {
  const row = db.prepare(sql).get(...params) as { n: number };
  return Number(row.n);
}

// ---------------------------------------------------------------------------
// B08 — removeDevice prefix sweep (SQLite)
// ---------------------------------------------------------------------------

test('B08 SQLite removeDevice sweeps every session-keyed table by device prefix', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-w2-b08-sqlite-'));
  const store = new EventStore(dir);
  const db = new DatabaseSync(join(dir, 'events.sqlite'));
  try {
    const deviceSession = 'device.devA.sess1';
    const controlSession = 'codex.local1';
    const now = new Date().toISOString();
    const seed = (session: string) => {
      db.prepare('INSERT INTO observed (id,cwd,agent,summary,state) VALUES (?,?,?,?,?)').run(
        session,
        '/w',
        'codex',
        'sum',
        'idle',
      );
      db.prepare('INSERT INTO local_catalog (id,payload) VALUES (?,?)').run(session, '{}');
      db.prepare('INSERT INTO capabilities (session,digest) VALUES (?,?)').run(session, 'd');
      db.prepare('INSERT INTO marks (session,id,digest) VALUES (?,?,?)').run(session, 'm1', 'd');
      db.prepare('INSERT INTO history_checkpoints (session,turns) VALUES (?,?)').run(session, '[]');
      db.prepare('INSERT INTO history_work (session,turn_id,revision) VALUES (?,?,?)').run(
        session,
        't1',
        1,
      );
      db.prepare('INSERT INTO events (session,agent,cwd,at,payload) VALUES (?,?,?,?,?)').run(
        session,
        'codex',
        '/w',
        now,
        '{}',
      );
      db.prepare('INSERT INTO native_queue (key,session,at,payload) VALUES (?,?,?,?)').run(
        `k-${session}`,
        session,
        now,
        '{}',
      );
      db.prepare(
        'INSERT INTO live_messages (session,request,message,text,at) VALUES (?,?,?,?,?)',
      ).run(session, 'r1', 'msg1', 'hi', now);
      db.prepare(
        'INSERT INTO live_items (session,turn,item,observer,from_start,text,at) VALUES (?,?,?,?,?,?,?)',
      ).run(session, 't1', 'i1', 'obs', 0, 'hi', now);
      db.prepare('INSERT INTO live_versions (session,sequence) VALUES (?,?)').run(session, 1);
    };
    seed(deviceSession);
    seed(controlSession);
    db.prepare('INSERT INTO remote_cursors (device,epoch,cursor) VALUES (?,?,?)').run(
      'devA',
      'ep1',
      9,
    );
    db.prepare('INSERT INTO remote_cursors (device,epoch,cursor) VALUES (?,?,?)').run(
      'devB',
      'ep1',
      3,
    );

    store.removeDevice('devA', []);

    const prefix = 'device.devA.';
    const sessionTables = [
      'observed',
      'local_catalog',
      'capabilities',
      'marks',
      'history_checkpoints',
      'history_work',
      'events',
      'native_queue',
      'live_messages',
      'live_items',
      'live_versions',
    ] as const;
    for (const table of sessionTables) {
      const column = table === 'observed' || table === 'local_catalog' ? 'id' : 'session';
      assert.equal(
        countRows(db, `SELECT COUNT(*) AS n FROM ${table} WHERE substr(${column},1,?) = ?`, [
          prefix.length,
          prefix,
        ]),
        0,
        `${table} must have no devA residue`,
      );
      assert.equal(
        countRows(db, `SELECT COUNT(*) AS n FROM ${table} WHERE ${column}=?`, [controlSession]),
        1,
        `${table} must keep the local control session`,
      );
    }
    assert.equal(
      countRows(db, 'SELECT COUNT(*) AS n FROM remote_cursors WHERE device=?', ['devA']),
      0,
    );
    assert.equal(
      countRows(db, 'SELECT COUNT(*) AS n FROM remote_cursors WHERE device=?', ['devB']),
      1,
    );
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B08 SQLite removeDevice still emits session.removed for reported sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-w2-b08-emit-'));
  const store = new EventStore(dir);
  try {
    const removed: string[] = [];
    store.subscribe((row) => {
      if (row.event.type === 'session.removed') removed.push(row.event.sessionId);
    });
    const session = makeSession('sess9');
    store.removeDevice('devA', [session]);
    assert.deepEqual(removed, ['device.devA.sess9']);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// B08 — removeDevice prefix sweep (PostgreSQL)
// ---------------------------------------------------------------------------

test('B08 PostgreSQL removeDevice sweeps every session-keyed table by device prefix', async () => {
  await withPgHarness('wave2_b08_pg', {}, async ({ db, storage, schema }) => {
    const t = postgresEventTables(schema);
    const deviceSession = 'device.devA.sess1';
    const controlSession = 'codex.local1';
    const now = new Date().toISOString();
    const seed = async (session: string) => {
      await db.query(
        `INSERT INTO ${t.observed} (id,cwd,agent,summary,state) VALUES ($1,'/w','codex','sum','idle')`,
        [session],
      );
      await db.query(`INSERT INTO ${t.localCatalog} (id,payload) VALUES ($1,'{}'::jsonb)`, [
        session,
      ]);
      await db.query(`INSERT INTO ${t.capabilities} (session,digest) VALUES ($1,'d')`, [session]);
      await db.query(`INSERT INTO ${t.marks} (session,id,digest) VALUES ($1,'m1','d')`, [session]);
      await db.query(`INSERT INTO ${t.historyCheckpoints} (session,turns) VALUES ($1,'[]')`, [
        session,
      ]);
      await db.query(`INSERT INTO ${t.historyWork} (session,turn_id,revision) VALUES ($1,'t1',1)`, [
        session,
      ]);
      await db.query(
        `INSERT INTO ${t.events} (session,agent,cwd,at,payload) VALUES ($1,'codex','/w',$2,'{}'::jsonb)`,
        [session, now],
      );
      await db.query(
        `INSERT INTO ${t.nativeQueue} (key,session,at,payload) VALUES ($1,$2,$3,'{}')`,
        [`k-${session}`, session, now],
      );
      await db.query(
        `INSERT INTO ${t.liveMessages} (session,request,message,text,at) VALUES ($1,'r1','msg1','hi',$2)`,
        [session, now],
      );
      await db.query(
        `INSERT INTO ${t.liveItems} (session,turn,item,observer,from_start,text,at)
         VALUES ($1,'t1','i1','obs',false,'hi',$2)`,
        [session, now],
      );
      await db.query(`INSERT INTO ${t.liveVersions} (session,sequence) VALUES ($1,1)`, [session]);
    };
    await seed(deviceSession);
    await seed(controlSession);
    await db.query(`INSERT INTO ${t.remoteCursors} (device,epoch,cursor) VALUES ('devA','ep1',9)`);
    await db.query(`INSERT INTO ${t.remoteCursors} (device,epoch,cursor) VALUES ('devB','ep1',3)`);

    await storage.events.removeDevice('devA', []);

    const prefix = 'device.devA.';
    const check = async (table: string, column: string) => {
      const dev = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ${table} WHERE LEFT(${column}, $1) = $2`,
        [prefix.length, prefix],
      );
      assert.equal(Number(dev.rows[0].n), 0, `${table} must have no devA residue`);
      const ctrl = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ${table} WHERE ${column} = $1`,
        [controlSession],
      );
      assert.equal(Number(ctrl.rows[0].n), 1, `${table} must keep the control session`);
    };
    await check(t.observed, 'id');
    await check(t.localCatalog, 'id');
    await check(t.capabilities, 'session');
    await check(t.marks, 'session');
    await check(t.historyCheckpoints, 'session');
    await check(t.historyWork, 'session');
    await check(t.events, 'session');
    await check(t.nativeQueue, 'session');
    await check(t.liveMessages, 'session');
    await check(t.liveItems, 'session');
    await check(t.liveVersions, 'session');
    const cursors = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ${t.remoteCursors} WHERE device = 'devA'`,
    );
    assert.equal(Number(cursors.rows[0].n), 0);
    const other = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ${t.remoteCursors} WHERE device = 'devB'`,
    );
    assert.equal(Number(other.rows[0].n), 1);
  });
});

// ---------------------------------------------------------------------------
// B06 — PG wait_signature parity with SQLite
// ---------------------------------------------------------------------------

test('B06 PostgreSQL catalog persists wait_signature and emits session.activity on wait change', async () => {
  await withPgHarness('wave2_b06_wait', {}, async ({ db, storage, schema }) => {
    const t = postgresEventTables(schema);
    const activityTypes: string[] = [];
    storage.events.subscribe((row) => {
      if (row.event.type === 'session.activity') activityTypes.push(row.event.type);
    });
    const s1 = makeSession('codex.w2wait1');
    await db.query(
      `INSERT INTO ${t.sources} (agent) VALUES ('codex') ON CONFLICT (agent) DO NOTHING`,
    );

    await storage.events.catalog({ sessions: [s1], issues: [] }, () => true, ['codex']);
    let row = await db.query<{ wait_signature: string; pending: boolean }>(
      `SELECT wait_signature,pending FROM ${t.observed} WHERE id=$1`,
      [s1.id],
    );
    assert.equal(row.rows[0].wait_signature, '');
    assert.equal(row.rows[0].pending, true);

    const waiting = makeSession(s1.id, {
      activity: {
        state: 'idle',
        waiting: [{ kind: 'task', id: 'wait-1', since: '2026-01-01T00:00:00.000Z' }],
      },
    });
    await storage.events.catalog({ sessions: [waiting], issues: [] }, () => true, ['codex']);
    row = await db.query<{ wait_signature: string; pending: boolean }>(
      `SELECT wait_signature,pending FROM ${t.observed} WHERE id=$1`,
      [s1.id],
    );
    assert.ok(row.rows[0].wait_signature.length > 0);
    assert.equal(row.rows[0].pending, true);
    assert.equal(activityTypes.length, 1, 'wait insertion must emit one activity event');

    // Identical wait signature on a repeated scan must not re-emit activity.
    await storage.events.catalog({ sessions: [waiting], issues: [] }, () => true, ['codex']);
    assert.equal(activityTypes.length, 1);

    // Count change while state stays idle must emit again.
    const waitingTwo = makeSession(s1.id, {
      activity: {
        state: 'idle',
        waiting: [{ kind: 'task', id: 'wait-1', since: '2026-01-01T00:00:00.000Z', count: 2 }],
      },
    });
    await storage.events.catalog({ sessions: [waitingTwo], issues: [] }, () => true, ['codex']);
    assert.equal(activityTypes.length, 2);
  });
});

test('B06 PostgreSQL invisible session cascades cleanup to every child table', async () => {
  await withPgHarness('wave2_b06_hidden', {}, async ({ db, storage, schema }) => {
    const t = postgresEventTables(schema);
    const ghost = makeSession('codex.w2ghost1');
    await storage.events.catalog({ sessions: [ghost], issues: [] }, () => true, ['codex']);

    const now = new Date().toISOString();
    await db.query(`INSERT INTO ${t.capabilities} (session,digest) VALUES ($1,'d')`, [ghost.id]);
    await db.query(`INSERT INTO ${t.marks} (session,id,digest) VALUES ($1,'m1','d')`, [ghost.id]);
    await db.query(`INSERT INTO ${t.historyCheckpoints} (session,turns) VALUES ($1,'[]')`, [
      ghost.id,
    ]);
    await db.query(`INSERT INTO ${t.historyWork} (session,turn_id,revision) VALUES ($1,'t1',1)`, [
      ghost.id,
    ]);
    await db.query(
      `INSERT INTO ${t.nativeQueue} (key,session,at,payload) VALUES ('k1',$1,$2,'{}')`,
      [ghost.id, now],
    );
    await db.query(
      `INSERT INTO ${t.liveItems} (session,turn,item,observer,from_start,text,at)
       VALUES ($1,'t1','i1','obs',false,'hi',$2)`,
      [ghost.id, now],
    );
    await db.query(
      `INSERT INTO ${t.liveMessages} (session,request,message,text,at) VALUES ($1,'r1','m1','hi',$2)`,
      [ghost.id, now],
    );
    await db.query(`INSERT INTO ${t.liveVersions} (session,sequence) VALUES ($1,1)`, [ghost.id]);

    // Session disappears from the visible catalog and is denied visibility.
    await storage.events.catalog({ sessions: [], issues: [] }, () => false, ['codex']);

    const tables = [
      t.observed,
      t.localCatalog,
      t.capabilities,
      t.marks,
      t.historyCheckpoints,
      t.historyWork,
      t.nativeQueue,
      t.liveItems,
      t.liveMessages,
      t.liveVersions,
    ];
    for (const table of tables) {
      const column = table === t.observed || table === t.localCatalog ? 'id' : 'session';
      const res = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ${table} WHERE ${column} = $1`,
        [ghost.id],
      );
      assert.equal(Number(res.rows[0].n), 0, `${table} must be cascade-deleted`);
    }
  });
});

test('B06 PostgreSQL concurrent event inserts stay replayable with contiguous cursors', async () => {
  await withPgHarness('wave2_b06_seq', {}, async ({ storage }) => {
    const sessionId = 'wave2.seq.session';
    await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        storage.events.publishPluginEvent('wave2seq', {
          type: `tick${i}`,
          sessionId,
          payload: { i },
        }),
      ),
    );
    const replay = await storage.events.replay(0, sessionId);
    assert.equal(replay.rows.length, 24);
    const cursors = replay.rows.map((r) => r.event.cursor);
    assert.deepEqual(
      cursors,
      Array.from({ length: 24 }, (_, i) => i + 1),
    );
    const bounds = await storage.events.bounds();
    assert.ok(bounds.last >= 24);
  });
});

test('B06 PostgreSQL collector lock rejects a second in-process holder', async () => {
  await withPgHarness('wave2_b06_lock', {}, async ({ storage }) => {
    let release: () => void = () => {};
    const held = storage.events.withCollectorLock(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return 'held';
    });
    await delay(20);
    const second = await storage.events.withCollectorLock(async () => 'must-not-run');
    assert.equal(second.acquired, false);
    release();
    const result = await held;
    assert.equal(result.acquired, true);
    if (result.acquired) assert.equal(result.value, 'held');
  });
});

// ---------------------------------------------------------------------------
// B07 — journal instance leases
// ---------------------------------------------------------------------------

test('B07 journal never reclaims a live peer lease but reclaims expired and legacy rows', async () => {
  await withPgHarness(
    'wave2_b07_lease',
    { instanceId: 'instance-A', leaseDurationMs: 60_000 },
    async ({ db, storage, schema }) => {
      const t = postgresTables(schema);
      const now = Date.now();
      const seedSend = async (id: string, owner: string | null, expiresAt: number | null) => {
        await db.query(
          `INSERT INTO ${t.sends}
             (id,session,cwd,kind,digest,state,created,owner_instance_id,lease_expires_at)
           VALUES ($1,$2,'/w','send','digest','submitted',$3,$4,$5)`,
          [id, 'codex.lease1', new Date(now).toISOString(), owner, expiresAt],
        );
      };
      await seedSend('live-peer', 'instance-B', now + 60_000);
      await seedSend('expired-peer', 'instance-B', now - 1_000);
      await seedSend('legacy-row', null, null);

      // Trigger settleUnowned through the real operation read path.
      await storage.journal.operation('live-peer');
      await storage.journal.operation('expired-peer');
      await storage.journal.operation('legacy-row');

      const stateOf = async (id: string) => {
        const res = await db.query<{ state: string }>(`SELECT state FROM ${t.sends} WHERE id=$1`, [
          id,
        ]);
        return res.rows[0]?.state;
      };
      assert.equal(
        await stateOf('live-peer'),
        'submitted',
        'a peer with a valid lease must not be stolen',
      );
      assert.equal(await stateOf('expired-peer'), 'unknown');
      assert.equal(await stateOf('legacy-row'), 'unknown');
    },
  );
});

test('B07 lease renewal is owner-guarded and the heartbeat advances the deadline', async () => {
  await withPgHarness('wave2_b07_renew', {}, async ({ db, schema }) => {
    const t = postgresTables(schema);
    const ownerA = new JournalLeaseOwner({ instanceId: 'owner-A', leaseDurationMs: 180 });
    const ownerB = new JournalLeaseOwner({ instanceId: 'owner-B', leaseDurationMs: 180 });
    const initialExpiry = ownerA.expiresAt();
    await db.query(
      `INSERT INTO ${t.sends}
         (id,session,cwd,kind,digest,state,created,owner_instance_id,lease_expires_at)
       VALUES ('hb-1','codex.hb','/w','send','d','submitted',$1,'owner-A',$2)`,
      [new Date().toISOString(), initialExpiry],
    );

    // A different owner cannot renew A's claim.
    await renewJournalSendLease(db, t.sends, ownerB, 'hb-1');
    let row = await db.query<{ lease_expires_at: string }>(
      `SELECT lease_expires_at FROM ${t.sends} WHERE id='hb-1'`,
    );
    assert.equal(Number(row.rows[0].lease_expires_at), initialExpiry);

    // The owning heartbeat renews the deadline repeatedly.
    const errors: unknown[] = [];
    const heartbeat = ownerA.startHeartbeat(
      () => renewJournalSendLease(db, t.sends, ownerA, 'hb-1'),
      (error) => errors.push(error),
    );
    await delay(550);
    heartbeat.stop();
    assert.deepEqual(errors, []);
    row = await db.query<{ lease_expires_at: string }>(
      `SELECT lease_expires_at FROM ${t.sends} WHERE id='hb-1'`,
    );
    assert.ok(Number(row.rows[0].lease_expires_at) > initialExpiry + 100);
  });
});

test('B07 JournalLeaseOwner rejects an unreasonably short lease', () => {
  assert.throws(() => new JournalLeaseOwner({ leaseDurationMs: 50 }), /at least 100ms/);
});

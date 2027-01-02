import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PGlite } from '@electric-sql/pglite';
import {
  PostgresCaptainStore,
  SqliteCaptainStore,
  isActionableOpenDecision,
  type CaptainBootstrapResponse,
  type CaptainProjectionResponse,
  type CaptainStatusResponse,
  type CaptainStore,
} from '../src/index.ts';
import { TriageTestAdapter, createPgliteContext, startCaptainV2Hub } from './helpers.ts';

interface SeedLegacyRow {
  id: string;
  captainId: string;
  ownerId: string;
  matterId: string;
  matterTitle: string;
  sessionId: string;
  sourceTurnId: string;
  eventCursor: number;
  bucket: string;
  priority: string;
  summary: string;
  verdict: string | null;
  replyRequestId: string | null;
  createdAt: string;
}

function buildLegacyUpgradeFixture(params: {
  captainId: string;
  ownerId: string;
  matterId: string;
  sessionIdA: string;
  sessionIdB: string;
  sessionIdC: string;
  sessionIdD: string;
}): SeedLegacyRow[] {
  const { captainId, ownerId, matterId, sessionIdA, sessionIdB, sessionIdC, sessionIdD } = params;
  const rows: SeedLegacyRow[] = [];
  const baseMs = Date.parse('2026-12-30T00:00:00.000Z');
  let cursor = 1;

  // 1. 100 routine progress / completion / milestone / polite closing rows (legacy untriaged: verdict = NULL)
  for (let i = 0; i < 100; i += 1) {
    const isActionBucket = i % 3 === 0;
    const summary =
      i % 4 === 0
        ? `已完成模块 ${i} 修复，单测全部通过并已提交。还有什么需要我帮忙的吗？`
        : i % 4 === 1
          ? `进展同步：批次 ${i} 正在处理中，当前进度 80%。`
          : i % 4 === 2
            ? `里程碑：阶段 ${i} 发布完成，构建通过。`
            : `All tests passed for task ${i}. Let me know if you need anything else?`;
    rows.push({
      id: `legacy-routine-${i}`,
      captainId,
      ownerId,
      matterId,
      matterTitle: '核心重构事项',
      sessionId: sessionIdA,
      sourceTurnId: `turn-routine-${i}`,
      eventCursor: cursor++,
      bucket: isActionBucket ? 'action_needed' : 'review',
      priority: isActionBucket ? 'high' : 'normal',
      summary,
      verdict: null,
      replyRequestId: null,
      createdAt: new Date(baseMs + i * 60_000).toISOString(),
    });
  }

  // 2. 12 historical decision-like turns on sessionIdA that were SUPERSEDED by newer turns on sessionIdA
  for (let i = 0; i < 12; i += 1) {
    rows.push({
      id: `legacy-superseded-${i}`,
      captainId,
      ownerId,
      matterId,
      matterTitle: '核心重构事项',
      sessionId: sessionIdA,
      sourceTurnId: `turn-superseded-${i}`,
      eventCursor: cursor++,
      bucket: 'action_needed',
      priority: 'high',
      summary: `请拍板选择缓存方案 ${i}：\n方案 A：本地缓存\n方案 B：远端缓存`,
      verdict: null,
      replyRequestId: null,
      createdAt: new Date(baseMs + (200 + i) * 60_000).toISOString(),
    });
  }
  // Newer routine completion turn on sessionIdA supersedes all 12 older decision turns above!
  rows.push({
    id: 'legacy-sessionA-latest-routine',
    captainId,
    ownerId,
    matterId,
    matterTitle: '核心重构事项',
    sessionId: sessionIdA,
    sourceTurnId: 'turn-sessionA-latest',
    eventCursor: cursor++,
    bucket: 'review',
    priority: 'normal',
    summary: '已完成全部缓存方案切换，回归测试全部通过。',
    verdict: null,
    replyRequestId: null,
    createdAt: new Date(baseMs + 500 * 60_000).toISOString(),
  });

  // 3. 2 genuine latest-turn L0 decisions on sessionIdB and sessionIdC -> MUST survive and get v2 fields
  rows.push({
    id: 'legacy-real-decision-1',
    captainId,
    ownerId,
    matterId,
    matterTitle: '核心重构事项',
    sessionId: sessionIdB,
    sourceTurnId: 'approval:prod-index-cutover',
    eventCursor: cursor++,
    bucket: 'action_needed',
    priority: 'high',
    summary: '高风险操作：请确认是否执行生产库索引切换？',
    verdict: null,
    replyRequestId: null,
    createdAt: new Date(baseMs + 600 * 60_000).toISOString(),
  });
  rows.push({
    id: 'legacy-real-decision-2',
    captainId,
    ownerId,
    matterId,
    matterTitle: '核心重构事项',
    sessionId: sessionIdC,
    sourceTurnId: 'escalation:queue-policy',
    eventCursor: cursor++,
    bucket: 'review',
    priority: 'normal',
    summary: '请拍板选择队列策略：\n方案 A：严格串行\n方案 B：按会话并发',
    verdict: null,
    replyRequestId: null,
    createdAt: new Date(baseMs + 610 * 60_000).toISOString(),
  });

  // 4. 1 untriaged row currently holding an in-flight reply claim -> MUST NOT be touched by backfill
  rows.push({
    id: 'legacy-claimed-inflight',
    captainId,
    ownerId,
    matterId,
    matterTitle: '核心重构事项',
    sessionId: sessionIdD,
    sourceTurnId: 'turn-claimed',
    eventCursor: cursor++,
    bucket: 'action_needed',
    priority: 'high',
    summary: '已完成普通汇总。',
    verdict: null,
    replyRequestId: 'req-inflight-lock-1',
    createdAt: new Date(baseMs + 620 * 60_000).toISOString(),
  });

  // 5. 1 anomalous open row already triaged as verdict='digest' -> read boundary MUST exclude from badge
  rows.push({
    id: 'legacy-anomalous-digest-open',
    captainId,
    ownerId,
    matterId,
    matterTitle: '核心重构事项',
    sessionId: sessionIdD,
    sourceTurnId: 'turn-digest-open',
    eventCursor: cursor++,
    bucket: 'info',
    priority: 'low',
    summary: '普通同步。',
    verdict: 'digest',
    replyRequestId: null,
    createdAt: new Date(baseMs + 630 * 60_000).toISOString(),
  });

  return rows;
}

async function runLegacyBackfillSymmetrySuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-legacy-backfill-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new TriageTestAdapter();
  const leadA = adapter.addSession('会话 A', dir);
  const leadB = adapter.addSession('会话 B', dir);
  const leadC = adapter.addSession('会话 C', dir);
  const leadD = adapter.addSession('会话 D', dir);

  // First boot a hub to create the Matter and learn exact public session IDs + matter ID.
  const hub1 = await startCaptainV2Hub({ dir, adapter, pglite });
  let pubA = '';
  let pubB = '';
  let pubC = '';
  let pubD = '';
  let matterId = '';
  const captainId = 'cap-upgrade-v2';
  const ownerId = 'admin';
  const wsId = hostname();

  try {
    const catalogRes = await hub1.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: hub1.adminHeaders,
    });
    const catalog = catalogRes.json<{ sessions: Array<{ id: string; nativeId: string }> }>()
      .sessions;
    pubA = catalog.find((s) => s.nativeId === leadA.id)!.id;
    pubB = catalog.find((s) => s.nativeId === leadB.id)!.id;
    pubC = catalog.find((s) => s.nativeId === leadC.id)!.id;
    pubD = catalog.find((s) => s.nativeId === leadD.id)!.id;

    const mRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub1.adminHeaders,
      payload: { title: '核心重构事项', summary: '回归验证', coordinatorSessionId: pubA },
    });
    assert.equal(mRes.statusCode, 200, mRes.body);
    matterId = (mRes.json() as { matter: { id: string } }).matter.id;

    for (const sid of [pubB, pubC, pubD]) {
      const assignRes = await hub1.app.inject({
        method: 'POST',
        url: `/api/matters/${matterId}/sessions`,
        headers: hub1.adminHeaders,
        payload: { sessionId: sid },
      });
      assert.equal(assignRes.statusCode, 200, assignRes.body);
    }

    const startRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub1.adminHeaders,
      payload: {
        id: captainId,
        name: '升级船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
  } finally {
    await hub1.close();
  }

  // Inject 117 legacy rows directly into the persisted DB (simulating upgrade from v0.16.53/v0.16.54
  // where schema columns exist or just migrated, but 115 legacy open rows have verdict IS NULL).
  const fixture = buildLegacyUpgradeFixture({
    captainId,
    ownerId,
    matterId,
    sessionIdA: pubA,
    sessionIdB: pubB,
    sessionIdC: pubC,
    sessionIdD: pubD,
  });

  if (backend === 'sqlite') {
    const dbPath = join(dir, 'plugins', 'captain', 'captain.sqlite');
    const raw = new DatabaseSync(dbPath);
    const ins = raw.prepare(
      `INSERT INTO captain_inbox (
         id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
         event_cursor, bucket, priority, summary, detail_ref, state, snooze_until,
         reply_request_id, version, created_at, updated_at, verdict
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'open', NULL, ?, 1, ?, ?, ?)`,
    );
    for (const r of fixture) {
      ins.run(
        r.id,
        r.captainId,
        r.ownerId,
        r.matterId,
        r.matterTitle,
        r.sessionId,
        r.sourceTurnId,
        r.eventCursor,
        r.bucket,
        r.priority,
        r.summary,
        r.replyRequestId,
        r.createdAt,
        r.createdAt,
        r.verdict,
      );
    }
    raw.close();
  } else {
    for (const r of fixture) {
      await pglite!.query(
        `INSERT INTO public.pier_captain_inbox (
           id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
           event_cursor, bucket, priority, summary, detail_ref, state, snooze_until,
           reply_request_id, version, created_at, updated_at, verdict
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL, 'open', NULL, $12, 1, $13, $14, $15)`,
        [
          r.id,
          r.captainId,
          r.ownerId,
          r.matterId,
          r.matterTitle,
          r.sessionId,
          r.sourceTurnId,
          r.eventCursor,
          r.bucket,
          r.priority,
          r.summary,
          r.replyRequestId,
          r.createdAt,
          r.createdAt,
          r.verdict,
        ],
      );
    }
  }

  // Reopen store directly to inspect migration result & idempotency.
  const store: CaptainStore =
    backend === 'sqlite'
      ? new SqliteCaptainStore(dir)
      : new PostgresCaptainStore(createPgliteContext(pglite!));
  await store.init?.();
  try {
    // Constructor / init() already ran bounded backfill automatically!
    const rerun = await store.backfillLegacyUntriagedInbox();
    assert.equal(rerun.scanned, 0, 'second backfill pass must be strictly idempotent');
    assert.equal(rerun.skippedClaimed, 1, 'in-flight claimed row must remain untouched');
    assert.equal(rerun.hasMore, false);

    // Check promoted L0 decisions got full v2 structured metadata.
    const dec1 = await store.getInboxItem('legacy-real-decision-1');
    assert.equal(dec1?.state, 'open');
    assert.equal(dec1?.verdict, 'decision');
    assert.equal(dec1?.severity, 'urgent');
    assert.equal(dec1?.sourceKind, 'approval');
    assert.ok(dec1?.triageReason?.startsWith('v2_backfill:'));
    assert.ok((dec1?.options?.length ?? 0) >= 2);

    const dec2 = await store.getInboxItem('legacy-real-decision-2');
    assert.equal(dec2?.state, 'open');
    assert.equal(dec2?.verdict, 'decision');
    assert.equal(dec2?.severity, 'urgent');
    assert.equal(dec2?.sourceKind, 'escalation');
    assert.ok((dec2?.options?.length ?? 0) >= 2);

    // Routine & superseded turns must be archived into digest_archive as seen (zero unread badge noise).
    const archivedRoutine = await store.getInboxItem('legacy-routine-0');
    assert.equal(archivedRoutine?.state, 'archived');
    assert.equal(archivedRoutine?.verdict, 'digest');
    const archivedSuperseded = await store.getInboxItem('legacy-superseded-0');
    assert.equal(archivedSuperseded?.state, 'archived');
    assert.equal(archivedSuperseded?.triageReason, 'v2_backfill:superseded_turn');

    // In-flight claimed row was NOT modified.
    const claimed = await store.getInboxItem('legacy-claimed-inflight');
    assert.equal(claimed?.state, 'open');
    assert.equal(claimed?.replyRequestId, 'req-inflight-lock-1');
    assert.equal(claimed?.verdict, undefined);

    // Lossless archive check: all archived entries are preserved and marked seen.
    const digests = await store.listDigestEntries({ ownerId, captainId, limit: 200 });
    assert.equal(digests.length, 113, '100 routine + 1 latest routine + 12 superseded archived');
    assert.ok(digests.every((d) => d.seen === true && d.needsLook === false));

    // Only the 2 genuine decisions match SQL verdict='decision' + isActionableOpenDecision.
    const openDecisions = await store.listInboxItems({
      ownerId,
      captainId,
      state: 'open',
      verdict: 'decision',
      limit: 200,
    });
    assert.deepEqual(openDecisions.map((i) => i.id).sort(), [
      'legacy-real-decision-1',
      'legacy-real-decision-2',
    ]);
    assert.equal(openDecisions.every(isActionableOpenDecision), true);
  } finally {
    await store.close();
  }

  // Keep session B actively waiting for the legacy approval gate so startup reconciliation preserves it.
  adapter.setWaitingApproval(leadB.id, {
    key: 'prod-index-cutover',
    title: '生产库索引切换',
    description: '高风险操作：请确认是否执行生产库索引切换？',
    choices: ['accept', 'decline'],
  });

  // Boot fresh Hub over the migrated DB and verify ALL endpoints + badge count strictly agree (2, not 99+ / 117!).
  const hub2 = await startCaptainV2Hub({ dir, adapter, pglite });
  try {
    const [statusRes, bootRes, projRes, inboxRes] = await Promise.all([
      hub2.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/status',
        headers: hub2.adminHeaders,
      }),
      hub2.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
        headers: hub2.adminHeaders,
      }),
      hub2.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/projection?captainId=${captainId}`,
        headers: hub2.adminHeaders,
      }),
      hub2.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/inbox?captainId=${captainId}&state=open`,
        headers: hub2.adminHeaders,
      }),
    ]);

    assert.equal(statusRes.statusCode, 200);
    assert.equal(bootRes.statusCode, 200);
    assert.equal(projRes.statusCode, 200);
    assert.equal(inboxRes.statusCode, 200);

    const status = statusRes.json<CaptainStatusResponse>();
    const boot = bootRes.json<CaptainBootstrapResponse>();
    const proj = projRes.json<CaptainProjectionResponse>();
    const inbox = inboxRes.json<{ items: Array<{ id: string }> }>();

    assert.equal(status.pendingCount, 2, `${backend}: status.pendingCount must converge to 2`);
    assert.equal(
      boot.decisions.length,
      2,
      `${backend}: bootstrap badge decisions must converge to 2`,
    );
    assert.equal(
      boot.digest.unseenCount,
      0,
      `${backend}: migrated history must not trigger unread dot`,
    );
    assert.equal(
      proj.pendingItems.length,
      2,
      `${backend}: projection pendingItems must converge to 2`,
    );
    assert.equal(inbox.items.length, 2, `${backend}: inbox?state=open must converge to 2`);
    assert.deepEqual(boot.decisions.map((d) => d.id).sort(), [
      'legacy-real-decision-1',
      'legacy-real-decision-2',
    ]);
    assert.equal(wsId.length > 0, true);
  } finally {
    await hub2.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain v2 legacy 100+ untriaged inbox backfill converges badge and status symmetrically (SQLite)', async () => {
  await runLegacyBackfillSymmetrySuite('sqlite');
});

test('Captain v2 legacy 100+ untriaged inbox backfill converges badge and status symmetrically (PostgreSQL / PGlite)', async () => {
  await runLegacyBackfillSymmetrySuite('postgres');
});

test('Captain v2 legacy backfill honors batchSize/maxBatches bounds and resumes idempotently (SQLite + PGlite)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-backfill-bounds-'));
  mkdirSync(join(dir, 'plugins', 'captain'), { recursive: true });
  const sqliteStore = new SqliteCaptainStore(dir);
  const pglite = new PGlite();
  await pglite.waitReady;
  const pgStore = new PostgresCaptainStore(createPgliteContext(pglite));
  await pgStore.init();

  try {
    // Seed 10 untriaged open items AFTER store init so we can explicitly test bounded batching.
    for (let i = 0; i < 10; i += 1) {
      const payload = {
        id: `bounded-${i}`,
        captainId: 'cap-b',
        ownerId: 'admin',
        matterId: 'm-b',
        matterTitle: '分页事项',
        sessionId: `codex.sb-${i}`,
        sourceTurnId: `t-b-${i}`,
        bucket: 'review' as const,
        priority: 'normal' as const,
        summary: `已完成子任务 ${i}，测试通过。`,
      };
      sqliteStore.createInboxItem(payload);
      await pgStore.createInboxItem(payload);
    }

    const sPass1 = sqliteStore.backfillLegacyUntriagedInbox({ batchSize: 3, maxBatches: 2 });
    assert.equal(sPass1.scanned, 6);
    assert.equal(sPass1.archivedToDigest, 6);
    assert.equal(sPass1.hasMore, true);
    const sPass2 = sqliteStore.backfillLegacyUntriagedInbox({ batchSize: 3, maxBatches: 2 });
    assert.equal(sPass2.scanned, 4);
    assert.equal(sPass2.archivedToDigest, 4);
    assert.equal(sPass2.hasMore, false);

    const pPass1 = await pgStore.backfillLegacyUntriagedInbox({ batchSize: 3, maxBatches: 2 });
    assert.equal(pPass1.scanned, 6);
    assert.equal(pPass1.archivedToDigest, 6);
    assert.equal(pPass1.hasMore, true);
    const pPass2 = await pgStore.backfillLegacyUntriagedInbox({ batchSize: 3, maxBatches: 2 });
    assert.equal(pPass2.scanned, 4);
    assert.equal(pPass2.archivedToDigest, 4);
    assert.equal(pPass2.hasMore, false);
  } finally {
    sqliteStore.close();
    pgStore.close();
    await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
});

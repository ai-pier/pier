import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  QueryClient,
  QueryObserver,
} from '../packages/sdk/node_modules/@tanstack/query-core/build/modern/index.js';
import { PGlite } from '@electric-sql/pglite';
import { chromium } from 'playwright';
import {
  type CatalogPatchEvent,
  type NativeSession,
  type Session,
  type SessionList,
  type WorkspacePermissionDefaultChangedEvent,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createPierLifecycle } from '../packages/sdk/src/lifecycle.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { WorkspacePermissionSettingsStore } from '../apps/daemon/src/permission-defaults.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createMemoryHubEventBus } from '../apps/daemon/src/storage/event-bus.ts';
import { postgresTables } from '../apps/daemon/src/storage/postgres-schema.ts';
import { PostgresWorkspacePermissionSettings } from '../apps/daemon/src/storage/postgres-workspace-permissions.ts';
import { asEventStorage } from '../apps/daemon/src/storage/sqlite.ts';
import {
  attachRequestCounter,
  createMutableWave8Adapter,
  waitUntil,
} from './fixtures/wave8-ui/helpers.ts';

const webDist = resolve('apps/web/dist');

test('C3 local JSON & PG atomic permission-default revision, admin-only SSE, and non-disruption of catalog floor', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-w8-perm-rev-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Local JSON atomic monotonic revision; same-value write does not bump revision; schema preserved
  const localStore = new WorkspacePermissionSettingsStore(root);
  assert.deepEqual(await localStore.getDefaultDispatchPermissionState(), {
    mode: undefined,
    revision: 0,
  });
  const firstSet = await localStore.setDefaultDispatchPermissionModeWithRevision('auto');
  assert.deepEqual(firstSet, {
    mode: 'auto',
    revision: 1,
    changed: true,
  });
  const sameSet = await localStore.setDefaultDispatchPermissionModeWithRevision('auto');
  assert.deepEqual(sameSet, {
    mode: 'auto',
    revision: 1,
    changed: false,
  });
  assert.deepEqual(JSON.parse(await readFile(join(root, 'workspace-settings.json'), 'utf8')), {
    version: 1,
    defaultDispatchPermissionMode: 'auto',
  });
  const reloadedLocal = new WorkspacePermissionSettingsStore(root);
  assert.deepEqual(await reloadedLocal.getDefaultDispatchPermissionState(), {
    mode: 'auto',
    revision: 1,
  });
  const clearSet = await reloadedLocal.setDefaultDispatchPermissionModeWithRevision(null);
  assert.deepEqual(clearSet, {
    mode: undefined,
    revision: 2,
    changed: true,
  });
  const sameClear = await reloadedLocal.setDefaultDispatchPermissionModeWithRevision(null);
  assert.deepEqual(sameClear, {
    mode: undefined,
    revision: 2,
    changed: false,
  });

  // 2. PostgreSQL (PGlite) atomic value + monotonic revision
  const db = new PGlite();
  t.after(() => db.close());
  await db.waitReady;
  await db.exec('CREATE SCHEMA IF NOT EXISTS w8perm');
  await db.exec(
    'CREATE TABLE IF NOT EXISTS w8perm.pier_journal_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  );
  const pgStore = new PostgresWorkspacePermissionSettings(
    {
      query: async <T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) => {
        const res = await db.query<T>(sql, params ? [...params] : undefined);
        return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
      },
    },
    postgresTables('w8perm'),
  );
  assert.deepEqual(await pgStore.getDefaultDispatchPermissionState(), {
    mode: undefined,
    revision: 0,
  });
  assert.deepEqual(await pgStore.setDefaultDispatchPermissionModeWithRevision('ask'), {
    mode: 'ask',
    revision: 1,
    changed: true,
  });
  assert.deepEqual(await pgStore.setDefaultDispatchPermissionModeWithRevision('ask'), {
    mode: 'ask',
    revision: 1,
    changed: false,
  });
  assert.deepEqual(await pgStore.setDefaultDispatchPermissionModeWithRevision(null), {
    mode: undefined,
    revision: 2,
    changed: true,
  });

  // 2b. P1-16: Cold-upgrade symmetry (pre-existing non-unset mode with NO revision row yet)
  // Both local JSON and PG must read revision=1, keep revision=1 on no-op write, and advance 1->2 on first change.
  const coldLocalDir = join(root, 'cold-local');
  mkdirSync(coldLocalDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(coldLocalDir, 'workspace-settings.json'),
    JSON.stringify({ version: 1, defaultDispatchPermissionMode: 'auto' }) + '\n',
  );
  const coldLocal = new WorkspacePermissionSettingsStore(coldLocalDir);

  await db.exec('CREATE SCHEMA IF NOT EXISTS w8perm_cold');
  await db.exec(
    'CREATE TABLE IF NOT EXISTS w8perm_cold.pier_journal_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  );
  await db.query(
    `INSERT INTO w8perm_cold.pier_journal_settings (key, value)
     VALUES ('workspace:default-dispatch-permission-mode', 'auto')`,
  );
  const coldPg = new PostgresWorkspacePermissionSettings(
    {
      query: async <T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) => {
        const res = await db.query<T>(sql, params ? [...params] : undefined);
        return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
      },
    },
    postgresTables('w8perm_cold'),
  );

  for (const [label, store] of [
    ['local', coldLocal],
    ['postgres', coldPg],
  ] as const) {
    assert.deepEqual(
      await store.getDefaultDispatchPermissionState(),
      { mode: 'auto', revision: 1 },
      `${label}: cold upgrade reads existing mode at revision 1`,
    );
    assert.deepEqual(
      await store.setDefaultDispatchPermissionModeWithRevision('auto'),
      { mode: 'auto', revision: 1, changed: false },
      `${label}: cold upgrade no-op write preserves revision 1`,
    );
    assert.deepEqual(
      await store.setDefaultDispatchPermissionModeWithRevision('ask'),
      { mode: 'ask', revision: 2, changed: true },
      `${label}: cold upgrade first change must advance revision 1 -> 2`,
    );
  }

  // Cold upgrade where first write clears 'auto' -> unset must also advance revision 1 -> 2 on PG.
  await db.exec('CREATE SCHEMA IF NOT EXISTS w8perm_cold_clear');
  await db.exec(
    'CREATE TABLE IF NOT EXISTS w8perm_cold_clear.pier_journal_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  );
  await db.query(
    `INSERT INTO w8perm_cold_clear.pier_journal_settings (key, value)
     VALUES ('workspace:default-dispatch-permission-mode', 'auto')`,
  );
  const coldPgClear = new PostgresWorkspacePermissionSettings(
    {
      query: async <T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) => {
        const res = await db.query<T>(sql, params ? [...params] : undefined);
        return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
      },
    },
    postgresTables('w8perm_cold_clear'),
  );
  assert.deepEqual(await coldPgClear.setDefaultDispatchPermissionModeWithRevision(null), {
    mode: undefined,
    revision: 2,
    changed: true,
  });

  // 3. Daemon HTTP & SSE: admin-only event + ready revision; non-admin & share receive 0 leaks; catalog_log_floor unchanged
  const srvDir = join(root, 'srv');
  mkdirSync(srvDir, { recursive: true, mode: 0o700 });
  const now = new Date(Date.UTC(2026, 11, 20, 9, 0, 0)).toISOString();
  const s1: NativeSession = {
    nativeId: 'perm-s1',
    title: 'Permission Floor Test',
    cwd: srvDir,
    updatedAt: now,
    activity: { state: 'idle' },
  };
  const { adapter } = createMutableWave8Adapter([
    {
      session: s1,
      messages: [{ id: 'u1', turnId: 't1', role: 'user', text: 'hello', at: now }],
      turns: [{ id: 't1', status: 'completed' }],
    },
  ]);
  const journal = new SendJournal(srvDir);
  const events = asEventStorage(new EventStore(srvDir));
  const eventBus = createMemoryHubEventBus();
  await eventBus.init();
  t.after(() => eventBus.close());
  const server = buildServer({
    service: new PierService([{ adapter, source: 'local' }], () => true),
    journal,
    events,
    eventBus,
    policy: {
      resolvePrincipal(req) {
        if (req.headers.authorization === 'Bearer non-admin-bob') {
          return { id: 'bob', role: 'user' as const };
        }
        return undefined;
      },
    },
  });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => server.close());

  const admin = new PierClient({ baseUrl, token: journal.token });
  const nonAdmin = new PierClient({ baseUrl, token: 'non-admin-bob' });
  const beforeCatalog = await admin.list();
  const beforeCatalogRev = beforeCatalog.catalog?.revision ?? 0;

  let adminReadyPermRev: number | undefined;
  let nonAdminReadyPermRev: number | undefined;
  const adminPermEvents: WorkspacePermissionDefaultChangedEvent[] = [];
  const nonAdminPermEvents: WorkspacePermissionDefaultChangedEvent[] = [];

  const stopAdmin = admin.subscribe(() => {}, {
    onReady: (_c, _r, meta) => {
      adminReadyPermRev = meta?.permissionDefaultRevision;
    },
    onPermissionDefaultChanged: (ev) => adminPermEvents.push(ev),
  });
  const stopNonAdmin = nonAdmin.subscribe(() => {}, {
    onReady: (_c, _r, meta) => {
      nonAdminReadyPermRev = meta?.permissionDefaultRevision;
    },
    onPermissionDefaultChanged: (ev) => nonAdminPermEvents.push(ev),
  });
  t.after(() => {
    stopAdmin();
    stopNonAdmin();
  });

  await waitUntil(() => adminReadyPermRev !== undefined, 5_000, 20, 'admin SSE ready');
  assert.equal(adminReadyPermRev, 0);
  assert.equal(nonAdminReadyPermRev, undefined, 'non-admin ready frame must not expose revision');

  const putSnap = await admin.setWorkspacePermissionDefaultSnapshot('ask');
  assert.deepEqual(putSnap, { defaultDispatchPermissionMode: 'ask', revision: 1 });
  await waitUntil(() => adminPermEvents.length === 1, 5_000, 20, 'admin permission SSE event');
  assert.equal(adminPermEvents[0]?.defaultDispatchPermissionMode, 'ask');
  assert.equal(adminPermEvents[0]?.revision, 1);

  // Same-value PUT must not emit SSE or bump revision
  const sameSnap = await admin.setWorkspacePermissionDefaultSnapshot('ask');
  assert.deepEqual(sameSnap, { defaultDispatchPermissionMode: 'ask', revision: 1 });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(adminPermEvents.length, 1, 'same-value PUT must not emit duplicate SSE event');
  assert.equal(
    nonAdminPermEvents.length,
    0,
    'non-admin must never receive workspace.permission-default.changed',
  );

  // Catalog revision / catalog_log_floor must NOT be bumped by permission-default PUT
  const afterCatalog = await admin.list();
  assert.equal(
    afterCatalog.catalog?.revision ?? 0,
    beforeCatalogRev,
    'PUT /api/workspace/permission-default must not bump directory_revision / catalog_log_floor',
  );
});

test('C2 1,000+ catalog mutations achieve >=99% catalog.patch direct hit rate, 0 redundant catalog events, and clean listDelta pagination', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-w8-catalog-patch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nowMs = Date.UTC(2026, 11, 20, 10, 0, 0);
  const initialSessions = Array.from({ length: 12 }, (_, idx) => {
    const id = `cat-s-${idx + 1}`;
    const at = new Date(nowMs + idx * 1_000).toISOString();
    return {
      session: {
        nativeId: id,
        title: `Catalog Session ${idx + 1}`,
        cwd: root,
        updatedAt: at,
        activity: { state: 'idle' as const },
      },
      messages: [{ id: `u-${id}`, turnId: 't1', role: 'user' as const, text: 'hi', at }],
      turns: [{ id: 't1', status: 'completed' as const }],
    };
  });

  const mutable = createMutableWave8Adapter(initialSessions);
  const journal = new SendJournal(root);
  const events = asEventStorage(new EventStore(root));
  const eventBus = createMemoryHubEventBus();
  await eventBus.init();
  t.after(() => eventBus.close());
  const server = buildServer({
    service: new PierService([{ adapter: mutable.adapter, source: 'local' }], () => true),
    journal,
    events,
    eventBus,
  });
  const counter = attachRequestCounter(server);
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => server.close());

  const client = new PierClient({ baseUrl, token: journal.token });
  const cache = new QueryClient();
  const lifecycle = createPierLifecycle(client, cache, {
    scope: 'wave8-c2',
    batchMs: 25,
    catalogBatchMs: 25,
  });

  let patchEvents = 0;
  let redundantCatalogFrames = 0;
  let lastPatchRevision = 0;
  let readyReceived = false;

  const stopWire = client.subscribe(() => {}, {
    onReady: () => {
      readyReceived = true;
    },
    onCatalogPatch: (patch: CatalogPatchEvent) => {
      patchEvents += 1;
      lastPatchRevision = Math.max(lastPatchRevision, patch.revision);
    },
    onCatalog: (revision: number) => {
      if (revision <= lastPatchRevision) redundantCatalogFrames += 1;
    },
  });
  t.after(() => stopWire());

  const catalogBefore = await cache.fetchQuery(lifecycle.catalogOptions());
  const catalogObs = new QueryObserver(cache, lifecycle.catalogOptions());
  const unsubCatalogObs = catalogObs.subscribe(() => {});
  t.after(() => unsubCatalogObs());
  const stopWatch = lifecycle.watch();
  t.after(() => stopWatch());
  await waitUntil(() => readyReceived, 5_000, 20, 'SSE ready');
  const fullGetsAfterBoot = counter.count('GET', '/api/sessions');
  assert.equal(fullGetsAfterBoot, 1, 'initial boot should fetch GET /api/sessions once');

  const TOTAL_MUTATIONS = 1_000;
  const baseByNativeId = new Map<string, Session>(
    catalogBefore.sessions.map((s: Session) => [s.nativeId, s]),
  );
  const firstId = catalogBefore.sessions[0]!.id;

  for (let i = 1; i <= TOTAL_MUTATIONS; i += 1) {
    const idx = ((i - 1) % 12) + 1;
    const nativeId = `cat-s-${idx}`;
    const updatedAt = new Date(nowMs + 100_000 + i * 100).toISOString();
    mutable.updateTitle(nativeId, `Catalog Session ${idx} · rev ${i}`, updatedAt);
    const baseSession = baseByNativeId.get(nativeId)!;
    await events.upsertCatalogSession({
      ...baseSession,
      title: `Catalog Session ${idx} · rev ${i}`,
      updatedAt,
    });
    if (i % 20 === 0) {
      await events.publishHints(new Map([[firstId, 'session']]));
      await eventBus.publish({
        type: 'session.read_cursors.updated',
        principalId: 'admin',
        cursors: { [firstId]: updatedAt },
      });
    }
    if (i % 25 === 0) {
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  const targetRevision = await events.directoryRevision();
  await waitUntil(
    () => {
      const cur = cache.getQueryData<SessionList>(lifecycle.keys.catalog);
      return (cur?.catalog?.revision ?? 0) >= targetRevision;
    },
    15_000,
    25,
    `catalog cache to reach revision ${targetRevision}`,
  );

  const extraFullGets = counter.count('GET', '/api/sessions') - fullGetsAfterBoot;
  const deltaGets = counter.count('GET', '/api/sessions?delta');
  const directHitRate = (TOTAL_MUTATIONS - extraFullGets) / TOTAL_MUTATIONS;

  console.log(
    `[perf] wave8-catalog-patch: mutations=${TOTAL_MUTATIONS} patchFrames=${patchEvents} ` +
      `redundantCatalog=${redundantCatalogFrames} extraFullGets=${extraFullGets} deltaGets=${deltaGets} ` +
      `hitRate=${(directHitRate * 100).toFixed(2)}%`,
  );

  assert.equal(redundantCatalogFrames, 0, 'covered catalog.patch must not emit redundant catalog');
  assert.equal(
    extraFullGets,
    0,
    'steady-state catalog mutations + session.updated must trigger 0 full GET /api/sessions',
  );
  assert.ok(
    directHitRate >= 0.99,
    `expected catalog.patch direct hit rate >= 99%, got ${(directHitRate * 100).toFixed(2)}%`,
  );

  // Verify delta endpoint succeeds cleanly over a recent revision window without full snapshot fallback
  const page1 = await client.listDelta(Math.max(0, targetRevision - 200));
  assert.equal(page1.mode, 'delta', 'listDelta should return delta mode when log retains history');
  assert.equal(page1.revision, targetRevision);
});

test(
  'C1/C3/C4/C5 real Chromium multi-tab 0 permission-default/devices/read-cursors storm & rapid A->B->C switch <50ms with 0 stale flash',
  { timeout: 120_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-w8-web-catalog-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const nowMs = Date.UTC(2026, 11, 20, 11, 0, 0);
    const sessions = [
      {
        session: {
          nativeId: 'switch-a',
          title: 'Session Alpha Slow',
          cwd: root,
          updatedAt: new Date(nowMs + 30_000).toISOString(),
          activity: { state: 'idle' as const },
        },
        messages: [
          {
            id: 'a-u1',
            turnId: 't-a',
            role: 'user' as const,
            text: 'ALPHA_PROMPT_ONLY',
            at: new Date(nowMs + 30_000).toISOString(),
          },
          {
            id: 'a-a1',
            turnId: 't-a',
            role: 'assistant' as const,
            text: 'ALPHA_UNIQUE_BODY_NEVER_FLASH_IN_C',
            at: new Date(nowMs + 31_000).toISOString(),
          },
        ],
        turns: [{ id: 't-a', status: 'completed' as const }],
        readDelayMs: 320,
      },
      {
        session: {
          nativeId: 'switch-b',
          title: 'Session Beta Fast',
          cwd: root,
          updatedAt: new Date(nowMs + 20_000).toISOString(),
          activity: { state: 'idle' as const },
        },
        messages: [
          {
            id: 'b-u1',
            turnId: 't-b',
            role: 'user' as const,
            text: 'BETA_PROMPT_ONLY',
            at: new Date(nowMs + 20_000).toISOString(),
          },
          {
            id: 'b-a1',
            turnId: 't-b',
            role: 'assistant' as const,
            text: 'BETA_UNIQUE_BODY',
            at: new Date(nowMs + 21_000).toISOString(),
          },
        ],
        turns: [{ id: 't-b', status: 'completed' as const }],
      },
      {
        session: {
          nativeId: 'switch-c',
          title: 'Session Gamma Fast',
          cwd: root,
          updatedAt: new Date(nowMs + 10_000).toISOString(),
          activity: { state: 'idle' as const },
        },
        messages: [
          {
            id: 'c-u1',
            turnId: 't-c',
            role: 'user' as const,
            text: 'GAMMA_PROMPT_ONLY',
            at: new Date(nowMs + 10_000).toISOString(),
          },
          {
            id: 'c-a1',
            turnId: 't-c',
            role: 'assistant' as const,
            text: 'GAMMA_UNIQUE_BODY_TARGET',
            at: new Date(nowMs + 11_000).toISOString(),
          },
        ],
        turns: [{ id: 't-c', status: 'completed' as const }],
      },
    ];

    const mutable = createMutableWave8Adapter(sessions);
    const journal = new SendJournal(root);
    const events = asEventStorage(new EventStore(root));
    const eventBus = createMemoryHubEventBus();
    await eventBus.init();
    t.after(() => eventBus.close());
    const devicesStore = new DevicesStore(root, 'Wave8 Hub');
    const hub = new DeviceHub(devicesStore);
    const providers = new ProviderStore(root, {});
    const server = buildServer({
      service: new PierService([{ adapter: mutable.adapter, source: 'local' }], () => true),
      journal,
      events,
      eventBus,
      hub,
      providers,
      webRoot: webDist,
      policy: {
        resolvePrincipal(req) {
          if (req.headers.authorization === 'Bearer bob-user') {
            return { id: 'bob', role: 'user' as const };
          }
          return undefined;
        },
      },
    });
    const counter = attachRequestCounter(server, (auth) =>
      auth === 'Bearer bob-user' ? 'user' : 'admin',
    );
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => server.close());

    const adminClient = new PierClient({ baseUrl, token: journal.token });
    const initialList = await adminClient.list();
    const sessionB = initialList.sessions.find((s) => s.id.endsWith('switch-b'))!;
    const sessionCId = initialList.sessions.find((s) => s.id.endsWith('switch-c'))!.id;

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(() => browser.close());

    const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    t.after(() => adminCtx.close());
    const tab1 = await adminCtx.newPage();
    const tab2 = await adminCtx.newPage();
    const pageErrors: string[] = [];
    tab1.on('pageerror', (e) => pageErrors.push(e.message));
    tab2.on('pageerror', (e) => pageErrors.push(e.message));

    const adminUrl = `${baseUrl}/#token=${encodeURIComponent(journal.token)}`;
    await Promise.all([tab1.goto(adminUrl), tab2.goto(adminUrl)]);
    await Promise.all([
      tab1.getByTestId('session-row').first().waitFor({ timeout: 20_000 }),
      tab2.getByTestId('session-row').first().waitFor({ timeout: 20_000 }),
    ]);

    const userCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    t.after(() => userCtx.close());
    const userPage = await userCtx.newPage();
    await userPage.goto(`${baseUrl}/#token=${encodeURIComponent('bob-user')}`);
    await userPage.locator('.sidebar').first().waitFor({ timeout: 20_000 });
    await tab1.waitForTimeout(300);

    assert.equal(
      counter.countByActor('user', 'GET', '/api/workspace/permission-default'),
      0,
      'non-admin user must trigger 0 GET /api/workspace/permission-default',
    );

    counter.reset();

    // Drive 1,000 catalog/session mutations + focus/online/visibility events + same-value PUT
    for (let i = 1; i <= 1_000; i += 1) {
      const updatedAt = new Date(nowMs + 500_000 + i * 100).toISOString();
      mutable.updateTitle('switch-b', `Session Beta Fast · #${i}`, updatedAt);
      await events.upsertCatalogSession({
        ...sessionB,
        title: `Session Beta Fast · #${i}`,
        updatedAt,
      });
      if (i % 100 === 0) {
        await Promise.all([
          tab1.evaluate(() => {
            window.dispatchEvent(new Event('focus'));
            window.dispatchEvent(new Event('online'));
            document.dispatchEvent(new Event('visibilitychange'));
          }),
          tab2.evaluate(() => {
            window.dispatchEvent(new Event('focus'));
            window.dispatchEvent(new Event('online'));
          }),
        ]);
      }
    }
    await adminClient.setWorkspacePermissionDefaultSnapshot('unset');
    await tab1.waitForTimeout(450);

    const extraPermGets = counter.count('GET', '/api/workspace/permission-default');
    const extraDeviceGets = counter.count('GET', '/api/devices');
    const extraReadCursorGets = counter.count('GET', '/api/sessions/read-cursors');
    assert.equal(
      extraPermGets,
      0,
      `1,000 catalog mutations + focus/online must trigger 0 extra GET /api/workspace/permission-default (got ${extraPermGets})`,
    );
    assert.equal(
      extraDeviceGets,
      0,
      `unchanged device inventory must trigger 0 extra GET /api/devices (got ${extraDeviceGets})`,
    );
    assert.equal(
      extraReadCursorGets,
      0,
      `catalog mutations must trigger 0 extra GET /api/sessions/read-cursors (got ${extraReadCursorGets})`,
    );

    // Real permission-default PUT updates both admin tabs via SSE / BroadcastChannel with 0 extra GET!
    await adminClient.setWorkspacePermissionDefaultSnapshot('ask');
    await tab1.waitForTimeout(300);
    assert.equal(
      counter.count('GET', '/api/workspace/permission-default'),
      0,
      'real PUT synced via SSE event must trigger 0 extra GET /api/workspace/permission-default',
    );

    // C5: Bring tab1 to the foreground (tab2 was opened after tab1 in the same context)
    // so rAF runs at full 60Hz rather than Chromium's 1Hz background-tab throttle.
    await tab1.bringToFront();

    // C5: Rapid session switch A (slow 320ms) -> B -> C (40ms apart), assert 0 stale A flash frames!
    await tab1.evaluate((targetId) => {
      const seenAfterC: string[] = [];
      let reachedC = false;
      const tick = () => {
        const main = document.querySelector<HTMLElement>('main[data-thread-session-id]');
        const sid = main?.dataset.threadSessionId ?? '';
        const text = main?.textContent ?? '';
        if (sid === targetId) reachedC = true;
        if (reachedC && text.includes('ALPHA_UNIQUE_BODY_NEVER_FLASH_IN_C')) {
          seenAfterC.push(`stale-alpha-flash-on-${sid}`);
        }
        if ((window as unknown as { __w8MonitorActive?: boolean }).__w8MonitorActive) {
          requestAnimationFrame(tick);
        }
      };
      (window as unknown as { __w8MonitorActive: boolean }).__w8MonitorActive = true;
      (window as unknown as { __w8StaleFlashes: string[] }).__w8StaleFlashes = seenAfterC;
      requestAnimationFrame(tick);
    }, sessionCId);

    const rowA = tab1.getByTestId('session-row').filter({ hasText: 'Session Alpha Slow' });
    const rowB = tab1.getByTestId('session-row').filter({ hasText: 'Session Beta Fast' });
    const rowC = tab1.getByTestId('session-row').filter({ hasText: 'Session Gamma Fast' });
    await rowA.click();
    await tab1.waitForTimeout(40);
    await rowB.click();
    await tab1.waitForTimeout(40);
    await rowC.click();

    await tab1.getByText('GAMMA_UNIQUE_BODY_TARGET').waitFor({ timeout: 10_000 });
    await tab1.waitForTimeout(450);

    const staleFlashes = await tab1.evaluate(() => {
      (window as unknown as { __w8MonitorActive: boolean }).__w8MonitorActive = false;
      return (window as unknown as { __w8StaleFlashes: string[] }).__w8StaleFlashes;
    });
    assert.deepEqual(staleFlashes, [], 'slow Session A response must never flash inside Session C');
    await tab1.getByText('GAMMA_UNIQUE_BODY_TARGET').waitFor();

    // Measure cached hot switch B <-> C click-to-first-frame latency (< 50ms p95)
    await rowB.click();
    await tab1.getByText('BETA_UNIQUE_BODY').waitFor({ timeout: 5_000 });
    const hotLatencies: number[] = [];
    for (let round = 0; round < 6; round += 1) {
      const expectedText = round % 2 === 0 ? 'GAMMA_UNIQUE_BODY_TARGET' : 'BETA_UNIQUE_BODY';
      const elapsed = await tab1.evaluate(
        async ({ text, selectorText }) => {
          const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="session-row"]')];
          const btn = rows.find((el) => el.textContent?.includes(selectorText));
          if (!btn) throw new Error('Missing row ' + selectorText);
          const t0 = performance.now();
          btn.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }),
          );
          btn.click();
          const deadline = t0 + 2_000;
          while (performance.now() < deadline) {
            await new Promise((r) => requestAnimationFrame(r));
            if (
              document.querySelector('main[data-thread-session-id]')?.textContent?.includes(text)
            ) {
              return performance.now() - t0;
            }
          }
          return 9_999;
        },
        {
          text: expectedText,
          selectorText: round % 2 === 0 ? 'Session Gamma Fast' : 'Session Beta Fast',
        },
      );
      hotLatencies.push(elapsed);
    }
    const sortedLatencies = [...hotLatencies].sort((a, b) => a - b);
    const p95SwitchMs = sortedLatencies[Math.floor(sortedLatencies.length * 0.95)] ?? 0;
    console.log(
      `[perf] wave8-switch: hotSwitchSamplesMs=${hotLatencies.map((v) => v.toFixed(1)).join(',')} p95=${p95SwitchMs.toFixed(1)}ms staleFlashes=${staleFlashes.length}`,
    );
    assert.ok(
      p95SwitchMs < 50,
      `expected cached session switch click-to-first-frame p95 < 50ms, got ${p95SwitchMs.toFixed(1)}ms`,
    );
    assert.deepEqual(pageErrors, [], 'expected 0 page errors');
  },
);

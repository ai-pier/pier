import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  canAdvanceInputBindingState,
  deduplicateProjectedUserInputs,
  projectInputBindingsOntoMessages,
  type Detail,
  type InputBinding,
  type Message,
  type ReplyImage,
} from '../packages/core/src/index.ts';
import { selectConversation } from '../packages/core/src/agent-view.ts';
import { projectLiveTranscript } from '../packages/core/src/live.ts';
import { PierService, runtimeSourcePrefix } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { runMessagePreflight } from '../apps/daemon/src/input-delivery/preflight.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  controlledAssetsRoot,
  PostgresInputBindingStore,
  startInputBindingMaintenanceScheduler,
  type DaemonInputBindingStore,
} from '../apps/daemon/src/storage/input-binding/index.ts';
import type { PgRunner } from '../apps/daemon/src/storage/postgres.ts';
import type { SqlExecutor } from '../apps/daemon/src/storage/types.ts';
import {
  POSTGRES_MIGRATIONS,
  postgresTables,
  runPostgresMigrations,
} from '../apps/daemon/src/storage/postgres-schema.ts';
import {
  captureSubmissionBaseline,
  LocalPreviewUrlPool,
  projectSubmissions,
  releaseSubmissionBaseline,
  type SubmissionInputEntry,
  type SubmissionLifecycleStage,
} from '../apps/web/src/submission/index.ts';
import { createSolidPng } from './fixtures/wave8-send/images.ts';
import { createWave8SendAdapter } from './fixtures/wave8-send/adapter.ts';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function createPgliteRunner(): Promise<{ runner: PgRunner; close(): Promise<void> }> {
  const db = new PGlite();
  await db.waitReady;
  const runner: PgRunner = {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await db.query<TRow>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>) {
      return db.transaction(async (tx) =>
        fn({
          async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) {
            const res = await tx.query<TRow>(sql, params ? [...params] : undefined);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        }),
      );
    },
    async withAdvisoryLock<T>(_key: string, fn: () => Promise<T>) {
      return { acquired: true as const, value: await fn() };
    },
    async ping() {
      return true;
    },
    async close() {
      await db.close();
    },
  };
  return {
    runner,
    async close() {
      await db.close();
    },
  };
}

test('W8-O1: Core InputBinding monotonic transitions, atomic provisional dedupe, and authorized vs share agent-view', () => {
  // Monotonic transitions never regress bound/nativeReady, while unconfirmed can promote to bound.
  assert.equal(canAdvanceInputBindingState('staged', 'submitted'), true);
  assert.equal(canAdvanceInputBindingState('submitted', 'accepted'), true);
  assert.equal(canAdvanceInputBindingState('accepted', 'bound'), true);
  assert.equal(canAdvanceInputBindingState('bound', 'nativeReady'), true);
  assert.equal(canAdvanceInputBindingState('bound', 'accepted'), false);
  assert.equal(canAdvanceInputBindingState('nativeReady', 'bound'), false);
  assert.equal(canAdvanceInputBindingState('unconfirmed', 'bound'), true);
  assert.equal(canAdvanceInputBindingState('bound', 'failed'), false);

  const asset1 = '1'.repeat(64);
  const asset2 = '2'.repeat(64);
  const asset3 = '3'.repeat(64);
  const now = new Date().toISOString();

  const provenBinding: InputBinding = {
    workspaceId: 'local',
    source: 'codex',
    sessionId: 'codex.s1',
    nativeSessionId: 's1',
    operationId: 'op-multi',
    ordinal: 0,
    clientMessageId: 'op-multi',
    nativeGroupId: 'ng-multi',
    nativeTurnId: 'turn-2',
    assets: [
      {
        assetId: asset1,
        ordinal: 0,
        mediaType: 'image/png',
        sha256: asset1,
        byteLength: 100,
        state: 'readable',
      },
      {
        assetId: asset2,
        ordinal: 1,
        mediaType: 'image/png',
        sha256: asset2,
        byteLength: 120,
        state: 'readable',
      },
      {
        assetId: asset3,
        ordinal: 2,
        mediaType: 'image/png',
        sha256: asset3,
        byteLength: 140,
        state: 'readable',
      },
    ],
    proofKind: 'native-echo',
    state: 'bound',
    revision: 2,
    createdAt: now,
    updatedAt: now,
  };

  const unprovenBinding: InputBinding = {
    ...provenBinding,
    operationId: 'op-unproven',
    clientMessageId: 'op-unproven',
    nativeGroupId: 'ng-other',
    proofKind: 'unconfirmed',
    state: 'unconfirmed',
  };

  // Mix of provisional text+3 images and committed native text+3 images + assistant reply + back-to-back duplicate text.
  const rawMessages: Message[] = [
    {
      id: 'p-txt',
      role: 'user',
      provisional: true,
      sourceMessageId: 'op-multi',
      text: 'Inspect 3 shots',
      at: now,
    },
    {
      id: 'p-img-1',
      role: 'user',
      provisional: true,
      sourceMessageId: 'op-multi',
      text: 'a.png',
      presentation: { kind: 'attachment', imageSource: 'input', name: 'a.png', imageKey: asset1 },
    },
    {
      id: 'p-img-2',
      role: 'user',
      provisional: true,
      sourceMessageId: 'op-multi',
      text: 'b.png',
      presentation: { kind: 'attachment', imageSource: 'input', name: 'b.png', imageKey: asset2 },
    },
    {
      id: 'n-txt',
      role: 'user',
      turnId: 'turn-2',
      sourceMessageId: 'ng-multi',
      text: 'Inspect 3 shots',
      at: now,
    },
    {
      id: 'n-img-1',
      role: 'user',
      turnId: 'turn-2',
      sourceMessageId: 'ng-multi',
      text: 'a.png',
      presentation: { kind: 'attachment', imageSource: 'input', name: 'a.png' },
    },
    {
      id: 'n-img-2',
      role: 'user',
      turnId: 'turn-2',
      sourceMessageId: 'ng-multi',
      text: 'b.png',
      presentation: { kind: 'attachment', imageSource: 'input', name: 'b.png' },
    },
    {
      id: 'n-img-3',
      role: 'user',
      turnId: 'turn-2',
      sourceMessageId: 'ng-multi',
      text: 'c.png',
      presentation: { kind: 'attachment', imageSource: 'input', name: 'c.png' },
    },
    { id: 'a-1', role: 'assistant', turnId: 'turn-2', text: 'Looks good!', at: now },
    // Consecutive duplicate-text native input with distinct operationId must NOT be collapsed.
    {
      id: 'n-dup-1',
      role: 'user',
      turnId: 'turn-3',
      sourceMessageId: 'op-dup-1',
      text: 'continue',
      at: now,
    },
    {
      id: 'n-dup-2',
      role: 'user',
      turnId: 'turn-4',
      sourceMessageId: 'op-dup-2',
      text: 'continue',
      at: now,
    },
    // Unproven native message matching unprovenBinding must NOT be rewritten.
    {
      id: 'n-unproven',
      role: 'user',
      turnId: 'turn-5',
      sourceMessageId: 'ng-other',
      text: 'external',
      at: now,
    },
  ];

  const projected = projectInputBindingsOntoMessages(rawMessages, [provenBinding, unprovenBinding]);
  // All provisional rows for op-multi atomically removed.
  assert.equal(
    projected.some((m) => m.provisional),
    false,
  );
  // Committed native text & all 3 attachments stamped with operationId + durable assetId.
  const multiText = projected.find((m) => m.id === 'n-txt');
  assert.equal(multiText?.operationId, 'op-multi');
  assert.equal(multiText?.sourceMessageId, 'op-multi');
  assert.equal(multiText?.nativeGroupId, 'ng-multi');
  const multiImgs = projected.filter((m) => m.id.startsWith('n-img-'));
  assert.deepEqual(
    multiImgs.map((m) =>
      m.presentation?.kind === 'attachment' ? m.presentation.assetId : undefined,
    ),
    [asset1, asset2, asset3],
  );
  // Assistant message untouched.
  assert.equal(projected.find((m) => m.id === 'a-1')?.text, 'Looks good!');
  // Both consecutive duplicate-text inputs preserved.
  assert.equal(projected.filter((m) => m.text === 'continue').length, 2);
  // Unproven binding did NOT forge operationId onto n-unproven.
  assert.equal(projected.find((m) => m.id === 'n-unproven')?.operationId, undefined);

  // Live transcript projection also deduplicates provisional overlays atomically.
  const liveProjected = projectLiveTranscript(
    {
      messages: [
        {
          id: 'p-steer',
          role: 'user',
          provisional: true,
          operationId: 'op-steer',
          text: 'steer now',
        },
        {
          id: 'n-steer',
          role: 'user',
          turnId: 'turn-2',
          operationId: 'op-steer',
          text: 'steer now',
        },
      ],
    },
    [],
  );
  assert.deepEqual(
    liveProjected.messages.map((m) => m.id),
    ['n-steer'],
  );

  // Pure-image provisional replaced atomically by pure-image native.
  const pureImg = deduplicateProjectedUserInputs([
    {
      id: 'p-only',
      role: 'user',
      provisional: true,
      operationId: 'op-img',
      text: 'photo.png',
      presentation: { kind: 'attachment', imageSource: 'input', assetId: asset1, imageKey: asset1 },
    },
    {
      id: 'n-only',
      role: 'user',
      turnId: 'turn-9',
      operationId: 'op-img',
      text: 'photo.png',
      presentation: { kind: 'attachment', imageSource: 'input', assetId: asset1, imageKey: asset1 },
    },
  ]);
  assert.deepEqual(
    pureImg.map((m) => m.id),
    ['n-only'],
  );

  // agent-view selectConversation: authorized caller receives identity fields; share view strips them.
  const detail: Detail = {
    session: {
      id: 'codex.s1',
      nativeId: 's1',
      agent: 'codex',
      title: 'Test',
      cwd: '/tmp',
      updatedAt: now,
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: true,
    messages: projected,
  };
  const authConv = selectConversation(detail, 10, { includeSourceIdentity: true });
  const shareConv = selectConversation(detail, 10);
  const authUser = authConv.exchanges
    .flatMap((e) => e.messages)
    .find((m) => m.text === 'Inspect 3 shots');
  const shareUser = shareConv.exchanges
    .flatMap((e) => e.messages)
    .find((m) => m.text === 'Inspect 3 shots');
  assert.equal(authUser?.operationId, 'op-multi');
  assert.equal(authUser?.sourceMessageId, 'op-multi');
  assert.equal(authUser?.nativeGroupId, 'ng-multi');
  assert.equal(shareUser?.operationId, undefined);
  assert.equal(shareUser?.sourceMessageId, undefined);
  assert.equal(shareUser?.nativeGroupId, undefined);
});

async function verifyInputBindingStoreContract(
  label: string,
  factory: (stateDir: string) => Promise<{
    store: DaemonInputBindingStore;
    reopen(): Promise<DaemonInputBindingStore>;
    close(): Promise<void>;
  }>,
) {
  const stateDir = await mkdtemp(join(tmpdir(), `pier-w8-store-${label}-`));
  const ctx = await factory(stateDir);
  try {
    const png = createSolidPng('red.png', 24, 24, [220, 40, 40]);
    const sha = sha256Hex(png.buffer);
    const sessionId = 'codex.native-42';

    // 1. Register controlled asset + stage binding + out-of-order confirm BEFORE receipt.
    const asset = await ctx.store.registerAsset({
      sessionId,
      source: 'codex',
      nativeSessionId: 'native-42',
      operationId: 'op-1',
      ordinal: 0,
      mediaType: 'image/png',
      sha256: sha,
      bytes: png.buffer,
    });
    assert.match(asset.assetId, /^[a-f0-9]{64}$/);
    assert.equal(asset.state, 'readable');

    const staged = await ctx.store.stage({
      sessionId,
      source: 'codex',
      nativeSessionId: 'native-42',
      operationId: 'op-1',
      clientMessageId: 'op-1',
      assets: [asset],
      baseline: { nativeMessageCount: 2 },
    });
    assert.equal(staged.state, 'submitted');
    assert.equal(staged.revision, 1);

    // Out-of-order: native binding confirms BEFORE receipt arrives.
    const confirmed = await ctx.store.confirmNativeBinding({
      sessionId,
      source: 'codex',
      nativeSessionId: 'native-42',
      operationId: 'op-1',
      nativeGroupId: 'ng-100',
      nativeTurnId: 'turn-10',
      proofKind: 'native-echo',
      state: 'bound',
    });
    assert.equal(confirmed.state, 'bound');
    assert.equal(confirmed.revision, 2);

    // Late receipt arriving after bound MUST NOT regress state back to accepted.
    const afterLateReceipt = await ctx.store.recordReceipt({
      operationId: 'op-1',
      clientMessageId: 'op-1',
      nativeTurnId: 'turn-10',
    });
    assert.equal(afterLateReceipt?.state, 'bound');
    assert.equal(afterLateReceipt?.nativeGroupId, 'ng-100');

    // Stale minRevision guard ignores out-of-order write without bumping revision.
    const staleIgnored = await ctx.store.recordReceipt({
      operationId: 'op-1',
      minRevision: 1,
      nativeTurnId: 'turn-stale',
    });
    assert.equal(staleIgnored?.nativeTurnId, 'turn-10');

    // 2. Unique native_group_id constraint rejects binding same native group to another operation (409).
    await ctx.store.stage({
      sessionId,
      source: 'codex',
      nativeSessionId: 'native-42',
      operationId: 'op-2',
      clientMessageId: 'op-2',
    });
    await assert.rejects(
      async () =>
        ctx.store.confirmNativeBinding({
          sessionId,
          source: 'codex',
          nativeSessionId: 'native-42',
          operationId: 'op-2',
          nativeGroupId: 'ng-100',
          proofKind: 'native-echo',
        }),
      (err: unknown) => (err as { status?: number; code?: string }).status === 409,
    );
    // Rejects re-binding an already bound operation to a different nativeGroupId (409).
    await assert.rejects(
      async () =>
        ctx.store.confirmNativeBinding({
          sessionId,
          source: 'codex',
          nativeSessionId: 'native-42',
          operationId: 'op-1',
          nativeGroupId: 'ng-different',
          proofKind: 'native-echo',
        }),
      (err: unknown) => (err as { status?: number }).status === 409,
    );

    // 3. Legacy alias resolves within TTL and expires cleanly.
    const legacyKey = 'b'.repeat(64);
    await ctx.store.registerLegacyAssetAlias({
      sessionId,
      legacyKey,
      assetId: asset.assetId,
      ttlMs: 60_000,
    });
    const viaAlias = await ctx.store.resolveReadableAsset(sessionId, legacyKey);
    assert.ok(viaAlias);
    assert.equal(sha256Hex(viaAlias), sha);
    await ctx.store.pruneExpiredAliases(Date.now() + 120_000);
    assert.equal(await ctx.store.resolveReadableAsset(sessionId, legacyKey), undefined);

    // 4. Fresh cold instance point lookup by sessionId / operationId restores binding & asset bytes.
    const reopened = await ctx.reopen();
    const restoredBinding = await reopened.getByOperation('op-1');
    assert.equal(restoredBinding?.nativeGroupId, 'ng-100');
    assert.equal(restoredBinding?.state, 'bound');
    assert.equal((await reopened.listBySession(sessionId)).length, 2);
    const restoredBytes = await reopened.resolveReadableAsset(sessionId, asset.assetId);
    assert.ok(restoredBytes);
    assert.equal(sha256Hex(restoredBytes), sha);

    // 5. Security & negative cases: invalid key, corrupted file, symlink, deleted file.
    assert.equal(await reopened.resolveReadableAsset(sessionId, '../etc/passwd'), undefined);
    const assetPath = join(controlledAssetsRoot(stateDir), asset.relativeLocation!);
    // Tampered bytes -> explicit 404 image_unavailable.
    await writeFile(assetPath, createSolidPng('other.png', 10, 10, [1, 2, 3]).buffer);
    await assert.rejects(
      async () => reopened.resolveReadableAsset(sessionId, asset.assetId),
      (err: unknown) => (err as { status?: number; code?: string }).status === 404,
    );
    // Symlink planted at controlled path -> explicit 404 image_unavailable.
    const outsideFile = join(stateDir, 'outside.png');
    await writeFile(outsideFile, png.buffer);
    await unlink(assetPath);
    await symlink(outsideFile, assetPath);
    await assert.rejects(
      async () => reopened.resolveReadableAsset(sessionId, asset.assetId),
      (err: unknown) => (err as { status?: number }).status === 404,
    );
    // Deleted backing file -> explicit 404 image_unavailable.
    await unlink(assetPath);
    await assert.rejects(
      async () => reopened.resolveReadableAsset(sessionId, asset.assetId),
      (err: unknown) => (err as { status?: number }).status === 404,
    );

    // 6. Cleanup removes unreferenced staged assets on failed/cancelled operation.
    const stagedPng = createSolidPng('green.png', 20, 20, [20, 200, 40]);
    const failedAsset = await reopened.registerAsset({
      sessionId,
      source: 'codex',
      nativeSessionId: 'native-42',
      operationId: 'op-failed',
      ordinal: 0,
      mediaType: 'image/png',
      sha256: sha256Hex(stagedPng.buffer),
      bytes: stagedPng.buffer,
    });
    await reopened.stage({
      sessionId,
      source: 'codex',
      nativeSessionId: 'native-42',
      operationId: 'op-failed',
      assets: [failedAsset],
    });
    await reopened.markTerminal({ operationId: 'op-failed', state: 'failed' });
    const removed = await reopened.cleanupUnreferencedStagedAssets('op-failed');
    assert.equal(removed, 1);
    assert.equal(await reopened.resolveReadableAsset(sessionId, failedAsset.assetId), undefined);
  } finally {
    await ctx.close();
    await rm(stateDir, { recursive: true, force: true });
  }
}

test('W8-O2: Dual-backend InputBinding & ControlledAsset contract parity (SQLite + PostgreSQL/PGlite)', async () => {
  await verifyInputBindingStoreContract('sqlite', async (stateDir) => {
    let journal = new SendJournal(stateDir);
    return {
      store: journal.inputBindings,
      async reopen() {
        journal.close();
        journal = new SendJournal(stateDir);
        return journal.inputBindings;
      },
      async close() {
        journal.close();
      },
    };
  });

  await verifyInputBindingStoreContract('postgres', async (stateDir) => {
    const pg = await createPgliteRunner();
    const tables = postgresTables('wave8_send_contract');
    await pg.runner.query(`CREATE SCHEMA IF NOT EXISTS "${tables.schema}"`);
    const store = new PostgresInputBindingStore(pg.runner, tables, stateDir);
    await store.init();
    return {
      store,
      async reopen() {
        const fresh = new PostgresInputBindingStore(pg.runner, tables, stateDir);
        await fresh.init();
        return fresh;
      },
      async close() {
        await pg.close();
      },
    };
  });
});

test('W8-O3: Daemon HTTP end-to-end controlled asset, cold restart without list(), share redaction, idempotency, and B3 zero-directory-read preflight', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-w8-daemon-'));
  const workDir = join(stateDir, 'work');
  await mkdir(workDir, { recursive: true });

  const fixture = createWave8SendAdapter({ cwd: workDir, capability: 'native-echo' });
  let listCallsDuringSend = 0;
  const instrumentedAdapter = {
    ...fixture.adapter,
    async list() {
      listCallsDuringSend += 1;
      return fixture.adapter.list();
    },
  };
  let journal = new SendJournal(stateDir);
  let service = new PierService([{ adapter: instrumentedAdapter, source: 'codex' }], () => true);

  let server = buildServer({
    service,
    journal,
  });
  t.after(async () => {
    await server.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  let baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const authHeaders = {
    Authorization: `Bearer ${journal.token}`,
    'Content-Type': 'application/json',
  };

  // Direct B3 preflight verification: ordinary local send executes 0 directory.read() calls,
  // while @mention send reads directory once.
  let directDirectoryReads = 0;
  const mockDirectory = {
    async read() {
      directDirectoryReads += 1;
      return { sessions: [], issues: [] };
    },
  } as unknown as Parameters<typeof runMessagePreflight>[0]['directory'];
  const mockQueue = {
    enabled: false,
    async findByRequestId() {
      return undefined;
    },
  } as unknown as Parameters<typeof runMessagePreflight>[0]['sessionQueue'];
  const preflightCommon: Parameters<typeof runMessagePreflight>[0] = {
    targetSessionId: `codex.${fixture.nativeId}`,
    requestId: 'preflight-req-1',
    isRemoteMessage: false,
    isShareGrant: false,
    explicitDaemonQueue: false,
    directory: mockDirectory,
    service,
    sessionQueue: mockQueue,
    enforceMessagePermissionCeiling: async () => ({}),
    onCatalogUnavailable: () => {},
  };
  const ordinaryPreflight = await runMessagePreflight(preflightCommon);
  assert.equal(ordinaryPreflight.timings.catalogSkipped, true);
  assert.equal(directDirectoryReads, 0);
  const mentionPreflight = await runMessagePreflight({
    ...preflightCommon,
    mentions: [{ sessionId: 'codex.other', title: 'Other' }],
  });
  assert.equal(mentionPreflight.timings.catalogSkipped, false);
  assert.equal(directDirectoryReads, 1);

  const sessionId = `${runtimeSourcePrefix('codex', 'codex')}.${fixture.nativeId}`;
  const png = createSolidPng('blue.png', 32, 32, [30, 100, 230]);
  const reqId = randomUUID();
  // Let NativeObserver complete its one-time startup catalog scan before measuring POST /messages.
  await new Promise((resolve) => setTimeout(resolve, 250));
  listCallsDuringSend = 0;

  // 1. Ordinary local send with image & sendPromptContributors -> 0 full list/directory reads (B3)!
  const sendRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      requestId: reqId,
      text: 'Hello with controlled image',
      images: [{ mediaType: png.mimeType, data: png.buffer.toString('base64') }],
    }),
  });
  assert.equal(sendRes.status, 200);
  const receipt = (await sendRes.json()) as {
    turnId?: string;
    clientMessageId?: string;
    assetIds?: string[];
  };
  assert.equal(listCallsDuringSend, 0, 'Ordinary local send must skip full directory/list read');
  assert.equal(fixture.sendCalls.length, 1);
  assert.equal(fixture.sendCalls[0]!.assets.length, 1);
  const assetId = fixture.sendCalls[0]!.assets[0]!.assetId;
  assert.match(assetId, /^[a-f0-9]{64}$/);
  assert.deepEqual(receipt.assetIds, [assetId]);

  // 2. GET /api/operations/:requestId exposes binding summary for authorized caller.
  const opRes = await fetch(`${baseUrl}/api/operations/${encodeURIComponent(reqId)}`, {
    headers: { Authorization: `Bearer ${journal.token}` },
  });
  assert.equal(opRes.status, 200);
  const opJson = (await opRes.json()) as {
    state: string;
    binding?: { state: string; proofKind: string; assetIds?: string[] };
  };
  assert.equal(opJson.state, 'completed');
  assert.equal(opJson.binding?.state, 'bound');
  assert.equal(opJson.binding?.proofKind, 'native-echo');
  assert.deepEqual(opJson.binding?.assetIds, [assetId]);

  // 3. First image read via durable assetId succeeds 200 immediately (0 404s, 0 adapter.readImage calls).
  const imgRes1 = await fetch(
    `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/images/${assetId}?size=thumb`,
    { headers: { Authorization: `Bearer ${journal.token}` } },
  );
  assert.equal(imgRes1.status, 200);
  assert.equal(imgRes1.headers.get('content-type'), 'image/webp');
  assert.equal(fixture.readImageKeys.length, 0);

  // Unauthorized read (missing token) is rejected 401.
  const unauthImg = await fetch(
    `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/images/${assetId}`,
  );
  assert.equal(unauthImg.status, 401);

  // 4. Concurrent duplicate requestId same payload -> idempotent replay (still 1 native write).
  const replayRes = await fetch(
    `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: reqId,
        text: 'Hello with controlled image',
        images: [{ mediaType: png.mimeType, data: png.buffer.toString('base64') }],
      }),
    },
  );
  assert.equal(replayRes.status, 200);
  assert.equal(fixture.sendCalls.length, 1);

  // Conflicting payload on same requestId -> 409 rejection.
  const conflictRes = await fetch(
    `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: reqId,
        text: 'Different text same requestId',
      }),
    },
  );
  assert.equal(conflictRes.status, 409);

  // 5. Cold daemon restart on same stateDir WITHOUT calling list():
  // First verify cold PierService point lookup by publicId directly makes 0 list() calls,
  // then verify cold HTTP server resolves bound operationId & serves durable assetId 200!
  await server.close();
  let listCallsAfterRestart = 0;
  const coldAdapter = {
    ...fixture.adapter,
    async list() {
      listCallsAfterRestart += 1;
      return fixture.adapter.list();
    },
  };
  journal = new SendJournal(stateDir);
  service = new PierService([{ adapter: coldAdapter, source: 'codex' }], () => true, {
    inputBindings: journal.inputBindings,
  });
  const directColdDetail = await service.read(sessionId);
  assert.equal(listCallsAfterRestart, 0, 'Cold restart point lookup must not call list()');
  assert.equal(
    directColdDetail.messages.find((m) => m.text === 'Hello with controlled image')?.operationId,
    reqId,
  );
  const expectedAssetSha = fixture.sendCalls[0]!.assets[0]!.sha256;
  const directColdImg = await service.readImage(sessionId, assetId);
  assert.equal(listCallsAfterRestart, 0, 'Cold restart durable image read must not call list()');
  assert.equal(sha256Hex(directColdImg), expectedAssetSha);

  server = buildServer({ service, journal });
  baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });

  const coldDetailRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}`, {
    headers: { Authorization: `Bearer ${journal.token}` },
  });
  assert.equal(coldDetailRes.status, 200);
  const coldDetail = (await coldDetailRes.json()) as Detail;
  const landedMsg = coldDetail.messages.find((m) => m.text === 'Hello with controlled image');
  assert.equal(landedMsg?.operationId, reqId);

  const coldImgRes = await fetch(
    `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/images/${assetId}?size=full`,
    { headers: { Authorization: `Bearer ${journal.token}` } },
  );
  assert.equal(coldImgRes.status, 200);
  const coldBytes = new Uint8Array(await coldImgRes.arrayBuffer());
  assert.ok(coldBytes.byteLength > 0);
  assert.ok(coldImgRes.headers.get('content-type')?.startsWith('image/'));

  // 6. Deleting the backing file on disk immediately yields truthful 404 (no stale thumb cache leak).
  const assetDiskPath = join(controlledAssetsRoot(stateDir), assetId.slice(0, 2), assetId);
  await unlink(assetDiskPath);
  const deletedRes = await fetch(
    `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/images/${assetId}?size=thumb`,
    { headers: { Authorization: `Bearer ${journal.token}` } },
  );
  assert.equal(deletedRes.status, 404);
});

test('W8-O4: Web single SubmissionProjection reducer out-of-order matrix & 100-send LocalPreviewUrlPool cleanup', () => {
  const sessionId = 'codex.s-web';
  const png = createSolidPng('p.png', 16, 16, [10, 180, 90]);
  const localImg: ReplyImage = {
    mediaType: png.mimeType,
    data: png.buffer.toString('base64'),
  };
  const baseAt = Date.UTC(2026, 10, 1, 12, 0, 0);
  const makeDetail = (messages: Message[]): Detail => ({
    session: {
      id: sessionId,
      nativeId: 's-web',
      agent: 'codex',
      title: 'Web Reducer Test',
      cwd: '/tmp',
      updatedAt: new Date(baseAt).toISOString(),
      activity: { state: 'running' },
    },
    access: { mode: 'reply' },
    acceptsImages: true,
    messages,
  });

  const makeEntry = (overrides: Partial<SubmissionInputEntry> = {}): SubmissionInputEntry => ({
    outgoing: {
      requestId: 'req-a',
      text: 'Check image',
      images: [{ key: 'photo-1', name: 'p.png', size: png.buffer.length }],
    },
    status: 'pending',
    at: baseAt,
    images: [localImg],
    hasLiveMutation: true,
    ...overrides,
  });

  // Case 1: Provisional arrives BEFORE ACK while status === 'pending' WITH images ->
  // ZERO duplicate text preview; local image preview merged onto provisional attachment slot!
  const assetKey = 'e'.repeat(64);
  const provBeforeAck = projectSubmissions({
    sessionId,
    scopeEpoch: 1,
    detail: makeDetail([
      { id: 'p-1', role: 'user', provisional: true, sourceMessageId: 'req-a', text: 'Check image' },
      {
        id: 'p-2',
        role: 'user',
        provisional: true,
        sourceMessageId: 'req-a',
        text: 'p.png',
        presentation: {
          kind: 'attachment',
          imageSource: 'input',
          assetId: assetKey,
          imageKey: assetKey,
        },
      },
    ]),
    sends: new Map([['req-a', makeEntry()]]),
    localImages: new Map([['photo-1', localImg]]),
    decodedKeys: new Set(),
    baselines: new Map(),
    monotonicStages: new Map(),
    canCompose: true,
    now: baseAt + 50,
    resolvePreviewUrl: (_k, img) => `data:${img.mediaType};base64,${img.data}`,
    onNativeImageReady: () => {},
    onCancelPending: () => {},
    onRestoreCopy: () => {},
    onRemoveCopy: () => {},
  });
  assert.equal(
    provBeforeAck.pending.length,
    0,
    'No duplicate text bubble when provisional visible',
  );
  assert.equal(provBeforeAck.imagePreviews.has(assetKey), true);
  assert.equal(provBeforeAck.imagePreviews.get(assetKey)?.sourceMessageId, 'req-a');

  // Case 2: Provisional text arrives BEFORE attachment slot -> attachmentsOnly with missingImages, NO second text!
  const provMissingAttach = projectSubmissions({
    sessionId,
    scopeEpoch: 1,
    detail: makeDetail([
      { id: 'p-1', role: 'user', provisional: true, sourceMessageId: 'req-a', text: 'Check image' },
    ]),
    sends: new Map([['req-a', makeEntry()]]),
    localImages: new Map([['photo-1', localImg]]),
    decodedKeys: new Set(),
    baselines: new Map(),
    monotonicStages: new Map(),
    canCompose: true,
    now: baseAt + 80,
    resolvePreviewUrl: (_k, img) => `data:${img.mediaType};base64,${img.data}`,
    onNativeImageReady: () => {},
    onCancelPending: () => {},
    onRestoreCopy: () => {},
    onRemoveCopy: () => {},
  });
  assert.equal(provMissingAttach.pending.length, 1);
  assert.equal(provMissingAttach.pending[0]!.attachmentsOnly, true);
  assert.equal(provMissingAttach.pending[0]!.missingImages?.length, 1);

  // Case 3: Native committed arrives BEFORE ACK -> bound, 0 duplicate preview; stale older detail does NOT resurrect preview.
  const stages = new Map<string, SubmissionLifecycleStage>();
  const nativeBeforeAck = projectSubmissions({
    sessionId,
    scopeEpoch: 1,
    detail: makeDetail([
      { id: 'n-1', role: 'user', turnId: 't1', operationId: 'req-a', text: 'Check image' },
      {
        id: 'n-2',
        role: 'user',
        turnId: 't1',
        operationId: 'req-a',
        text: 'p.png',
        presentation: {
          kind: 'attachment',
          imageSource: 'input',
          assetId: assetKey,
          imageKey: assetKey,
        },
      },
    ]),
    sends: new Map([['req-a', makeEntry({ status: 'pending' })]]),
    localImages: new Map([['photo-1', localImg]]),
    decodedKeys: new Set(),
    baselines: new Map(),
    monotonicStages: stages,
    canCompose: true,
    now: baseAt + 120,
    resolvePreviewUrl: (_k, img) => `data:${img.mediaType};base64,${img.data}`,
    onNativeImageReady: () => {},
    onCancelPending: () => {},
    onRestoreCopy: () => {},
    onRemoveCopy: () => {},
  });
  assert.equal(nativeBeforeAck.pending.length, 0);
  for (const [k, v] of nativeBeforeAck.nextStages) stages.set(k, v);

  // Stale older detail without n-1/n-2 arriving right after bound MUST NOT resurrect a second preview!
  const staleAfterBound = projectSubmissions({
    sessionId,
    scopeEpoch: 1,
    detail: makeDetail([]),
    sends: new Map([['req-a', makeEntry({ status: 'success', acceptedAt: baseAt + 130 })]]),
    localImages: new Map([['photo-1', localImg]]),
    decodedKeys: new Set(),
    baselines: new Map(),
    monotonicStages: stages,
    canCompose: true,
    now: baseAt + 140,
    resolvePreviewUrl: (_k, img) => `data:${img.mediaType};base64,${img.data}`,
    onNativeImageReady: () => {},
    onCancelPending: () => {},
    onRestoreCopy: () => {},
    onRemoveCopy: () => {},
  });
  assert.equal(staleAfterBound.pending.length, 0);

  // Case 4: Unproven post-baseline native arrival (external same-text or non-proving runtime) ->
  // moves to `unconfirmed`, 0 duplicate preview, 0 misbound images, NOT settled (draft preserved!).
  const baselineMsg: Message = { id: 'old-u', role: 'user', turnId: 't0', text: 'Check image' };
  const baseline = captureSubmissionBaseline(sessionId, 'req-unproven', [baselineMsg], baseAt);
  try {
    // Baseline message alone does NOT trigger unconfirmed!
    const onlyBaseline = projectSubmissions({
      sessionId,
      scopeEpoch: 1,
      detail: makeDetail([baselineMsg]),
      sends: new Map([
        [
          'req-unproven',
          makeEntry({
            outgoing: {
              requestId: 'req-unproven',
              text: 'Check image',
              images: [{ key: 'photo-1', name: 'p.png', size: png.buffer.length }],
            },
            status: 'success',
            acceptedAt: baseAt + 10,
          }),
        ],
      ]),
      localImages: new Map([['photo-1', localImg]]),
      decodedKeys: new Set(),
      baselines: new Map([['req-unproven', baseline]]),
      monotonicStages: new Map(),
      canCompose: true,
      now: baseAt + 20,
      resolvePreviewUrl: (_k, img) => `data:${img.mediaType};base64,${img.data}`,
      onNativeImageReady: () => {},
      onCancelPending: () => {},
      onRestoreCopy: () => {},
      onRemoveCopy: () => {},
    });
    assert.equal(onlyBaseline.unconfirmed.length, 0);
    assert.equal(onlyBaseline.pending.length, 1);

    // Now a brand-new post-baseline native message with same text arrives WITHOUT causal proof!
    const unprovenArrival = projectSubmissions({
      sessionId,
      scopeEpoch: 1,
      detail: makeDetail([
        baselineMsg,
        {
          id: 'ext-u',
          role: 'user',
          turnId: 't-ext',
          text: 'Check image',
          at: new Date(baseAt + 50).toISOString(),
        },
        {
          id: 'ext-img',
          role: 'user',
          turnId: 't-ext',
          text: 'p.png',
          presentation: { kind: 'attachment', imageSource: 'input', imageKey: 'f'.repeat(64) },
        },
      ]),
      sends: new Map([
        [
          'req-unproven',
          makeEntry({
            outgoing: {
              requestId: 'req-unproven',
              text: 'Check image',
              images: [{ key: 'photo-1', name: 'p.png', size: png.buffer.length }],
            },
            status: 'success',
            acceptedAt: baseAt + 10,
          }),
        ],
      ]),
      localImages: new Map([['photo-1', localImg]]),
      decodedKeys: new Set(),
      baselines: new Map([['req-unproven', baseline]]),
      monotonicStages: new Map(),
      canCompose: true,
      now: baseAt + 80,
      resolvePreviewUrl: (_k, img) => `data:${img.mediaType};base64,${img.data}`,
      onNativeImageReady: () => {},
      onCancelPending: () => {},
      onRestoreCopy: () => {},
      onRemoveCopy: () => {},
    });
    assert.equal(unprovenArrival.pending.length, 0, 'No duplicate text bubble');
    assert.equal(unprovenArrival.unconfirmed.length, 1);
    assert.equal(unprovenArrival.unconfirmed[0]!.reconcilePhase, 'unconfirmed');
    assert.equal(
      unprovenArrival.imagePreviews.size,
      0,
      'Must NOT misbind local image to unproven native',
    );
    assert.equal(unprovenArrival.settledRequestIds.length, 0, 'Must NOT delete unique local draft');
  } finally {
    releaseSubmissionBaseline(sessionId, 'req-unproven');
  }

  // Case 5: 100 sequential sends through LocalPreviewUrlPool -> 0 leaked object URLs after settle/dispose.
  const pool = new LocalPreviewUrlPool();
  for (let i = 0; i < 100; i += 1) {
    const key = `photo-${i}`;
    const url = pool.resolve(`${sessionId}:1`, key, localImg);
    assert.ok(url.length > 0);
    pool.retainOnly(new Set());
  }
  assert.equal(pool.size, 0);
  pool.dispose();
  assert.equal(pool.size, 0);
});

test('P1-12: PG advisory-locked migration & concurrent ON CONFLICT writes, SQLite reconcileOperation rejection safety, and dual-DB bounded retention + alias scheduler', async (t) => {
  // 1. PG migration v24 creates input_bindings tables under advisory lock & handles concurrent init + concurrent same-key writes cleanly.
  const pgDir = await mkdtemp(join(tmpdir(), 'pier-r1-p12-pg-'));
  t.after(() => rm(pgDir, { recursive: true, force: true }));
  const pg = await createPgliteRunner();
  t.after(() => pg.close());
  const schema = 'r1_p12_input_bindings';
  const applied = await runPostgresMigrations(
    (fn) => pg.runner.transaction(fn),
    schema,
    POSTGRES_MIGRATIONS,
  );
  assert.ok(
    applied.includes(24),
    'migration v24 (input_bindings) must run inside POSTGRES_MIGRATIONS',
  );

  const tables = postgresTables(schema);
  const pgStoreA = new PostgresInputBindingStore(pg.runner, tables, pgDir);
  const pgStoreB = new PostgresInputBindingStore(pg.runner, tables, pgDir);
  await Promise.all([pgStoreA.init(), pgStoreB.init()]);

  // Concurrent stage() & confirmNativeBinding() on the same (operationId, ordinal) must not throw 23505.
  const [stagedA, stagedB] = await Promise.all([
    pgStoreA.stage({
      sessionId: 'codex.s-race',
      source: 'codex',
      nativeSessionId: 's-race',
      operationId: 'op-race-stage',
      clientMessageId: 'op-race-stage',
    }),
    pgStoreB.stage({
      sessionId: 'codex.s-race',
      source: 'codex',
      nativeSessionId: 's-race',
      operationId: 'op-race-stage',
      clientMessageId: 'op-race-stage',
    }),
  ]);
  assert.equal(stagedA.operationId, 'op-race-stage');
  assert.equal(stagedB.operationId, 'op-race-stage');

  const [confA, confB] = await Promise.all([
    pgStoreA.confirmNativeBinding({
      sessionId: 'codex.s-race',
      source: 'codex',
      nativeSessionId: 's-race',
      operationId: 'op-race-confirm',
      nativeGroupId: 'ng-race-1',
      proofKind: 'native-echo',
    }),
    pgStoreB.confirmNativeBinding({
      sessionId: 'codex.s-race',
      source: 'codex',
      nativeSessionId: 's-race',
      operationId: 'op-race-confirm',
      nativeGroupId: 'ng-race-1',
      proofKind: 'native-echo',
    }),
  ]);
  assert.equal(confA.nativeGroupId, 'ng-race-1');
  assert.equal(confB.nativeGroupId, 'ng-race-1');

  // 2. SQLite SendJournal.reconcileOperation must catch commitOperationReceiptBinding rejections (no unhandledRejection).
  const sqliteDir = await mkdtemp(join(tmpdir(), 'pier-r1-p12-sqlite-'));
  t.after(() => rm(sqliteDir, { recursive: true, force: true }));
  const journal = new SendJournal(sqliteDir);
  t.after(() => journal.close());

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const sessionId = 'codex.s-reconcile';
  // Pre-bind ng-taken to op-owner so op-victim's receipt hits 409 input_binding_conflict inside commitOperationReceiptBinding.
  journal.inputBindings.confirmNativeBinding({
    sessionId,
    source: 'codex',
    nativeSessionId: 's-reconcile',
    operationId: 'op-owner',
    nativeGroupId: 'ng-taken',
    proofKind: 'native-echo',
  });
  journal.inputBindings.stage({
    sessionId,
    source: 'codex',
    nativeSessionId: 's-reconcile',
    operationId: 'op-victim',
  });
  const victimReceipt = await journal.dispatch(
    sessionId,
    'hello',
    'op-victim',
    async () => ({
      nativeId: 's-reconcile',
      turnId: 't-1',
      nativeGroupId: 'ng-taken',
      inputProofKind: 'native-echo',
    }),
    { cwd: sqliteDir, kind: 'message' },
  );
  assert.equal(victimReceipt.nativeGroupId, 'ng-taken');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    unhandled.length,
    0,
    'reconcileOperation must catch commitOperationReceiptBinding failures instead of crashing Node 24',
  );

  // 3. Dual-DB bounded retention parity (SQLite + PGlite): prunes expired aliases, capped settled bindings & assets + files,
  // while strictly protecting active in-flight submitted operations.
  async function verifyRetentionParity(
    label: string,
    store: DaemonInputBindingStore,
    stateDir: string,
  ) {
    const sid = 'codex.s-ret';
    const png1 = createSolidPng('a.png', 20, 20, [10, 20, 30]);
    const png2 = createSolidPng('b.png', 20, 20, [40, 50, 60]);
    const png3 = createSolidPng('c.png', 20, 20, [70, 80, 90]);
    const pngActive = createSolidPng('active.png', 20, 20, [200, 100, 50]);

    const a1 = await store.registerAsset({
      sessionId: sid,
      source: 'codex',
      nativeSessionId: 's-ret',
      operationId: 'ret-op-1',
      ordinal: 0,
      mediaType: 'image/png',
      sha256: sha256Hex(png1.buffer),
      bytes: png1.buffer,
    });
    await store.stage({
      sessionId: sid,
      source: 'codex',
      nativeSessionId: 's-ret',
      operationId: 'ret-op-1',
      assets: [a1],
    });
    await store.confirmNativeBinding({
      sessionId: sid,
      source: 'codex',
      nativeSessionId: 's-ret',
      operationId: 'ret-op-1',
      nativeGroupId: 'ng-ret-1',
      proofKind: 'native-echo',
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const a2 = await store.registerAsset({
      sessionId: sid,
      source: 'codex',
      nativeSessionId: 's-ret',
      operationId: 'ret-op-2',
      ordinal: 0,
      mediaType: 'image/png',
      sha256: sha256Hex(png2.buffer),
      bytes: png2.buffer,
    });
    await store.stage({
      sessionId: sid,
      source: 'codex',
      nativeSessionId: 's-ret',
      operationId: 'ret-op-2',
      assets: [a2],
    });
    await store.confirmNativeBinding({
      sessionId: sid,
      source: 'codex',
      nativeSessionId: 's-ret',
      operationId: 'ret-op-2',
      nativeGroupId: 'ng-ret-2',
      proofKind: 'native-echo',
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const a3 = await store.registerAsset({
      sessionId: sid,
      source: 'codex',
      nativeSessionId: 's-ret',
      operationId: 'ret-op-3',
      ordinal: 0,
      mediaType: 'image/png',
      sha256: sha256Hex(png3.buffer),
      bytes: png3.buffer,
    });
    await store.stage({
      sessionId: sid,
      source: 'codex',
      nativeSessionId: 's-ret',
      operationId: 'ret-op-3',
      assets: [a3],
    });
    await store.confirmNativeBinding({
      sessionId: sid,
      source: 'codex',
      nativeSessionId: 's-ret',
      operationId: 'ret-op-3',
      nativeGroupId: 'ng-ret-3',
      proofKind: 'native-echo',
    });

    // Active in-flight operation must NEVER be pruned by row/byte caps!
    const aActive = await store.registerAsset({
      sessionId: sid,
      source: 'codex',
      nativeSessionId: 's-ret',
      operationId: 'ret-op-active',
      ordinal: 0,
      mediaType: 'image/png',
      sha256: sha256Hex(pngActive.buffer),
      bytes: pngActive.buffer,
    });
    await store.stage({
      sessionId: sid,
      source: 'codex',
      nativeSessionId: 's-ret',
      operationId: 'ret-op-active',
      assets: [aActive],
      state: 'submitted',
    });

    // Register an expired legacy alias.
    const expiredAlias = 'e'.repeat(64);
    await store.registerLegacyAssetAlias({
      sessionId: sid,
      legacyKey: expiredAlias,
      assetId: a3.assetId,
      ttlMs: 1_000,
    });

    const pruned = await store.pruneRetention({
      nowMs: Date.now() + 5_000,
      maxAssetRows: 2,
      maxBindingRows: 2,
    });
    assert.equal(pruned.prunedAliases, 1, `${label}: expired alias must be pruned`);
    assert.equal(pruned.prunedAssets, 2, `${label}: oldest 2 settled assets pruned down to cap=2`);
    assert.equal(pruned.deletedAssetFiles, 2, `${label}: unreferenced asset files unlinked`);
    assert.equal(
      pruned.prunedBindings,
      2,
      `${label}: oldest 2 settled bindings pruned down to cap=2`,
    );
    assert.equal(
      existsSync(join(controlledAssetsRoot(stateDir), a1.relativeLocation!)),
      false,
      `${label}: pruned asset file must be deleted from disk`,
    );
    assert.ok(
      await store.resolveReadableAsset(sid, aActive.assetId),
      `${label}: active in-flight operation asset must be protected`,
    );
    assert.equal(
      (await store.getByOperation('ret-op-active'))?.state,
      'submitted',
      `${label}: active in-flight binding must be protected`,
    );
    assert.ok(
      await store.resolveReadableAsset(sid, a3.assetId),
      `${label}: newest settled asset within cap must survive`,
    );
  }

  const retSqliteDir = await mkdtemp(join(tmpdir(), 'pier-r1-p12-ret-sqlite-'));
  t.after(() => rm(retSqliteDir, { recursive: true, force: true }));
  const retJournal = new SendJournal(retSqliteDir);
  t.after(() => retJournal.close());
  await verifyRetentionParity('SQLite', retJournal.inputBindings, retSqliteDir);

  const retPgDir = await mkdtemp(join(tmpdir(), 'pier-r1-p12-ret-pg-'));
  t.after(() => rm(retPgDir, { recursive: true, force: true }));
  const retPg = await createPgliteRunner();
  t.after(() => retPg.close());
  await runPostgresMigrations(
    (fn) => retPg.runner.transaction(fn),
    'r1_p12_ret',
    POSTGRES_MIGRATIONS,
  );
  const retPgStore = new PostgresInputBindingStore(
    retPg.runner,
    postgresTables('r1_p12_ret'),
    retPgDir,
  );
  await retPgStore.init();
  await verifyRetentionParity('PGlite', retPgStore, retPgDir);

  // 4. Maintenance scheduler triggers pruneRetention (including pruneExpiredAliases) and stops cleanly.
  let sweepCount = 0;
  const handle = startInputBindingMaintenanceScheduler(
    {
      pruneRetention: async () => {
        sweepCount += 1;
        return { prunedAliases: 0, prunedBindings: 0, prunedAssets: 0, deletedAssetFiles: 0 };
      },
    },
    { initialDelayMs: 15, intervalMs: 500 },
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  handle.stop();
  const countAtStop = sweepCount;
  assert.ok(countAtStop >= 1, 'maintenance scheduler must invoke pruneRetention');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(sweepCount, countAtStop, 'stopped maintenance scheduler must not fire again');
});

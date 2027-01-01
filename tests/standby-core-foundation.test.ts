import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  normalizeTrustDomain,
  type Adapter,
  type CreateCatalogSnapshot,
  type Detail,
  type Message,
  type NativeChange,
  type NativeSession,
  type PierEvent,
  type ReplyModels,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import type { PierPlugin, PierPluginServerHost } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { QuotaExhaustionStore } from '../apps/daemon/src/quota-exhaustion.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { buildSwitchHandoffText } from '../apps/daemon/src/server/fork-switch.ts';
import {
  collectSwitchGitBreakpoint,
  type SwitchGitRunner,
} from '../apps/daemon/src/server/fork-switch-git.ts';
import { PostgresEventStorage } from '../apps/daemon/src/storage/postgres-events.ts';
import {
  POSTGRES_EVENT_MIGRATION_V2,
  POSTGRES_EVENT_MIGRATION_V6,
  POSTGRES_EVENT_MIGRATION_V8,
  POSTGRES_EVENT_MIGRATION_V9,
  POSTGRES_EVENT_MIGRATION_V10,
  POSTGRES_EVENT_MIGRATION_V22,
  postgresEventTables,
} from '../apps/daemon/src/storage/postgres-events-schema.ts';
import {
  POSTGRES_MIGRATIONS,
  runPostgresMigrations,
} from '../apps/daemon/src/storage/postgres-schema.ts';
import { PierClient } from '../packages/sdk/src/index.ts';

type EventPgRunner = ConstructorParameters<typeof PostgresEventStorage>[0];

const execFileAsync = promisify(execFile);

function makeCatalog(modelId: string): ReplyModels {
  return {
    controls: { model: true, effort: false },
    current: { model: modelId },
    models: [{ id: modelId, name: modelId, isDefault: true, efforts: [] }],
  };
}

function makeSimpleAdapter(options: {
  agent: string;
  trustDomain?: 'internal' | 'external' | 'custom';
  supportedWireApis?: readonly ('anthropic-messages' | 'openai-responses' | 'openai-chat')[];
  catalog: ReplyModels;
  sessions?: Array<{ session: NativeSession; messages: Message[] }>;
}) {
  const sessions = new Map<string, { session: NativeSession; messages: Message[] }>(
    (options.sessions ?? []).map((s) => [s.session.nativeId, s]),
  );
  const created: Array<{ agent: string; cwd: string; text: string; settings?: ReplySettings }> = [];
  let observeListener: ((change: NativeChange) => void) | undefined;
  const adapter: Adapter = {
    agent: options.agent,
    ...(options.trustDomain && { trustDomain: options.trustDomain }),
    ...(options.supportedWireApis && { supportedWireApis: options.supportedWireApis }),
    async list() {
      return [...sessions.values()].map((entry) => ({ ...entry.session }));
    },
    async lookup(nativeId) {
      const entry = sessions.get(nativeId);
      if (!entry) throw new Error('session_not_found');
      return { ...entry.session };
    },
    async read(nativeId) {
      const entry = sessions.get(nativeId);
      if (!entry) throw new Error('session_not_found');
      return {
        session: { ...entry.session },
        access: { mode: 'reply' as const },
        messages: [...entry.messages],
      };
    },
    async create(cwd, text, _images, settings) {
      const nativeId = `${options.agent}-${randomUUID().slice(0, 8)}`;
      created.push({ agent: options.agent, cwd, text, settings });
      sessions.set(nativeId, {
        session: {
          nativeId,
          cwd,
          title: text.slice(0, 40),
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        },
        messages: [{ id: 'u1', role: 'user', text, at: new Date().toISOString() }],
      });
      return { nativeId, turnId: `turn-${nativeId}` };
    },
    async createModels() {
      return options.catalog;
    },
    async send(nativeId) {
      return { nativeId, turnId: `turn-send-${nativeId}` };
    },
    async observe(listener) {
      observeListener = listener;
      return () => {
        observeListener = undefined;
      };
    },
  };
  return {
    adapter,
    created,
    sessions,
    emitChange: (change: NativeChange) => observeListener?.(change),
  };
}

test('trustDomain validation, provider/runtime propagation, fail-closed routing, and PierPluginHost read APIs', async (t) => {
  assert.equal(normalizeTrustDomain(undefined), undefined);
  assert.equal(normalizeTrustDomain('internal'), 'internal');
  assert.equal(normalizeTrustDomain('external'), 'external');
  assert.equal(normalizeTrustDomain('custom'), 'custom');
  assert.throws(
    () => normalizeTrustDomain('untrusted'),
    (err: unknown) => err instanceof PierError && err.code === 'invalid_provider',
  );

  const stateDir = await mkdtemp(join(tmpdir(), 'pier-trust-domain-'));
  const workDir = await mkdtemp(join(tmpdir(), 'pier-trust-work-'));
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  });

  const codex = makeSimpleAdapter({
    agent: 'codex',
    trustDomain: 'external',
    supportedWireApis: ['openai-responses'],
    catalog: makeCatalog('codex-native-model'),
  });
  const claude = makeSimpleAdapter({
    agent: 'claude',
    catalog: makeCatalog('claude-legacy-model'),
  });
  const service = new PierService(
    [
      { source: 'codex.000000000000000000000001', label: 'Codex', adapter: codex.adapter },
      { source: 'claude.000000000000000000000002', label: 'Claude', adapter: claude.adapter },
    ],
    () => true,
  );
  const journal = new SendJournal(stateDir);
  const providers = new ProviderStore(stateDir, {});

  let capturedHost: PierPluginServerHost | undefined;
  const providerExtPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'test-trust-provider',
    name: 'Test Trust Provider',
    server(host) {
      capturedHost = host;
      const unregister = host.registerProviderExtension?.({
        providers: [
          {
            id: 'corp-gateway',
            label: 'Corp Gateway',
            wireApi: 'openai-responses',
            baseUrl: 'http://127.0.0.1:9',
            agents: ['codex'],
            models: ['corp-balanced'],
            defaultModel: 'corp-balanced',
            trustDomain: 'internal',
          },
          {
            id: 'legacy-gateway',
            label: 'Legacy Gateway',
            wireApi: 'openai-responses',
            baseUrl: 'http://127.0.0.1:9',
            agents: ['codex'],
            models: ['legacy-model'],
            defaultModel: 'legacy-model',
          },
        ],
      });
      return {
        close() {
          unregister?.();
        },
      };
    },
  };

  const server = buildServer({
    service,
    journal,
    providers,
    plugins: [providerExtPlugin],
  });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => server.close());

  assert.ok(capturedHost, 'plugin host captured');

  // 1. Verify PierPluginHost read-only provider/runtime/quota APIs carry trustDomain cleanly.
  const hostProviders = capturedHost.listProviders();
  assert.equal(hostProviders.find((p) => p.id === 'corp-gateway')?.trustDomain, 'internal');
  assert.equal(hostProviders.find((p) => p.id === 'legacy-gateway')?.trustDomain, undefined);

  const hostRoots = capturedHost.listRuntimeRoots();
  assert.equal(hostRoots.find((r) => r.agent === 'codex')?.trustDomain, 'external');
  assert.equal(hostRoots.find((r) => r.agent === 'claude')?.trustDomain, undefined);

  const hostSources = capturedHost.listRuntimeSources?.() ?? [];
  assert.equal(hostSources.find((s) => s.id === 'codex')?.trustDomain, 'external');
  assert.equal(hostSources.find((s) => s.id === 'claude')?.trustDomain, undefined);
  assert.deepEqual(capturedHost.listQuotaExhaustions?.(), []);
  assert.ok(Array.isArray(await capturedHost.readQuotaOverview?.()));

  // 2. Verify GET /api/create/catalog propagates trustDomain to channels & providers & runtimes.
  const catalogRes = await fetch(`${baseUrl}/api/create/catalog`, {
    headers: { Authorization: `Bearer ${journal.token}` },
  });
  assert.equal(catalogRes.status, 200);
  const catalog = (await catalogRes.json()) as CreateCatalogSnapshot;
  assert.equal(
    catalog.channels.find((c) => c.agent === 'codex' && c.providerId === 'native')?.trustDomain,
    'external',
  );
  assert.equal(
    catalog.channels.find((c) => c.agent === 'codex' && c.providerId === 'corp-gateway')
      ?.trustDomain,
    'internal',
  );
  assert.equal(
    catalog.channels.find((c) => c.agent === 'codex' && c.providerId === 'legacy-gateway')
      ?.trustDomain,
    'external',
    'proxy without own trustDomain inherits runtime trustDomain when declared',
  );
  assert.equal(
    catalog.channels.find((c) => c.agent === 'claude' && c.providerId === 'native')?.trustDomain,
    undefined,
    'undeclared legacy runtime stays undefined',
  );

  // 3. Verify fail-closed trustDomain filtering in host.resolveRoute.
  const internalOnly = await capturedHost.resolveRoute!(undefined, {
    operation: 'create',
    target: { cwd: workDir },
    allowedTrustDomains: ['internal'],
  });
  assert.equal(internalOnly.status, 'recommended');
  assert.equal(internalOnly.agent, 'codex');
  assert.equal(internalOnly.settings?.provider, 'corp-gateway');
  assert.equal(internalOnly.trustDomain, 'internal');

  const customOnly = await capturedHost.resolveRoute!(undefined, {
    operation: 'create',
    target: { cwd: workDir },
    allowedTrustDomains: ['custom'],
  });
  assert.equal(customOnly.status, 'blocked');
  assert.deepEqual(customOnly.reasons, ['trust_domain_unavailable']);

  // 4. Without allowedTrustDomains, legacy undeclared channels remain fully eligible.
  const legacyOpen = await capturedHost.resolveRoute!(undefined, {
    operation: 'create',
    target: { cwd: workDir },
    explicit: { agent: 'claude' },
  });
  assert.equal(legacyOpen.status, 'recommended');
  assert.equal(legacyOpen.agent, 'claude');
  assert.equal(legacyOpen.trustDomain, undefined);
});

test('QuotaExhaustionStore emits passive quota.channel_exhausted and quota.channel_recovered events on plugin bus (SQLite + PGlite)', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-quota-bus-'));
  const workDir = await mkdtemp(join(tmpdir(), 'pier-quota-bus-work-'));
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  });

  let now = Date.parse('2027-01-01T12:00:00.000Z');
  const quotaExhaustions = new QuotaExhaustionStore(stateDir, { clock: () => now });
  t.after(() => quotaExhaustions.close());

  const codex = makeSimpleAdapter({
    agent: 'codex',
    catalog: makeCatalog('codex-default'),
  });
  const service = new PierService(
    [{ source: 'codex.000000000000000000000001', label: 'Codex', adapter: codex.adapter }],
    () => true,
  );
  const journal = new SendJournal(stateDir);
  const providers = new ProviderStore(stateDir, {});

  const onPluginEvents: PierEvent[] = [];
  const watchedEvents: PierEvent[] = [];
  let pluginHost: PierPluginServerHost | undefined;

  const listenerPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'test-quota-listener',
    name: 'Test Quota Listener',
    server(host) {
      pluginHost = host;
      host.onPluginEvent?.((event) => {
        if (event.type === 'quota.channel_exhausted' || event.type === 'quota.channel_recovered') {
          onPluginEvents.push(event);
        }
      });
      host.watchEvents(
        { types: ['quota.channel_exhausted', 'quota.channel_recovered'] },
        (batch) => {
          watchedEvents.push(...batch.events);
        },
      );
    },
  };

  const server = buildServer({
    service,
    journal,
    providers,
    quotaExhaustions,
    plugins: [listenerPlugin],
  });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => server.close());

  // Wait briefly for watchEvents initial tail cursor setup.
  await new Promise((resolve) => setTimeout(resolve, 60));

  // Record exhaustion -> emits quota.channel_exhausted.
  quotaExhaustions.record({
    agent: 'codex',
    providerId: 'native',
    modelGroup: 'flagship',
    code: 'usage_limit_exceeded',
    resetsAt: '2027-01-01T14:00:00.000Z',
    observedAt: '2027-01-01T12:00:00.000Z',
  });

  // Re-recording the exact same exhaustion snapshot must NOT spam duplicate events.
  quotaExhaustions.record({
    agent: 'codex',
    providerId: 'native',
    modelGroup: 'flagship',
    code: 'usage_limit_exceeded',
    resetsAt: '2027-01-01T14:00:00.000Z',
    observedAt: '2027-01-01T12:00:00.000Z',
  });

  assert.equal(pluginHost?.listQuotaExhaustions?.().length, 1);

  // Clear exhaustion -> emits quota.channel_recovered.
  now = Date.parse('2027-01-01T12:10:00.000Z');
  assert.equal(quotaExhaustions.clear('codex', 'native', 'turn_succeeded'), true);
  assert.equal(quotaExhaustions.clear('codex', 'native', 'turn_succeeded'), false);

  // Record short-TTL exhaustion and passively expire via listActive -> emits quota.channel_recovered (expired).
  quotaExhaustions.record({
    agent: 'codex',
    providerId: 'backup-gw',
    code: 'rate_limit_exceeded',
    observedAt: '2027-01-01T12:10:00.000Z',
  });
  now = Date.parse('2027-01-01T12:30:00.000Z');
  assert.deepEqual(quotaExhaustions.listActive(), []);

  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && (onPluginEvents.length < 4 || watchedEvents.length < 4)) {
    await new Promise((resolve) => setTimeout(resolve, 30));
  }

  assert.equal(onPluginEvents.length, 4);
  assert.equal(watchedEvents.length, 4);

  assert.equal(onPluginEvents[0]!.type, 'quota.channel_exhausted');
  assert.deepEqual(onPluginEvents[0]!.payload, {
    agent: 'codex',
    provider: 'native',
    modelGroup: 'flagship',
    reason: 'usage_limit_exceeded',
    resetsAt: '2027-01-01T14:00:00.000Z',
    observedAt: '2027-01-01T12:00:00.000Z',
  });

  assert.equal(onPluginEvents[1]!.type, 'quota.channel_recovered');
  assert.deepEqual(onPluginEvents[1]!.payload, {
    agent: 'codex',
    provider: 'native',
    modelGroup: 'flagship',
    reason: 'turn_succeeded',
    resetsAt: '2027-01-01T14:00:00.000Z',
    observedAt: '2027-01-01T12:10:00.000Z',
  });

  assert.equal(onPluginEvents[2]!.type, 'quota.channel_exhausted');
  assert.equal(onPluginEvents[2]!.payload?.provider, 'backup-gw');

  assert.equal(onPluginEvents[3]!.type, 'quota.channel_recovered');
  assert.equal(onPluginEvents[3]!.payload?.provider, 'backup-gw');
  assert.equal(onPluginEvents[3]!.payload?.reason, 'expired');

  // Verify PostgreSQL / PGlite EventStorage symmetry for publishCoreEvent.
  const pg = new PGlite();
  await pg.waitReady;
  t.after(() => pg.close());
  const pgRunner: EventPgRunner = {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await pg.query<T>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
    async transaction<T>(
      fn: (tx: {
        query<R extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ): Promise<{ rows: R[]; rowCount: number }>;
      }) => Promise<T>,
    ): Promise<T> {
      return pg.transaction(async (tx) =>
        fn({
          async query<R extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) {
            const res = await tx.query<R>(sql, params ? [...params] : undefined);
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
      await pg.close();
    },
  };
  await runPostgresMigrations((fn) => pgRunner.transaction(fn), 'public', [
    ...POSTGRES_MIGRATIONS,
    POSTGRES_EVENT_MIGRATION_V2,
    POSTGRES_EVENT_MIGRATION_V6,
    POSTGRES_EVENT_MIGRATION_V8,
    POSTGRES_EVENT_MIGRATION_V9,
    POSTGRES_EVENT_MIGRATION_V10,
    POSTGRES_EVENT_MIGRATION_V22,
  ]);
  const pgEvents = new PostgresEventStorage(pgRunner, postgresEventTables('public'));
  await pgEvents.init();
  const pgPublished = await pgEvents.publishCoreEvent({
    type: 'quota.channel_exhausted',
    agent: 'codex',
    resourceId: 'codex:native',
    payload: {
      agent: 'codex',
      provider: 'native',
      reason: 'usage_limit_exceeded',
      observedAt: '2027-01-01T12:00:00.000Z',
    },
  });
  assert.equal(pgPublished.type, 'quota.channel_exhausted');
  assert.equal(pgPublished.source, 'plugin');
  assert.equal(pgPublished.payload?.provider, 'native');
  const replayed = await pgEvents.replay(0);
  assert.ok(replayed.rows.some((r) => r.event.type === 'quota.channel_exhausted'));
});

test('fork-switch Git breakpoint collection: dirty repo, truncation, non-git, timeout, and E2E fork handoff', async (t) => {
  const repoDir = await mkdtemp(join(tmpdir(), 'pier-git-bp-repo-'));
  const nonGitDir = await mkdtemp(join(tmpdir(), 'pier-git-bp-plain-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-git-bp-state-'));
  t.after(async () => {
    await rm(repoDir, { recursive: true, force: true });
    await rm(nonGitDir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  });

  // 1. Real git repo with committed file, modified tracked file, and untracked file.
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'dev@example.com'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test Dev'], { cwd: repoDir });
  await writeFile(join(repoDir, 'app.ts'), 'export const version = 1;\n', 'utf8');
  await execFileAsync('git', ['add', 'app.ts'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'feat: initial checkpoint commit'], { cwd: repoDir });
  await writeFile(
    join(repoDir, 'app.ts'),
    'export const version = 2;\nexport const resumed = true;\n',
    'utf8',
  );
  await writeFile(join(repoDir, 'draft-notes.txt'), 'untracked work in progress\n', 'utf8');

  const bp = await collectSwitchGitBreakpoint(repoDir);
  assert.ok(bp, 'git breakpoint collected');
  assert.match(bp.latestCommit ?? '', /^[0-9a-f]{4,} feat: initial checkpoint commit$/);
  assert.match(bp.statusShort ?? '', /M app\.ts/);
  assert.match(bp.statusShort ?? '', /\?\? draft-notes\.txt/);
  assert.match(bp.diffStat ?? '', /app\.ts/);

  const detailStub: Detail = {
    acceptsImages: false,
    access: { mode: 'reply' },
    session: {
      id: 'codex.000000000000000000000001.s1',
      nativeId: 's1',
      agent: 'codex',
      title: 'Interrupted Worker',
      cwd: repoDir,
      updatedAt: '2027-01-01T12:00:00.000Z',
      activity: { state: 'failed' },
    },
    messages: [{ id: 'a1', role: 'assistant', text: 'Updated app.ts and paused on 429.' }],
  };
  const handoff = buildSwitchHandoffText(detailStub, 'Continue implementing tests', undefined, bp);
  assert.match(handoff, /工作区 Git 断点/);
  assert.match(handoff, /feat: initial checkpoint commit/);
  assert.match(handoff, /M app\.ts/);
  assert.match(handoff, /draft-notes\.txt/);
  assert.match(handoff, /Continue implementing tests/);

  // 2. Non-Git directory safely omitted.
  const skippedReasons: string[] = [];
  const plainBp = await collectSwitchGitBreakpoint(nonGitDir, {
    onSkip: (reason) => skippedReasons.push(reason),
  });
  assert.equal(plainBp, undefined);
  assert.ok(skippedReasons.length >= 1);
  const plainHandoff = buildSwitchHandoffText(detailStub, 'Continue', undefined, plainBp);
  assert.doesNotMatch(plainHandoff, /工作区 Git 断点/);

  // 3. Timeout protection safely omits without blocking or throwing.
  const timeoutSkipReasons: string[] = [];
  const slowRunner: SwitchGitRunner = async () => {
    const err = Object.assign(new Error('ETIMEDOUT'), { killed: true, code: 'ETIMEDOUT' });
    throw err;
  };
  const timedOutBp = await collectSwitchGitBreakpoint(repoDir, {
    timeoutMs: 100,
    runGit: slowRunner,
    onSkip: (reason) => timeoutSkipReasons.push(reason),
  });
  assert.equal(timedOutBp, undefined);
  assert.deepEqual(timeoutSkipReasons, ['timeout']);

  // 4. Oversized output is strictly bounded & truncated.
  const hugeLines = Array.from({ length: 80 }, (_, idx) => ` M src/file-${idx}.ts`).join('\n');
  const hugeRunner: SwitchGitRunner = async (_cwd, args) => {
    if (args[0] === 'rev-parse') return 'true\n';
    if (args[0] === 'status') return hugeLines;
    if (args[0] === 'diff') return hugeLines;
    if (args[0] === 'log') return 'abc1234 ' + 'x'.repeat(250);
    return '';
  };
  const boundedBp = await collectSwitchGitBreakpoint(repoDir, { runGit: hugeRunner });
  assert.ok(boundedBp?.statusShort?.includes('...(已截断)'));
  assert.ok((boundedBp?.statusShort?.split('\n').length ?? 0) <= 31);
  assert.ok(boundedBp?.diffStat?.includes('...(已截断)'));
  assert.ok((boundedBp?.latestCommit?.length ?? 0) <= 200);

  // 5. E2E cross-runtime fork injects git breakpoint into target runtime prompt.
  const codex = makeSimpleAdapter({
    agent: 'codex',
    catalog: makeCatalog('codex-default'),
    sessions: [
      {
        session: {
          nativeId: 'worker-1',
          cwd: repoDir,
          title: 'Git Worker',
          updatedAt: '2027-01-01T12:00:00.000Z',
          activity: { state: 'idle' },
        },
        messages: [{ id: 'a1', role: 'assistant', text: 'Halfway through refactor' }],
      },
    ],
  });
  const claude = makeSimpleAdapter({
    agent: 'claude',
    catalog: makeCatalog('claude-default'),
  });
  const service = new PierService(
    [
      { source: 'codex.000000000000000000000001', label: 'Codex', adapter: codex.adapter },
      { source: 'claude.000000000000000000000002', label: 'Claude', adapter: claude.adapter },
    ],
    () => true,
  );
  const journal = new SendJournal(stateDir);
  const providers = new ProviderStore(stateDir, {});
  const app = buildServer({ service, journal, providers, plugins: [] });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  const client = new PierClient({ baseUrl, token: journal.token });
  let sourceId = '';
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const listed = await client.list();
    const found = listed.sessions.find((s) => s.nativeId === 'worker-1');
    if (found) {
      sourceId = found.id;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(sourceId, 'source session discovered');

  const receipt = await client.fork(sourceId, randomUUID(), {
    agent: 'claude',
    text: 'Finish remaining changes',
  });
  assert.ok(receipt.sessionId);
  assert.equal(claude.created.length, 1);
  assert.match(claude.created[0]!.text, /工作区 Git 断点/);
  assert.match(claude.created[0]!.text, /feat: initial checkpoint commit/);
  assert.match(claude.created[0]!.text, /M app\.ts/);
  assert.match(claude.created[0]!.text, /draft-notes\.txt/);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type Session,
} from '../../../packages/core/src/index.ts';
import { PierService } from '../../../packages/core/src/service.ts';
import { PierClient } from '../../../packages/sdk/src/index.ts';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import {
  MEMORY_BUDGET_THRESHOLDS,
  buildGlobalMemoryCompactPrompt,
  buildMatterMemoryCompactPrompt,
  computeGlobalMemoryBudget,
  computeMatterMemoryBudget,
  computeMemoryBudgetRatio,
  createMattersPlugin,
  GlobalMemoryClient,
  MattersClient,
} from '../src/index.ts';
import {
  buildGlobalCompactTargets,
  buildMatterCompactTargets,
} from '../src/web/memory-compact-targets.ts';

function makeEntries(count: number, contentLen: number, title = 't') {
  return Array.from({ length: count }, (_, idx) => ({
    title: `${title}${idx}`.slice(0, title.length),
    content: 'x'.repeat(contentLen),
  }));
}

test('computeMatterMemoryBudget computes own + inherited counts, chars, and soft levels', () => {
  const empty = computeMatterMemoryBudget({ own: [], ancestors: [] });
  assert.deepEqual(empty, {
    count: 0,
    totalChars: 0,
    softMaxCount: MEMORY_BUDGET_THRESHOLDS.matter.softMaxCount,
    softMaxChars: MEMORY_BUDGET_THRESHOLDS.matter.softMaxChars,
    level: 'ok',
  });

  // 11 entries with small text (< 75% of 15 and < 75% of 8000) -> ok
  const belowWarnCount = computeMatterMemoryBudget({
    own: makeEntries(8, 20, 'abcd'),
    ancestors: [{ entries: makeEntries(3, 20, 'abcd') }],
  });
  assert.equal(belowWarnCount.count, 11);
  assert.equal(belowWarnCount.totalChars, 11 * 24);
  assert.equal(belowWarnCount.level, 'ok');

  // 12 entries (80% >= 75%) -> warn
  const warnByCount = computeMatterMemoryBudget({
    own: makeEntries(10, 10, 'ab'),
    ancestors: [{ entries: makeEntries(2, 10, 'ab') }],
  });
  assert.equal(warnByCount.count, 12);
  assert.equal(warnByCount.level, 'warn');

  // 2 entries totaling exactly 6,000 chars (75% of 8,000) -> warn
  const warnByChars = computeMatterMemoryBudget({
    own: [{ title: '1234', content: 'a'.repeat(2996) }],
    ancestors: [{ entries: [{ title: '5678', content: 'b'.repeat(2996) }] }],
  });
  assert.equal(warnByChars.count, 2);
  assert.equal(warnByChars.totalChars, 6000);
  assert.equal(warnByChars.level, 'warn');
  assert.equal(computeMemoryBudgetRatio(warnByChars), 0.75);

  // 15 entries -> high
  const highByCount = computeMatterMemoryBudget({ own: makeEntries(15, 5, 'a') });
  assert.equal(highByCount.count, 15);
  assert.equal(highByCount.level, 'high');

  // 1 entry of 8,000 chars -> high
  const highByChars = computeMatterMemoryBudget({
    own: [{ title: '12345', content: 'z'.repeat(7995) }],
  });
  assert.equal(highByChars.totalChars, 8000);
  assert.equal(highByChars.level, 'high');

  // Far over budget still computes smoothly without blocking
  const huge = computeMatterMemoryBudget({ own: makeEntries(25, 1000, 'title') });
  assert.equal(huge.count, 25);
  assert.equal(huge.totalChars, 25 * 1005);
  assert.equal(huge.level, 'high');
});

test('computeGlobalMemoryBudget uses 12/6000 soft limits and excludes deleted tombstones', () => {
  const active = makeEntries(8, 100, 'rule');
  const deleted = [
    { title: 'old-1', content: 'x'.repeat(5000), deletedAt: '2026-12-23T00:00:00Z' },
    { title: 'old-2', content: 'y'.repeat(5000), deletedAt: '2026-12-23T00:00:00Z' },
  ];
  const okBudget = computeGlobalMemoryBudget([...active, ...deleted]);
  assert.equal(okBudget.count, 8);
  assert.equal(okBudget.totalChars, 8 * 104);
  assert.equal(okBudget.softMaxCount, 12);
  assert.equal(okBudget.softMaxChars, 6000);
  assert.equal(okBudget.level, 'ok');

  // 9 entries (9/12 = 0.75) -> warn
  const warnByCount = computeGlobalMemoryBudget(makeEntries(9, 10, 'r'));
  assert.equal(warnByCount.level, 'warn');

  // 4500 chars (4500/6000 = 0.75) -> warn
  const warnByChars = computeGlobalMemoryBudget([{ title: 'rule', content: 'a'.repeat(4496) }]);
  assert.equal(warnByChars.totalChars, 4500);
  assert.equal(warnByChars.level, 'warn');

  // 12 entries -> high
  const highByCount = computeGlobalMemoryBudget(makeEntries(12, 5, 'r'));
  assert.equal(highByCount.level, 'high');

  // 6000 chars -> high
  const highByChars = computeGlobalMemoryBudget([{ title: 'rule', content: 'a'.repeat(5996) }]);
  assert.equal(highByChars.level, 'high');
});

test('compact prompt builders emit bilingual actionable instructions with safety guardrails', () => {
  const matterBudget = computeMatterMemoryBudget({
    own: makeEntries(12, 400, 'note'),
    ancestors: [{ entries: makeEntries(4, 500, 'root') }],
  });
  assert.equal(matterBudget.level, 'high');

  const matterZh = buildMatterMemoryCompactPrompt({
    matterId: 'm-123',
    matterTitle: 'AI Pier 核心架构',
    budget: matterBudget,
    ownCount: 12,
    inheritedCount: 4,
    locale: 'zh',
  });
  assert.match(matterZh, /AI Pier 核心架构/);
  assert.match(matterZh, /matterId=m-123/);
  assert.match(matterZh, /16\/15/);
  assert.match(matterZh, /自有 12 \+ 继承上级 4|自有 12 条 \+ 继承上级 4 条/);
  assert.match(matterZh, /matter_context/);
  assert.match(matterZh, /切勿擅自静默丢失重要历史结论/);
  assert.match(matterZh, /matter_memory_upsert/);

  const matterEn = buildMatterMemoryCompactPrompt({
    matterId: 'm-123',
    matterTitle: 'AI Pier Core',
    budget: matterBudget,
    ownCount: 12,
    inheritedCount: 4,
    locale: 'en',
  });
  assert.match(matterEn, /AI Pier Core/);
  assert.match(matterEn, /16\/15 entries/);
  assert.match(matterEn, /12 own \+ 4 inherited/);
  assert.match(matterEn, /Never silently drop important historical conclusions/);
  assert.match(matterEn, /matter_memory_upsert/);

  const globalBudget = computeGlobalMemoryBudget(makeEntries(10, 650, 'rule'));
  assert.equal(globalBudget.level, 'high');

  const globalZh = buildGlobalMemoryCompactPrompt({ budget: globalBudget, locale: 'zh' });
  assert.match(globalZh, /全局公共记忆/);
  assert.match(globalZh, /10\/12/);
  assert.match(globalZh, /matter_global_memory_list/);
  assert.match(globalZh, /切勿擅自静默丢失重要约定/);
  assert.match(globalZh, /matter_global_memory_upsert/);

  const globalEn = buildGlobalMemoryCompactPrompt({ budget: globalBudget, locale: 'en' });
  assert.match(globalEn, /Global Shared Memory/);
  assert.match(globalEn, /10\/12 active entries/);
  assert.match(globalEn, /matter_global_memory_list/);
  assert.match(globalEn, /Never silently discard important rules/);
});

test('target resolution helpers prioritize preferred coordinator, filter offline sessions, and support empty fallback', () => {
  const baseSession = (id: string, title: string, extra: Partial<Session> = {}): Session => ({
    id,
    nativeId: id,
    agent: 'codex',
    title,
    cwd: '/tmp',
    updatedAt: '2026-12-23T10:00:00.000Z',
    activity: { state: 'idle' },
    ...extra,
  });

  const sCoordA = baseSession('s-coord-a', 'Lead A', { updatedAt: '2026-12-23T11:00:00.000Z' });
  const sCoordOffline = baseSession('s-coord-off', 'Offline Lead', {
    device: { id: 'dev1', name: 'Remote', online: false },
  });
  const sOpen = baseSession('s-open', 'Current Thread', { updatedAt: '2026-12-23T12:00:00.000Z' });
  const sOther = baseSession('s-other', 'Other Thread', { updatedAt: '2026-12-23T09:00:00.000Z' });

  const matterTargets = buildMatterCompactTargets(
    [
      {
        matterId: 'm1',
        sessionId: 's-coord-a',
        title: 'Lead A',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        indexStatus: 'fresh',
        dirty: false,
        roleIntroduced: true,
      },
      {
        matterId: 'm1',
        sessionId: 's-coord-off',
        title: 'Offline Lead',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        indexStatus: 'fresh',
        dirty: false,
        roleIntroduced: true,
      },
    ],
    new Map([
      [sCoordA.id, sCoordA],
      [sCoordOffline.id, sCoordOffline],
    ]),
  );
  assert.deepEqual(
    matterTargets.map((t) => t.sessionId),
    ['s-coord-a'],
  );

  const globalRoute = buildGlobalCompactTargets({
    sessions: [sOther, sOpen, sCoordOffline, sCoordA],
    selectedSessionId: 's-open',
    preferredCoordinatorId: 's-coord-a',
    syncStatuses: [
      {
        sessionId: 's-coord-a',
        sessionTitle: 'Lead A',
        matterId: 'm1',
        matterTitle: 'Core',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        seenRevision: 1,
        latestRelevantRevision: 1,
        pendingCount: 0,
        synced: true,
        running: false,
      },
    ],
    isEn: false,
  });
  assert.deepEqual(
    globalRoute.targets.map((t) => t.sessionId),
    ['s-coord-a', 's-open', 's-other'],
  );
  assert.equal(globalRoute.defaultTargetId, 's-coord-a');
  assert.match(globalRoute.targets[0]!.label, /主控.*Lead A.*Core/);
  assert.match(globalRoute.targets[1]!.label, /当前会话.*Current Thread/);

  const emptyGlobal = buildGlobalCompactTargets({
    sessions: [sCoordOffline],
    isEn: true,
  });
  assert.deepEqual(emptyGlobal, { targets: [], defaultTargetId: '' });
});

test('HTTP memory endpoints expose read-only budget summaries and never hard-block writes', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-mem-budget-'));
  const sessions = new Map<string, NativeSession>();
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const s = sessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', 'Not found', 404);
      return s;
    },
    async read(nativeId) {
      const s = await this.lookup(nativeId);
      return {
        session: s,
        messages: [],
        turns: [],
        access: { mode: 'reply' },
      };
    },
    async send(nativeId) {
      await this.lookup(nativeId);
      return { nativeId, turnId: `t-${randomUUID().slice(0, 6)}` };
    },
  };

  const service = new PierService([{ adapter, source: stateDir }], () => true);
  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service,
    journal,
    plugins: [createMattersPlugin({ coalesceMs: 20 })],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(api);
  const globalMemory = new GlobalMemoryClient(api);

  t.after(async () => {
    await app.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  // 1. Matter memory endpoint includes inherited + own budget and never blocks over soft limits
  const parent = await matters.createMatter({ title: 'Parent Program' });
  const child = await matters.createMatter({ title: 'Child Stream', parentId: parent.id });

  await matters.upsertMatterMemory(parent.id, {
    key: 'parent-arch',
    title: 'Parent Architecture',
    content: 'P'.repeat(4000),
  });
  for (let i = 1; i <= 15; i += 1) {
    await matters.upsertMatterMemory(child.id, {
      key: `rule-${i}`,
      title: `Rule ${i}`,
      content: 'C'.repeat(300),
    });
  }

  const childMemory = await matters.getMatterMemory(child.id);
  assert.ok(childMemory.budget, 'GET /api/matters/:id/memory must include read-only budget');
  assert.equal(childMemory.budget.count, 16);
  assert.equal(childMemory.budget.softMaxCount, 15);
  assert.equal(childMemory.budget.softMaxChars, 8000);
  assert.equal(childMemory.budget.level, 'high');
  assert.ok(childMemory.budget.totalChars > 8000);

  // Writing beyond the soft limit still succeeds cleanly (zero hard blocking)
  const extraEntry = await matters.upsertMatterMemory(child.id, {
    key: 'rule-16',
    title: 'Rule 16',
    content: 'Still allowed past soft budget.',
  });
  assert.equal(extraEntry.key, 'rule-16');

  // 2. Global memory endpoint includes active-only budget and never blocks over soft limits
  for (let i = 1; i <= 13; i += 1) {
    await globalMemory.upsert(`global-rule-${i}`, {
      title: `Global Rule ${i}`,
      content: 'G'.repeat(500),
    });
  }
  await globalMemory.remove('global-rule-13');

  const listed = await globalMemory.list({ includeDeleted: true });
  assert.ok(listed.budget, 'GET /api/plugins/matters/global-memory must include read-only budget');
  assert.equal(listed.budget.count, 12, 'deleted tombstone must not inflate active budget count');
  assert.equal(listed.budget.softMaxCount, 12);
  assert.equal(listed.budget.softMaxChars, 6000);
  assert.equal(listed.budget.level, 'high');
});

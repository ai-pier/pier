import assert from 'node:assert/strict';
import test from 'node:test';
import type { AttentionItem, Session } from '@ai-pier/core';
import type { SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  buildBuildingSessionsDetail,
  formatRelativeTime,
  isMeaningfulDeliverySummary,
} from '../src/building-sessions.ts';
import {
  filterSnapshotByScope,
  resolveEffectiveReadyTab,
  resolveEffectiveWorldScope,
} from '../src/inspector-helpers.ts';
import type { WorldSnapshot } from '../src/model.ts';

test('isMeaningfulDeliverySummary filters boilerplate turn/tool strings and preserves real summaries', () => {
  assert.equal(isMeaningfulDeliverySummary('Turn delivered'), false);
  assert.equal(isMeaningfulDeliverySummary('turn delivered'), false);
  assert.equal(isMeaningfulDeliverySummary('Approval cleared'), false);
  assert.equal(isMeaningfulDeliverySummary('Completed via call_mcp_tool'), false);
  assert.equal(isMeaningfulDeliverySummary('Completed via edit_file'), false);
  assert.equal(isMeaningfulDeliverySummary('   '), false);
  assert.equal(isMeaningfulDeliverySummary(undefined), false);

  assert.equal(isMeaningfulDeliverySummary('Fixed quota merge for Agy App + CLI'), true);
  assert.equal(isMeaningfulDeliverySummary('正在排查容器冷启动超时问题'), true);
});

test('formatRelativeTime renders clean zh and en recency labels', () => {
  const now = Date.parse('2026-12-26T10:00:00Z');
  assert.equal(formatRelativeTime('2026-12-26T09:59:40Z', now, false), '刚刚');
  assert.equal(formatRelativeTime('2026-12-26T09:59:40Z', now, true), 'just now');
  assert.equal(formatRelativeTime('2026-12-26T09:48:00Z', now, false), '12分钟前');
  assert.equal(formatRelativeTime('2026-12-26T07:00:00Z', now, false), '3小时前');
  assert.equal(formatRelativeTime('2026-12-24T10:00:00Z', now, true), '2d ago');
});

test('buildBuildingSessionsDetail returns all leads, pending approvals, active, and idle sessions beyond canvas sprite cap', () => {
  const now = Date.parse('2026-12-26T10:00:00Z');
  const sessions: Session[] = [];
  const topology = new Map<string, SessionTopologyInfo>();
  const attentionItems: AttentionItem[] = [];

  for (let i = 0; i < 20; i += 1) {
    const id = `agy.src.alpha-${i}`;
    const isLead = i === 0 || i === 1;
    const isApproval = i >= 2 && i < 8; // 6 pending approvals
    const isWorking = i >= 8 && i < 12; // 4 running children
    sessions.push({
      id,
      nativeId: `alpha-${i}`,
      agent: i % 2 === 0 ? 'agy' : 'codex',
      agentLabel: i % 2 === 0 ? 'Agy CLI' : 'Codex',
      title: isLead
        ? `Alpha 主控 #${i + 1}`
        : isApproval
          ? `待拍板任务 #${i}`
          : isWorking
            ? `运行中子会话 #${i}`
            : `空闲会话 #${i}`,
      cwd: '/tmp/alpha',
      updatedAt: new Date(now - i * 60_000).toISOString(),
      activity: {
        state: isApproval ? 'waiting-approval' : isWorking ? 'running' : 'idle',
        ...(isWorking && { focus: { text: `正在验证模块 #${i}` } }),
      },
    });
    topology.set(id, {
      groupId: 'matter-alpha',
      groupTitle: '核心发布主控组',
      role: isLead ? 'lead' : 'managed_child',
      isManagedChild: !isLead,
    });
    if (isApproval) {
      attentionItems.push({
        id: `attn-${i}`,
        source: 'core',
        reason: 'waiting-approval',
        severity: 'warning',
        sessionId: id,
        title: '需要批准执行部署命令',
        summary: `请确认是否执行模块 #${i} 的变更`,
        at: new Date(now - i * 30_000).toISOString(),
      });
    }
  }
  // Unrelated matter session must NOT leak into matter-alpha
  sessions.push({
    id: 'agy.src.other-0',
    nativeId: 'other-0',
    agent: 'agy',
    agentLabel: 'Agy CLI',
    title: 'Other Matter Lead',
    cwd: '/tmp/other',
    updatedAt: new Date(now).toISOString(),
    activity: { state: 'running' },
  });
  topology.set('agy.src.other-0', {
    groupId: 'matter-other',
    groupTitle: 'Other Matter',
    role: 'lead',
  });

  const detail = buildBuildingSessionsDetail({
    groupKey: 'group:matter-alpha',
    sessions,
    topology,
    attentionItems,
    queueCounts: new Map(),
    nowMs: now,
  });

  assert.equal(detail.totalSessions, 20);
  assert.equal(detail.truncated, false);
  assert.equal(detail.workers.length, 20);
  assert.equal(detail.counts.leads, 2);
  assert.equal(detail.counts.attention, 6);
  assert.equal(detail.counts.working, 4);
  assert.ok(detail.workers.every((w) => w.sessionId.startsWith('agy.src.alpha-')));
  // Every pending approval carries its real attentionSummary
  const approvals = detail.workers.filter((w) => w.state === 'approval');
  assert.equal(approvals.length, 6);
  assert.ok(approvals.every((w) => w.attentionSummary?.includes('请确认是否执行模块')));
});

test('scope and quick-drawer tab dynamically respect topology/lead plugin ON vs OFF without dead lead UI', () => {
  // Topology/Matters plugin ON (hasLeadRoles = true)
  assert.equal(resolveEffectiveWorldScope(true, null), 'leads');
  assert.equal(resolveEffectiveWorldScope(true, 'leads'), 'leads');
  assert.equal(resolveEffectiveWorldScope(true, 'all'), 'all');
  assert.equal(resolveEffectiveReadyTab(true, 'leads'), 'leads');
  assert.equal(resolveEffectiveReadyTab(true, 'active'), 'leads');
  assert.equal(resolveEffectiveReadyTab(true, 'ready'), 'ready');

  // Topology/Matters plugin turned OFF / not installed (hasLeadRoles = false)
  // Saved 'leads' preference must cleanly degrade to 'active' (never stuck on empty Leads-only mode!)
  assert.equal(resolveEffectiveWorldScope(false, null), 'active');
  assert.equal(resolveEffectiveWorldScope(false, 'leads'), 'active');
  assert.equal(resolveEffectiveWorldScope(false, 'all'), 'all');
  assert.equal(resolveEffectiveReadyTab(false, 'leads'), 'active');
  assert.equal(resolveEffectiveReadyTab(false, 'active'), 'active');
  assert.equal(resolveEffectiveReadyTab(false, 'attention'), 'attention');
  assert.equal(resolveEffectiveReadyTab(false, null), null);
});

test('filterSnapshotByScope(leads) strips all non-lead workers, non-lead cooldowns, and standalone buildings', () => {
  const nowIso = new Date().toISOString();
  const baseSnap = {
    generatedAt: nowIso,
    revision: 1,
    buildings: [
      {
        id: 'group:m1',
        groupKey: 'group:m1',
        title: 'Core Matter',
        kind: 'matter',
        level: 3,
        growthXp: 400,
        nextLevelXp: 800,
        growthProgress: 0.5,
        ageDays: 4,
        completedTurns: 10,
        gridX: 8,
        gridY: 8,
        customPlaced: false,
        workers: [
          {
            sessionId: 's-lead',
            title: 'Core Lead',
            agent: 'codex',
            agentLabel: 'Codex',
            role: 'lead',
            state: 'idle',
            unread: true,
            queuedCount: 0,
            hasAttention: false,
            updatedAt: nowIso,
          },
          {
            sessionId: 's-sub-cd',
            title: 'Cooling Worker',
            agent: 'codex',
            agentLabel: 'Codex',
            role: 'member',
            state: 'cooldown',
            cooldownResetsAt: new Date(Date.now() + 600_000).toISOString(),
            queuedCount: 2,
            hasAttention: false,
            updatedAt: nowIso,
          },
        ],
        totalSessions: 2,
        activeCount: 0,
        attentionCount: 0,
        queuedCount: 2,
        cooldownCount: 1,
        status: 'cooldown',
        updatedAt: nowIso,
      },
      {
        id: 'cwd:/tmp/standalone',
        groupKey: 'cwd:/tmp/standalone',
        title: 'Standalone',
        kind: 'workspace',
        level: 1,
        growthXp: 20,
        nextLevelXp: 120,
        growthProgress: 0.1,
        ageDays: 1,
        completedTurns: 0,
        gridX: 15,
        gridY: 8,
        customPlaced: false,
        workers: [
          {
            sessionId: 's-alone',
            title: 'Standalone Worker',
            agent: 'codex',
            agentLabel: 'Codex',
            role: 'member',
            state: 'working',
            queuedCount: 0,
            hasAttention: false,
            updatedAt: nowIso,
          },
        ],
        totalSessions: 1,
        activeCount: 1,
        attentionCount: 0,
        queuedCount: 0,
        cooldownCount: 0,
        status: 'active',
        updatedAt: nowIso,
      },
    ],
    totals: {
      totalSessions: 3,
      renderedWorkers: 3,
      totalBuildings: 2,
      renderedBuildings: 2,
      activeWorkers: 1,
      attentionCount: 0,
      queuedMessages: 2,
      cooldownReactors: 1,
      onlineDevices: 1,
      leadCount: 1,
      workingLeads: 0,
      unreadLeads: 1,
    },
  } as unknown as WorldSnapshot;

  const filtered = filterSnapshotByScope(baseSnap, 'leads')!;
  assert.equal(filtered.buildings.length, 1);
  assert.equal(filtered.buildings[0]?.id, 'group:m1');
  assert.equal(filtered.buildings[0]?.workers.length, 1);
  assert.equal(filtered.buildings[0]?.workers[0]?.role, 'lead');
  assert.equal(filtered.buildings[0]?.cooldownCount, 0);
  assert.equal(filtered.buildings[0]?.queuedCount, 0);
  assert.equal(filtered.buildings[0]?.status, 'idle');
  assert.equal(filtered.totals.cooldownReactors, 0);
  assert.equal(filtered.totals.renderedWorkers, 1);
});

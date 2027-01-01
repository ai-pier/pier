import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import {
  formatCompactReceiptFields,
  normalizeDeliveryReceipt,
  receiptNeedsDeepRead,
} from '../src/delivery-receipt.ts';
import { formatMatterCallbackEnvelope, parseMatterCallbackEnvelope } from '../src/model.ts';
import { formatHandoverCard, handoverCoordinatorRequestSchema } from '../src/handover-types.ts';
import { executeCoordinatorHandover } from '../src/handover.ts';
import { MattersStore } from '../src/store.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';

test('delivery receipt normalization, anomaly classification, and compact callback envelope formatting', () => {
  const clean = normalizeDeliveryReceipt({
    outcome: 'ready',
    commitSha: '1234567890abcdef123456',
    branch: 'feat/matters-opt',
    changedFilesCount: 7,
    testStatus: 'passed',
    testSummary: '42 passed',
    findings: { p0: 0, p1: 0, p2: 2 },
    artifacts: ['src/delivery-receipt.ts', { path: 'src/context-pack.ts', note: 'packs' }],
    nextAction: 'Ready to accept',
  });
  assert.ok(clean);
  assert.equal(receiptNeedsDeepRead(clean), false);
  const fields = formatCompactReceiptFields(clean);
  assert.ok(fields.includes('outcome=ready'));
  assert.ok(fields.includes('commit=1234567890ab'));
  assert.ok(fields.includes('files=7'));
  assert.ok(fields.includes('findings=P0:0/P1:0/P2:2'));

  assert.equal(receiptNeedsDeepRead({ outcome: 'ready', testStatus: 'failed' }), true);
  assert.equal(receiptNeedsDeepRead({ outcome: 'blocked' }), true);
  assert.equal(receiptNeedsDeepRead({ outcome: 'ready', findings: { p0: 0, p1: 1 } }), true);
  assert.equal(receiptNeedsDeepRead(undefined), true);
  // P2-04: auxiliary-only receipts (branch only, or outcome without core evidence) must NOT be treated as complete
  assert.equal(receiptNeedsDeepRead({ branch: 'feat/only-branch' }), true);
  assert.equal(receiptNeedsDeepRead({ outcome: 'ready', branch: 'feat/no-evidence' }), true);
  assert.equal(receiptNeedsDeepRead({ outcome: 'ready', changedFilesCount: 3 }), true);
  assert.equal(receiptNeedsDeepRead({ outcome: 'ready', commitSha: 'abc1234' }), false);

  const branchOnlyEnvelope = formatMatterCallbackEnvelope([
    {
      delegationId: 'del-branch-only',
      childSessionId: 'codex.child-branch',
      childTitle: 'Branch Only',
      matterId: 'm1',
      matterTitle: 'Core',
      goal: 'Partial update',
      status: 'reviewing',
      autoRounds: 1,
      maxAutoRounds: 5,
      digest: 'Pushed branch only.',
      receipt: { branch: 'feat/wip' },
    },
  ]);
  assert.match(branchOnlyEnvelope, /详查用 session_read/);
  assert.doesNotMatch(branchOnlyEnvelope, /回执齐全可直接决策/);

  const cleanEnvelope = formatMatterCallbackEnvelope([
    {
      delegationId: 'del-1',
      childSessionId: 'codex.child-1',
      childTitle: 'Worker A',
      matterId: 'm1',
      matterTitle: 'Core',
      goal: 'Ship receipt module',
      status: 'reviewing',
      autoRounds: 1,
      maxAutoRounds: 5,
      digest: 'Done implementing receipt module.',
      receipt: clean,
    },
  ]);
  const parsed = parseMatterCallbackEnvelope(cleanEnvelope);
  assert.equal(parsed.isCallback, true);
  assert.equal(parsed.items[0]?.childSessionId, 'codex.child-1');
  assert.match(cleanEnvelope, /outcome=ready \| commit=1234567890ab/);
  assert.match(cleanEnvelope, /回执齐全可直接决策/);
  // Compact single-line footer (no multi-line numbered boilerplate)
  assert.equal(parsed.body.split('\n').length, 1);

  const urgentEnvelope = formatMatterCallbackEnvelope([
    {
      delegationId: 'del-2',
      childSessionId: 'codex.child-2',
      childTitle: 'Worker B',
      matterId: 'm1',
      matterTitle: 'Core',
      goal: 'Run migration',
      status: 'waiting-approval',
      autoRounds: 1,
      maxAutoRounds: 5,
      digest: 'Waiting on approval',
      escalationReason: 'Need schema sign-off',
      receipt: { outcome: 'blocked', findings: { p0: 1 } },
    },
  ]);
  assert.match(urgentEnvelope, /waiting-approval 禁代批/);
  assert.match(urgentEnvelope, /含待拍板\/升级项/);
  const urgentBody = parseMatterCallbackEnvelope(urgentEnvelope).body;
  assert.equal(urgentBody.split('\n').length, 1);
  assert.ok(urgentBody.length <= 100);
});

test('CallbackDelivery includes persisted child delivery receipt in woken supervisor message', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-receipt-cb-'));
  const store = new MattersStore(dir);
  try {
    const matter = store.createMatter({ title: 'Receipt Wake' });
    const del = store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'lead',
      childSessionId: 'worker',
      goal: 'Add receipt support',
    });
    store.updateSessionIndex('worker', {
      summary: 'Implemented receipt',
      receipt: {
        outcome: 'ready',
        commitSha: 'deadbeef1234',
        testStatus: 'passed',
        nextAction: 'Merge after review',
      },
      indexedSessionUpdatedAt: '2026-12-22T05:00:00.000Z',
    });
    store.transitionDelegation(del.id, {
      status: 'reviewing',
      pendingCallback: true,
      lastChildActivity: 'idle',
      autoRounds: 1,
    });

    const sent: string[] = [];
    const mkSession = (id: string): Session => ({
      id,
      nativeId: id,
      cwd: dir,
      agent: 'codex',
      updatedAt: '2026-12-22T05:01:00.000Z',
      activity: { state: 'idle' },
      title: id,
    });
    const host: Partial<PierPluginServerHost> = {
      async listSessions() {
        return { sessions: [mkSession('lead'), mkSession('worker')], issues: [] };
      },
      async readSession(id) {
        return {
          session: mkSession(id),
          acceptsImages: false,
          access: { mode: 'reply' },
          messages: [{ id: 'm1', role: 'assistant', text: 'All checks passed.' }],
        };
      },
      async sendSystemMessage(_sessionId, text) {
        sent.push(text);
        return { nativeId: 'lead' };
      },
      emitPluginEvent() {},
      notifyWorkspaceChange() {},
      log() {},
    };
    const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
      coalesceMs: 10,
    });
    try {
      await engine.flushSupervisor('lead');
      assert.equal(sent.length, 1);
      assert.match(sent[0], /outcome=ready/);
      assert.match(sent[0], /commit=deadbeef1234/);
      assert.match(sent[0], /tests=passed/);
      assert.match(sent[0], /next="Merge after review"/);
      assert.match(sent[0], /回执齐全可直接决策/);
    } finally {
      engine.close();
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Handover 2.0 card embeds rich memory highlights, receipts, decisions, worktrees, artifacts and respects maxCardChars budget', async () => {
  // Backward compatibility: minimal payload still passes schema
  assert.equal(
    handoverCoordinatorRequestSchema.safeParse({ toSessionId: 'new-lead' }).success,
    true,
  );

  const dir = await mkdtemp(join(tmpdir(), 'pier-handover-v2-'));
  const store = new MattersStore(dir);
  try {
    const parent = store.createMatter({ title: 'Platform' });
    store.upsertMemory(parent.id, {
      key: 'architecture',
      title: 'Architecture Invariants',
      content: 'Single source of truth across SQLite and Postgres.',
    });
    const childMatter = store.createMatter({
      title: 'Matters Optimization',
      parentId: parent.id,
      summary: 'Ship 5 token & dispatch optimizations',
    });
    store.upsertMemory(childMatter.id, {
      key: 'preferences',
      title: 'Team Preferences',
      content: 'Run tests serially with --test-concurrency=1.',
    });
    store.upsertMemory(childMatter.id, {
      key: 'decisions',
      title: 'Key Decisions',
      content: 'Default callbackBatchWindowMs=0 for backward compatibility.',
    });
    store.assignSession(childMatter.id, {
      sessionId: 'old-lead',
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    const del = store.createDelegation({
      matterId: childMatter.id,
      supervisorSessionId: 'old-lead',
      childSessionId: 'worker-1',
      goal: 'Implement context packs',
    });
    store.updateSessionIndex('worker-1', {
      summary: 'Context packs done',
      receipt: {
        outcome: 'ready',
        commitSha: '99aabbcc1122',
        branch: 'feat/context-packs',
        testStatus: 'passed',
        artifacts: [{ path: 'plugins/matters/src/context-pack.ts', note: 'core module' }],
      },
      indexedSessionUpdatedAt: '2026-12-22T05:00:00.000Z',
    });

    const sent: Array<{ sessionId: string; text: string }> = [];
    const host: Partial<PierPluginServerHost> = {
      async listSessions() {
        return {
          sessions: [
            {
              id: 'old-lead',
              nativeId: 'old-lead',
              cwd: '/repo/main',
              agent: 'codex',
              updatedAt: '2026-12-22T05:00:00.000Z',
              activity: { state: 'idle' },
              title: 'Old Lead',
            },
            {
              id: 'new-lead',
              nativeId: 'new-lead',
              cwd: '/repo/main',
              agent: 'codex',
              updatedAt: '2026-12-22T05:00:00.000Z',
              activity: { state: 'idle' },
              title: 'New Lead',
            },
            {
              id: 'worker-1',
              nativeId: 'worker-1',
              cwd: '/repo/wt-context-packs',
              agent: 'codex',
              updatedAt: '2026-12-22T05:00:00.000Z',
              activity: { state: 'idle' },
              title: 'Worker 1',
            },
          ],
          issues: [],
        };
      },
      async sendSystemMessage(sessionId, text) {
        sent.push({ sessionId, text });
        return { nativeId: sessionId };
      },
      emitPluginEvent() {},
      notifyWorkspaceChange() {},
      log() {},
    };

    const res = await executeCoordinatorHandover(
      { store, host: host as PierPluginServerHost },
      childMatter.id,
      {
        toSessionId: 'new-lead',
        note: 'Rotating coordinator before context fills',
        openDecisions: ['Choose default batch window for high-fanout tracks'],
        activeArtifacts: ['docs/matters.md'],
        worktrees: ['/repo/wt-extra'],
      },
    );
    assert.equal(res.transferredDelegations.length, 1);
    assert.equal(res.transferredDelegations[0].id, del.id);
    const card = sent.find((m) => m.sessionId === 'new-lead')?.text ?? '';
    assert.match(card, /<pier-matter-handover>/);
    assert.match(card, /open_decisions=1/);
    assert.match(card, /Choose default batch window/);
    assert.match(card, /memory_highlights=3/);
    assert.match(card, /preferences \(Team Preferences\): Run tests serially/);
    assert.match(card, /architecture \(Architecture Invariants\) \[inherited\]/);
    assert.match(card, /receipt="outcome=ready; commit=99aabbcc1122/);
    assert.match(card, /worktrees=/);
    assert.match(card, /\/repo\/wt-context-packs/);
    assert.match(card, /branch:feat\/context-packs/);
    assert.match(card, /active_artifacts=/);
    assert.match(card, /plugins\/matters\/src\/context-pack\.ts \(core module\)/);

    // Budget enforcement test: card strictly obeys maxCardChars even with huge payload
    const bounded = formatHandoverCard({
      matterId: 'm1',
      matterTitle: 'Huge Matter',
      toSessionId: 'new-lead',
      demotedCoordinatorIds: ['old-lead'],
      memoryKeys: ['preferences', 'decisions', 'architecture'],
      memorySummaries: Array.from({ length: 6 }, (_, i) => ({
        key: `mem-${i}`,
        title: `Memory ${i}`,
        preview: 'x'.repeat(200),
      })),
      transferredDelegations: Array.from({ length: 15 }, (_, i) => ({
        id: `del-${i}`,
        matterId: 'm1',
        supervisorSessionId: 'new-lead',
        childSessionId: `child-${i}`,
        goal: `Goal number ${i} with substantial description text to exceed budget`,
        status: 'active',
        autoRounds: 1,
        maxAutoRounds: 10,
        inputRev: 1,
        escalationRevision: 0,
        pendingCallback: false,
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
      })),
      recentCompletedMembers: [],
      openDecisions: ['Decision 1', 'Decision 2'],
      maxCardChars: 1100,
    });
    assert.ok(
      bounded.length <= 1100,
      `Expected handover card length <= 1100, got ${bounded.length}`,
    );
    assert.match(bounded, /<pier-matter-handover>/);
    assert.match(bounded, /<\/pier-matter-handover>/);
    assert.match(bounded, /truncated to fit budget/);

    // P2-01: strict total ceiling at minimum budget 800 with long header, many demoted coords, and emoji boundary
    const minBounded = formatHandoverCard({
      matterId: 'matter-' + '9'.repeat(60),
      matterTitle: '🚀'.repeat(30) + ' 超长事项标题测试边界截断',
      matterSummary: '🧭'.repeat(80) + ' 很长的事项背景说明用于验证总预算上限严格生效',
      toSessionId: 'codex.new-coordinator-' + 'a'.repeat(50),
      demotedCoordinatorIds: Array.from(
        { length: 8 },
        (_, i) => `codex.old-coordinator-${i}-${'b'.repeat(24)}`,
      ),
      memoryKeys: Array.from({ length: 16 }, (_, i) => `very-long-memory-key-name-${i}`),
      note: '🔥'.repeat(120) + ' 交接备注',
      openDecisions: ['Decision 🚀 ' + 'z'.repeat(180)],
      transferredDelegations: [
        {
          id: 'del-long-1',
          matterId: 'm1',
          supervisorSessionId: 'new-lead',
          childSessionId: 'child-1',
          goal: 'Goal ' + 'g'.repeat(160),
          status: 'active',
          autoRounds: 1,
          maxAutoRounds: 10,
          inputRev: 1,
          escalationRevision: 0,
          pendingCallback: false,
          createdAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:00.000Z',
        },
      ],
      recentCompletedMembers: [],
      maxCardChars: 800,
    });
    assert.ok(
      minBounded.length <= 800,
      `Expected min-budget handover card length <= 800, got ${minBounded.length}`,
    );
    assert.match(minBounded, /^<pier-matter-handover>\n/);
    assert.match(minBounded, /<\/pier-matter-handover>/);
    // Verify no lone UTF-16 high/low surrogate pair was split
    for (let i = 0; i < minBounded.length; i++) {
      const code = minBounded.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = minBounded.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, `Unpaired high surrogate at index ${i}`);
        i++;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        assert.fail(`Unpaired low surrogate at index ${i}`);
      }
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

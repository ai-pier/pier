import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Activity, Detail, Receipt, Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import {
  StallWatchdog,
  formatStallDuration,
  inspectSubstantiveProgress,
  parseStallTimeoutDuration,
  resolveEffectiveStallTimeoutMs,
} from '../src/stall-watchdog.ts';
import { MattersStore } from '../src/store.ts';

test('stall-watchdog duration parsing, effective timeout resolution, and substantive progress detection', () => {
  assert.equal(parseStallTimeoutDuration('0'), 0);
  assert.equal(parseStallTimeoutDuration('off'), 0);
  assert.equal(parseStallTimeoutDuration('10m'), 600_000);
  assert.equal(parseStallTimeoutDuration('1.5h'), 5_400_000);
  assert.equal(parseStallTimeoutDuration('45s'), 45_000);
  assert.equal(parseStallTimeoutDuration('600000'), 600_000);
  assert.equal(parseStallTimeoutDuration('inherit', { allowInherit: true }), null);
  assert.throws(() => parseStallTimeoutDuration('inherit'), { code: 'invalid_request' });
  assert.throws(() => parseStallTimeoutDuration('abc'), { code: 'invalid_request' });

  assert.equal(formatStallDuration(600_000, true), '10m');
  assert.equal(formatStallDuration(600_000, false), '10 分钟');
  assert.equal(formatStallDuration(5_400_000, true), '1h 30m');

  // Effective timeout precedence: delegation override (including explicit 0) > matter default > 0
  const matterWithDefault = {
    policy: { defaultMaxAutoRounds: 20, autoWakeSupervisors: true, defaultStallTimeoutMs: 600_000 },
  };
  assert.equal(resolveEffectiveStallTimeoutMs({}, matterWithDefault), 600_000);
  assert.equal(resolveEffectiveStallTimeoutMs({ stallTimeoutMs: 0 }, matterWithDefault), 0);
  assert.equal(
    resolveEffectiveStallTimeoutMs({ stallTimeoutMs: 300_000 }, matterWithDefault),
    300_000,
  );
  assert.equal(resolveEffectiveStallTimeoutMs({}, undefined), 0);

  // Substantive progress vs empty tool-call notices / provisional noise
  const baseTime = '2026-12-23T12:00:00.000Z';
  const toolOnlyDetail = {
    session: {
      id: 'c1',
      agent: 'codex',
      nativeId: 'n1',
      title: 'Child',
      cwd: '/tmp',
      activity: { state: 'running' as const },
      updatedAt: '2026-12-23T12:05:00.000Z',
    },
    messages: [
      {
        id: 'm-tool',
        role: 'assistant' as const,
        text: 'Running command...',
        at: '2026-12-23T12:05:00.000Z',
        presentation: { kind: 'notice' as const, title: 'bash' },
      },
      {
        id: 'm-prov',
        role: 'assistant' as const,
        text: 'Draft...',
        provisional: true,
        at: '2026-12-23T12:06:00.000Z',
      },
    ],
    acceptsImages: false,
    access: { mode: 'reply' as const },
  } satisfies Detail;
  assert.equal(
    inspectSubstantiveProgress(toolOnlyDetail, { lastProgressAt: baseTime, alertCount: 0 })
      .advanced,
    false,
  );

  const realReplyDetail: Detail = {
    ...toolOnlyDetail,
    messages: [
      ...toolOnlyDetail.messages,
      {
        id: 'm-real',
        role: 'assistant',
        text: 'Implemented the migration and verified tests.',
        at: '2026-12-23T12:07:00.000Z',
      },
    ],
  };
  const prog = inspectSubstantiveProgress(realReplyDetail, {
    lastProgressAt: baseTime,
    alertCount: 0,
  });
  assert.equal(prog.advanced, true);
  assert.equal(prog.replyId, 'm-real');
  // Same reply again without growth is NOT new progress
  assert.equal(
    inspectSubstantiveProgress(realReplyDetail, {
      lastProgressAt: '2026-12-23T12:07:00.000Z',
      lastSubstantiveReplyId: 'm-real',
      lastSubstantiveReplyLen: prog.replyLen,
      alertCount: 0,
    }).advanced,
    false,
  );
});

test('StallWatchdog runtime: zero-timer when disabled, deduplicated alert #1, restart safety, auto-escalation on window #2, and waiting-approval exemption', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-wd-engine-'));
  let nowMs = Date.parse('2026-12-23T12:00:00.000Z');
  const sentMessages: Array<{ sessionId: string; text: string; requestId: string }> = [];
  const emittedEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];

  const childActivity: Record<string, Activity> = {
    'child-stalled': { state: 'running' },
    'child-approval': { state: 'waiting-approval' },
    'child-progress': { state: 'running' },
  };
  const childMessages: Record<string, Detail['messages']> = {
    'child-stalled': [
      {
        id: 'tool-1',
        role: 'assistant',
        text: 'tool output',
        at: '2026-12-23T12:05:00.000Z',
        presentation: { kind: 'notice', title: 'bash' },
      },
    ],
    'child-approval': [],
    'child-progress': [],
  };

  const makeSession = (id: string, title: string, state: Activity['state']): Session => ({
    id,
    agent: 'codex',
    nativeId: id,
    title,
    cwd: dir,
    activity: { state },
    updatedAt: new Date(nowMs).toISOString(),
  });

  const host = {
    stateDir: dir,
    log() {},
    notifyWorkspaceChange() {},
    emitPluginEvent(ev: { type: string; payload: Record<string, unknown> }) {
      emittedEvents.push(ev);
    },
    async listSessions() {
      return {
        sessions: [
          makeSession('lead-1', 'Lead', 'idle'),
          makeSession('child-stalled', 'Stalled Worker', childActivity['child-stalled'].state),
          makeSession('child-approval', 'Approval Worker', childActivity['child-approval'].state),
          makeSession('child-progress', 'Active Worker', childActivity['child-progress'].state),
        ],
        issues: [],
      };
    },
    async readSession(sessionId: string): Promise<Detail> {
      const act = childActivity[sessionId] ?? { state: 'idle' };
      return {
        session: makeSession(sessionId, sessionId, act.state),
        messages: childMessages[sessionId] ?? [],
        acceptsImages: false,
        access: { mode: 'reply' },
      };
    },
    async sendSystemMessage(sessionId: string, text: string, requestId: string): Promise<Receipt> {
      sentMessages.push({ sessionId, text, requestId });
      return { sessionId, nativeId: sessionId };
    },
  } as unknown as PierPluginServerHost;

  try {
    const store1 = new MattersStore(dir);
    const engine1 = new RecursiveDelegationEngine(store1, host, { coalesceMs: 10 });

    // 1. Default disabled matter -> zero timers scheduled
    const plainMatter = store1.createMatter({ title: 'No Watchdog' });
    store1.createDelegation({
      matterId: plainMatter.id,
      supervisorSessionId: 'lead-1',
      childSessionId: 'child-progress',
      goal: 'Ordinary task',
    });
    await engine1.recoverCallbacks();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      engine1.hasStallWatchdogTimer(),
      false,
      'disabled watchdog must schedule 0 timers',
    );
    engine1.close();

    // 2. Enable watchdog with controlled clock
    const watchedMatter = store1.createMatter({
      title: 'Overnight Matter',
      policy: { defaultStallTimeoutMs: 600_000, stallEscalationAlerts: 2 },
    });
    const stalledDel = store1.createDelegation({
      matterId: watchedMatter.id,
      supervisorSessionId: 'lead-1',
      childSessionId: 'child-stalled',
      goal: 'Run overnight migration',
      doneWhen: ['Migration applied', 'Tests green'],
    });
    const approvalDel = store1.createDelegation({
      matterId: watchedMatter.id,
      supervisorSessionId: 'lead-1',
      childSessionId: 'child-approval',
      goal: 'Waiting for user approval',
    });
    for (const d of [stalledDel, approvalDel]) {
      store1.transitionDelegation(d.id, {
        expected: d,
        progressOnly: true,
        stallWatchdog: { lastProgressAt: new Date(nowMs).toISOString(), alertCount: 0 },
      });
    }

    let closed1 = false;
    const wd1 = new StallWatchdog(store1, host, {
      readSession: (id) => host.readSession(id),
      getActivity: (id) => childActivity[id],
      scheduleSupervisorFlush: () => {},
      stopped: () => closed1,
      now: () => nowMs,
    });

    // Advance 11 minutes -> Window 1 expires for child-stalled (tool-only noise does NOT extend deadline)
    // child-approval is waiting-approval so it MUST NOT trigger alert!
    nowMs += 660_000;
    await wd1.checkDueNow();
    assert.equal(sentMessages.length, 1, 'should send exactly 1 no_progress alert');
    assert.equal(sentMessages[0]?.sessionId, 'lead-1');
    assert.match(sentMessages[0]!.text, /event=no_progress/);
    assert.match(sentMessages[0]!.text, /stallAlert=1\/2/);
    assert.match(sentMessages[0]!.text, /doneWhen=/);
    assert.match(sentMessages[0]!.text, /no_progress 巡检告警/);

    const afterAlert1 = store1.requireDelegation(stalledDel.id);
    assert.equal(afterAlert1.status, 'active');
    assert.equal(afterAlert1.stallWatchdog?.alertCount, 1);
    assert.equal(store1.requireDelegation(approvalDel.id).stallWatchdog?.alertCount, 0);

    // Repeated ticks inside window 1 MUST be deduplicated (zero spam!)
    nowMs += 60_000;
    await wd1.checkDueNow();
    await wd1.checkDueNow();
    assert.equal(sentMessages.length, 1, 'deduplication must prevent duplicate alerts in window 1');

    // Simulate process restart: close store1 & wd1, open fresh store2 & wd2
    closed1 = true;
    wd1.close();
    store1.close();

    const store2 = new MattersStore(dir);
    let closed2 = false;
    const wd2 = new StallWatchdog(store2, host, {
      readSession: (id) => host.readSession(id),
      getActivity: (id) => childActivity[id],
      scheduleSupervisorFlush: () => {},
      stopped: () => closed2,
      now: () => nowMs,
    });

    // Advance past window 2 (10 more minutes since lastAlertAt) -> auto-escalate to needs-human!
    nowMs += 600_000;
    await wd2.checkDueNow();

    const escalated = store2.requireDelegation(stalledDel.id);
    assert.equal(escalated.status, 'needs-human');
    assert.equal(escalated.stallWatchdog?.alertCount, 2);
    assert.ok(escalated.escalation?.reason.includes('无实质进展'));
    assert.ok((escalated.escalation?.options?.length ?? 0) >= 2);
    assert.equal(
      emittedEvents.some((e) => e.type === 'delegation.stalled' && e.payload.escalated === true),
      true,
    );
    assert.equal(
      emittedEvents.some((e) => e.type === 'delegation.escalated'),
      true,
    );

    // Substantive assistant reply resets stall timer on a fresh delegation
    const progDel = store2.createDelegation({
      matterId: watchedMatter.id,
      supervisorSessionId: 'lead-1',
      childSessionId: 'child-progress',
      goal: 'Making genuine progress',
    });
    store2.transitionDelegation(progDel.id, {
      expected: progDel,
      progressOnly: true,
      stallWatchdog: { lastProgressAt: new Date(nowMs).toISOString(), alertCount: 0 },
    });
    nowMs += 660_000;
    childMessages['child-progress'] = [
      {
        id: 'real-reply-1',
        role: 'assistant',
        text: 'Completed step 1 and moving to step 2.',
        at: new Date(nowMs - 60_000).toISOString(),
      },
    ];
    await wd2.checkDueNow();
    const refreshed = store2.requireDelegation(progDel.id);
    assert.equal(refreshed.status, 'active');
    assert.equal(refreshed.stallWatchdog?.alertCount, 0);
    assert.equal(refreshed.stallWatchdog?.lastSubstantiveReplyId, 'real-reply-1');

    closed2 = true;
    wd2.close();
    store2.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

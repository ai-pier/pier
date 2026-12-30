import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { Session } from '@ai-pier/core';
import type { MatterDelegation, MatterWorkspaceSnapshot } from '../src/model.ts';
import {
  buildActiveCoordinatorEntries,
  classifyDelegationStatus,
  filterVisibleCoordinatorEntries,
  model,
  summarizeSupervisedDelegations,
} from '../src/web/sidebar-model.ts';

const mattersDir = resolve(import.meta.dirname, '..');

function makeSession(
  id: string,
  state: Session['activity']['state'] = 'idle',
  options?: {
    agent?: Session['agent'];
    deviceId?: string;
    title?: string;
    updatedAt?: string;
    waiting?: Session['activity']['waiting'];
  },
): Session {
  return {
    id,
    nativeId: id,
    agent: options?.agent ?? 'codex',
    title: options?.title ?? id,
    cwd: '/tmp/work/ai-pier',
    updatedAt: options?.updatedAt ?? '2026-12-28T09:00:00.000Z',
    ...(options?.deviceId
      ? { device: { id: options.deviceId, name: options.deviceId, online: true } }
      : {}),
    activity: {
      state,
      ...(options?.waiting ? { waiting: options.waiting } : {}),
    },
  };
}

function makeDelegation(
  id: string,
  supervisorSessionId: string,
  childSessionId: string,
  status: MatterDelegation['status'],
  goal = `Goal for ${childSessionId}`,
): MatterDelegation {
  const now = '2026-12-28T09:00:00.000Z';
  return {
    id,
    matterId: 'm-1',
    supervisorSessionId,
    childSessionId,
    goal,
    status,
    autoRounds: 0,
    maxAutoRounds: 5,
    escalationRevision: 0,
    inputRev: 0,
    pendingCallback: false,
    createdAt: now,
    updatedAt: now,
  };
}

function makeWorkspace(delegations: MatterDelegation[]): MatterWorkspaceSnapshot {
  const now = '2026-12-28T09:00:00.000Z';
  const policy = { defaultMaxAutoRounds: 5, autoWakeSupervisors: true };
  return {
    enabled: true,
    revision: 1,
    matters: [
      {
        id: 'm-1',
        title: 'AI Pier',
        summary: '',
        status: 'active',
        parentId: null,
        policy,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'm-2',
        title: 'Idle Matter',
        summary: '',
        status: 'active',
        parentId: null,
        policy,
        createdAt: now,
        updatedAt: now,
      },
    ],
    bindings: [
      {
        sessionId: 'lead-1',
        matterId: 'm-1',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: now,
        updatedAt: now,
      },
      {
        sessionId: 'lead-idle',
        matterId: 'm-2',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: now,
        updatedAt: '2026-12-28T10:00:00.000Z',
      },
    ],
    delegations,
    memoryCounts: {},
  };
}

test('classifyDelegationStatus and summarizeSupervisedDelegations strictly separate human-blocking, live running, reviewing, managed-idle, and missing children', () => {
  const delegations: MatterDelegation[] = [
    makeDelegation('d-1', 'lead-1', 'child-running', 'active', 'Running task'),
    makeDelegation('d-2', 'lead-1', 'child-active-idle', 'active', 'Managed but idle child'),
    makeDelegation('d-3', 'lead-1', 'child-review-busy', 'reviewing', 'Reviewing with waiting[]'),
    makeDelegation('d-4', 'lead-1', 'child-review-idle', 'reviewing', 'Ready for review'),
    makeDelegation('d-5', 'lead-1', 'child-approval', 'waiting-approval', 'Need shell approval'),
    makeDelegation(
      'd-6',
      'lead-1',
      'child-active-approval',
      'active',
      'Active but awaiting approval',
    ),
    makeDelegation('d-6b', 'lead-1', 'child-active-input', 'active', 'Active but awaiting input'),
    makeDelegation('d-7', 'lead-1', 'child-needs-human', 'needs-human', 'Escalate to human'),
    // Duplicate lower-priority record for child-needs-human must not double-count.
    makeDelegation('d-7b', 'lead-1', 'child-needs-human', 'active', 'Older active record'),
    // Terminal / paused records must be excluded.
    makeDelegation('d-8', 'lead-1', 'child-paused', 'paused-by-human', 'Paused'),
    makeDelegation('d-9', 'lead-1', 'child-done', 'completed', 'Done'),
    makeDelegation('d-10', 'lead-1', 'child-cancelled', 'cancelled', 'Cancelled'),
    // Child missing from sessionMap must NEVER emit ghost running status.
    makeDelegation('d-11', 'lead-1', 'child-missing', 'active', 'Unloaded child'),
  ];

  const sessions = new Map<string, Session>([
    ['lead-1', makeSession('lead-1', 'idle', { title: 'Main Coordinator' })],
    ['child-running', makeSession('child-running', 'running', { title: 'Subtask Running' })],
    ['child-active-idle', makeSession('child-active-idle', 'idle', { title: 'Subtask Idle' })],
    [
      'child-review-busy',
      makeSession('child-review-busy', 'idle', {
        title: 'Subtask Review Busy',
        waiting: [{ kind: 'task', label: 'pnpm test' }],
      }),
    ],
    ['child-review-idle', makeSession('child-review-idle', 'idle', { title: 'Subtask Review' })],
    ['child-approval', makeSession('child-approval', 'idle', { title: 'Subtask Approval' })],
    [
      'child-active-approval',
      makeSession('child-active-approval', 'waiting-approval', {
        title: 'Subtask Active Approval',
      }),
    ],
    [
      'child-active-input',
      makeSession('child-active-input', 'waiting-input', { title: 'Subtask Active Input' }),
    ],
    ['child-needs-human', makeSession('child-needs-human', 'idle', { title: 'Subtask Escalated' })],
    ['child-paused', makeSession('child-paused', 'running', { title: 'Paused Child' })],
    ['child-done', makeSession('child-done', 'idle', { title: 'Done Child' })],
  ]);

  // ParallelMatterTree and SidebarSessions share classifyDelegationStatus: reviewing + idle + waiting[] is unambiguously 'running'.
  assert.equal(
    classifyDelegationStatus(delegations[2], sessions.get('child-review-busy')),
    'running',
  );
  assert.equal(
    classifyDelegationStatus(delegations[6], sessions.get('child-active-input')),
    'waiting-input',
  );
  assert.equal(classifyDelegationStatus(delegations[12], undefined), 'managed-idle');

  const m = model(makeWorkspace(delegations));
  const summary = summarizeSupervisedDelegations(m, 'lead-1', sessions);

  // running: ONLY present live-running/waiting children (child-running, child-review-busy) => 2
  assert.equal(summary.running, 2);
  // reviewing: child-review-idle => 1
  assert.equal(summary.reviewing, 1);
  // waitingApproval: child-approval, child-active-approval => 2
  assert.equal(summary.waitingApproval, 2);
  // waitingInput: child-active-input => 1
  assert.equal(summary.waitingInput, 1);
  // managedIdle: ONLY present idle child (child-active-idle) => 1; child-missing excluded!
  assert.equal(summary.managedIdle, 1);
  // needsHuman: child-needs-human => 1 (never in nonEscalatedItems)
  assert.equal(summary.needsHuman, 1);
  assert.equal(summary.nonEscalatedItems.length, 7);
  assert.equal(
    summary.nonEscalatedItems.some((item) => item.delegation.childSessionId === 'child-missing'),
    false,
  );
  assert.equal(
    summary.nonEscalatedItems.some(
      (item) => item.delegation.childSessionId === 'child-needs-human',
    ),
    false,
  );
});

test('filterVisibleCoordinatorEntries strictly honors host device/agent/search filters (P1-1) and attention/running parity (P1-2)', () => {
  const delegations: MatterDelegation[] = [
    // Device A: idle lead-1 with running Codex child
    makeDelegation('d-1', 'lead-1', 'child-codex-a', 'active', 'Device A Codex task'),
    // lead-idle has active delegation whose child is waiting-input => attention=true, running=false
    makeDelegation('d-2', 'lead-idle', 'child-input-a', 'active', 'Needs user answer'),
  ];

  const leadA = makeSession('lead-1', 'idle', {
    agent: 'codex',
    deviceId: 'dev-a',
    title: 'Lead on Device A',
    updatedAt: '2026-12-28T08:00:00.000Z',
  });
  const leadInputA = makeSession('lead-idle', 'idle', {
    agent: 'codex',
    deviceId: 'dev-a',
    title: 'Lead with Waiting Input Child',
    updatedAt: '2026-12-28T07:00:00.000Z',
  });
  const childCodexA = makeSession('child-codex-a', 'running', {
    agent: 'codex',
    deviceId: 'dev-a',
    title: 'Codex Child on A',
  });
  const childInputA = makeSession('child-input-a', 'waiting-input', {
    agent: 'codex',
    deviceId: 'dev-a',
    title: 'Waiting Input Child on A',
  });
  const claudeOnB = makeSession('other-claude-b', 'running', {
    agent: 'claude',
    deviceId: 'dev-b',
    title: 'Claude Running on Device B',
  });

  const allById = new Map<string, Session>([
    [leadA.id, leadA],
    [leadInputA.id, leadInputA],
    [childCodexA.id, childCodexA],
    [childInputA.id, childInputA],
    [claudeOnB.id, claudeOnB],
  ]);

  const m = model(makeWorkspace(delegations));
  const entries = buildActiveCoordinatorEntries(m, allById, {});

  // Attention tier (lead-idle with waiting-input child) ranks ahead of Running tier (lead-1).
  assert.equal(entries[0].session.id, 'lead-idle');
  assert.equal(entries[0].attention, true);
  assert.equal(entries[0].running, false);
  assert.equal(entries[0].supervisedWaitingInputCount, 1);

  assert.equal(entries[1].session.id, 'lead-1');
  assert.equal(entries[1].attention, false);
  assert.equal(entries[1].running, true);
  assert.equal(entries[1].supervisedRunningCount, 1);

  // Case 1: Host filter = Running + Device B (baseFiltered has only Device B, filtered has only claudeOnB).
  // Device A lead MUST NOT leak!
  const baseDevB = new Map<string, Session>([[claudeOnB.id, claudeOnB]]);
  const filteredRunningDevB = new Map<string, Session>([[claudeOnB.id, claudeOnB]]);
  assert.deepEqual(
    filterVisibleCoordinatorEntries(entries, filteredRunningDevB, 'running', baseDevB),
    [],
  );

  // Case 2: Host filter = Running + Claude (baseFiltered has only Claude sessions).
  // Device A Codex lead MUST NOT leak!
  assert.deepEqual(
    filterVisibleCoordinatorEntries(entries, filteredRunningDevB, 'running', baseDevB),
    [],
  );

  // Case 3: Host filter = Running + All devices (baseFiltered has all sessions, filtered has running ones).
  const filteredRunningAll = new Map<string, Session>([
    [childCodexA.id, childCodexA],
    [claudeOnB.id, claudeOnB],
  ]);
  assert.deepEqual(
    filterVisibleCoordinatorEntries(entries, filteredRunningAll, 'running', allById).map(
      (e) => e.session.id,
    ),
    ['lead-1'],
  );

  // Case 4: Host filter = Attention + All devices => lead-idle (with waiting-input child) is surfaced.
  const filteredAttentionAll = new Map<string, Session>([[childInputA.id, childInputA]]);
  assert.deepEqual(
    filterVisibleCoordinatorEntries(entries, filteredAttentionAll, 'attention', allById).map(
      (e) => e.session.id,
    ),
    ['lead-idle'],
  );

  // Case 5: Host filter = Attention + Device B => lead-idle MUST NOT leak.
  assert.deepEqual(filterVisibleCoordinatorEntries(entries, new Map(), 'attention', baseDevB), []);

  // Case 6: Legacy caller omitting baseFilteredById falls back conservatively to filteredById (never leaks).
  assert.deepEqual(filterVisibleCoordinatorEntries(entries, new Map(), 'running'), []);

  // Case 7 (R2): Idle coordinator + reviewing/idle+waiting[] (or active/idle+waiting[]) child + Running triage + search matching ONLY child title.
  // Host filteredById is empty (native running excludes idle+waiting[]), while baseFilteredById contains the matched child.
  const childWaitingOnly = makeSession('child-wait-only', 'idle', {
    agent: 'codex',
    deviceId: 'dev-a',
    title: 'Unique Subtask Waiting Keyword',
    waiting: [{ kind: 'task', label: 'pnpm build' }],
  });
  const childApprovalIdle = makeSession('child-approval-idle', 'idle', {
    agent: 'codex',
    deviceId: 'dev-a',
    title: 'Unique Subtask Approval Keyword',
  });
  const waitEntries = buildActiveCoordinatorEntries(
    model(
      makeWorkspace([
        makeDelegation('d-w1', 'lead-1', childWaitingOnly.id, 'reviewing', 'Wait build'),
        makeDelegation(
          'd-a1',
          'lead-idle',
          childApprovalIdle.id,
          'waiting-approval',
          'Wait approve',
        ),
      ]),
    ),
    new Map<string, Session>([
      [leadA.id, leadA],
      [leadInputA.id, leadInputA],
      [childWaitingOnly.id, childWaitingOnly],
      [childApprovalIdle.id, childApprovalIdle],
    ]),
    {},
  );
  // Running triage + child-only search hit in scopeById => surfaces lead-1
  const scopeChildWaitOnly = new Map<string, Session>([[childWaitingOnly.id, childWaitingOnly]]);
  assert.deepEqual(
    filterVisibleCoordinatorEntries(waitEntries, new Map(), 'running', scopeChildWaitOnly).map(
      (e) => e.session.id,
    ),
    ['lead-1'],
  );
  // Adding mismatched device B / Claude removes child from scopeById => strictly 0
  assert.deepEqual(
    filterVisibleCoordinatorEntries(waitEntries, new Map(), 'running', baseDevB),
    [],
  );

  // Attention triage + waiting-approval/idle child-only search hit in scopeById => surfaces lead-idle
  const scopeChildApprovalOnly = new Map<string, Session>([
    [childApprovalIdle.id, childApprovalIdle],
  ]);
  assert.deepEqual(
    filterVisibleCoordinatorEntries(
      waitEntries,
      new Map(),
      'attention',
      scopeChildApprovalOnly,
    ).map((e) => e.session.id),
    ['lead-idle'],
  );
  // Adding mismatched device B => strictly 0
  assert.deepEqual(
    filterVisibleCoordinatorEntries(waitEntries, new Map(), 'attention', baseDevB),
    [],
  );
});

test('missing or idle active children never emit ghost running status on coordinators', () => {
  const delegations: MatterDelegation[] = [
    makeDelegation('d-missing', 'lead-1', 'child-gone', 'active', 'Missing child'),
    makeDelegation('d-idle', 'lead-idle', 'child-idle', 'active', 'Idle child'),
  ];
  const allById = new Map<string, Session>([
    ['lead-1', makeSession('lead-1', 'idle', { title: 'Lead Missing Child' })],
    ['lead-idle', makeSession('lead-idle', 'idle', { title: 'Lead Idle Child' })],
    ['child-idle', makeSession('child-idle', 'idle', { title: 'Idle Child' })],
  ]);
  const m = model(makeWorkspace(delegations));
  const entries = buildActiveCoordinatorEntries(m, allById, {});
  assert.equal(
    entries.every((e) => !e.running && e.supervisedRunningCount === 0),
    true,
  );
});

test('SidebarSessions prioritizes waitingApproval/waitingInput > running > reviewing pills, and SupervisorActiveBar scrolls cleanly in light/dark/390px', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'pier-supervisor-bar-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const ssrFile = join(workDir, 'ssr-harness.mjs');
  const ssrContents = `
    import type { Session } from '@ai-pier/core';
    import type { SidebarSessionRowOptions } from '@ai-pier/core/plugin';
    import { createSessionRows } from './src/web/SidebarSessions.tsx';
    import { model } from './src/web/sidebar-model.ts';
    import { renderToStaticMarkup } from 'react-dom/server';

    export function inspectPills(workspace, allSessions, targetId, isEn) {
      const m = model(workspace);
      const map = new Map(allSessions.map((s) => [s.id, s]));
      const { renderSessionItem } = createSessionRows(
        m,
        map,
        map,
        {
          isEn,
          dismiss: () => {},
          dismissible: new Set(),
          mountSessionRow: () => ({ update: () => {}, dispose: () => {} }),
        } as never,
        {
          resolveNeedsHumanInSidebar: async () => {},
          setSessionWorkState: async () => {},
          settleAndSetWorkState: async () => {},
          buildSessionMenuItems: () => [],
        } as never,
      );
      const target = map.get(targetId)!;
      const node = renderSessionItem(target, { role: 'coordinator' });
      const props = (node as { props?: { pills?: SidebarSessionRowOptions['pills'] } }).props;
      renderToStaticMarkup(node);
      return props?.pills ?? [];
    }
  `;
  await build({
    stdin: { contents: ssrContents, resolveDir: mattersDir, loader: 'tsx' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    outfile: ssrFile,
  });
  const ssrHarness = (await import(pathToFileURL(ssrFile).href)) as {
    inspectPills(
      workspace: MatterWorkspaceSnapshot,
      sessions: Session[],
      targetId: string,
      isEn: boolean,
    ): Array<{ label: string; tone?: string; title?: string }>;
  };

  // Running subtasks show active pill when lead is idle.
  const wsWithRunning = makeWorkspace([
    makeDelegation('d-1', 'lead-1', 'child-1', 'active', 'Fix sidebar noise'),
    makeDelegation('d-2', 'lead-1', 'child-2', 'active', 'Add top bar'),
  ]);
  const idleLeadSessions = [
    makeSession('lead-1', 'idle', { title: 'Lead' }),
    makeSession('child-1', 'running', { title: 'Child One' }),
    makeSession('child-2', 'running', { title: 'Child Two' }),
  ];
  const pillsIdleZh = ssrHarness.inspectPills(wsWithRunning, idleLeadSessions, 'lead-1', false);
  assert.ok(
    pillsIdleZh.some(
      (p) =>
        p.label === '2 子任务运行中' &&
        p.tone === 'active' &&
        p.title?.includes('Child One') &&
        p.title?.includes('Child Two'),
    ),
  );
  const pillsIdleEn = ssrHarness.inspectPills(wsWithRunning, idleLeadSessions, 'lead-1', true);
  assert.ok(pillsIdleEn.some((p) => p.label === '2 subtasks running' && p.tone === 'active'));

  // Waiting-approval / waiting-input outrank running on coordinator row.
  const wsWithInput = makeWorkspace([
    makeDelegation('d-in', 'lead-1', 'child-in', 'active', 'Needs input'),
    makeDelegation('d-run', 'lead-1', 'child-run', 'active', 'Still running'),
  ]);
  const inputLeadSessions = [
    makeSession('lead-1', 'idle', { title: 'Lead' }),
    makeSession('child-in', 'waiting-input', { title: 'Child Input' }),
    makeSession('child-run', 'running', { title: 'Child Running' }),
  ];
  const pillsInputZh = ssrHarness.inspectPills(wsWithInput, inputLeadSessions, 'lead-1', false);
  assert.ok(pillsInputZh.some((p) => p.label === '1 待输入' && p.tone === 'warning'));
  assert.equal(
    pillsInputZh.some((p) => p.label.includes('子任务运行中')),
    false,
  );

  // Idle active child emits NO ghost running pill on coordinator row.
  const idleChildSessions = [
    makeSession('lead-1', 'idle', { title: 'Lead' }),
    makeSession('child-1', 'idle', { title: 'Idle Child' }),
  ];
  const pillsGhostCheck = ssrHarness.inspectPills(
    makeWorkspace([makeDelegation('d-idle', 'lead-1', 'child-1', 'active', 'Idle child')]),
    idleChildSessions,
    'lead-1',
    false,
  );
  assert.equal(
    pillsGhostCheck.some((p) => p.label.includes('运行中')),
    false,
  );

  // Expanded child row with reviewing + idle + waiting[] omits contradictory "待验收" pill since row already displays live "执行中".
  const reviewingWaitingChild = makeSession('child-rev-wait', 'idle', {
    title: 'Reviewing Busy Child',
    waiting: [{ kind: 'task', label: 'pnpm test' }],
  });
  const childRowPills = ssrHarness.inspectPills(
    makeWorkspace([
      makeDelegation('d-rev-wait', 'lead-1', reviewingWaitingChild.id, 'reviewing', 'Wait tests'),
    ]),
    [makeSession('lead-1', 'idle', { title: 'Lead' }), reviewingWaitingChild],
    reviewingWaitingChild.id,
    false,
  );
  assert.equal(
    childRowPills.some((p) => p.label === '待验收'),
    false,
  );

  // Real browser verification for SupervisorActiveBar with 12 subtasks (scroll cap + light/dark + 390px)
  const browserFixture = `
    import { createRoot } from 'react-dom/client';
    import './src/web/styles/supervisor-active-bar.css';
    import { SupervisorActiveBar } from './src/web/SupervisorActiveBar.tsx';
    import { model, summarizeSupervisedDelegations } from './src/web/sidebar-model.ts';

    const now = '2026-12-28T09:00:00.000Z';
    const delegations = Array.from({ length: 12 }, (_, idx) => ({
      id: 'd-' + idx,
      matterId: 'm-1',
      supervisorSessionId: 'lead-1',
      childSessionId: 'child-' + idx,
      goal: 'Subtask ' + idx + ' with long description to verify narrow viewport truncation',
      status: idx === 11 ? 'reviewing' : 'active',
      autoRounds: 0,
      maxAutoRounds: 5,
      escalationRevision: 0,
      inputRev: 0,
      pendingCallback: false,
      createdAt: now,
      updatedAt: now,
    }));
    const workspace = {
      enabled: true,
      revision: 1,
      matters: [
        {
          id: 'm-1',
          title: 'AI Pier',
          summary: '',
          status: 'active',
          parentId: null,
          policy: { defaultMaxAutoRounds: 5, autoWakeSupervisors: true },
          createdAt: now,
          updatedAt: now,
        },
      ],
      bindings: [
        {
          sessionId: 'lead-1',
          matterId: 'm-1',
          role: 'coordinator',
          contextMode: 'collaborate',
          workState: 'active',
          joinedAt: now,
          updatedAt: now,
        },
      ],
      delegations,
      memoryCounts: {},
    };
    const sessions = new Map([
      ['lead-1', { id: 'lead-1', nativeId: 'lead-1', agent: 'codex', title: 'Lead', updatedAt: now, activity: { state: 'idle' } }],
      ...Array.from({ length: 12 }, (_, idx) => [
        'child-' + idx,
        {
          id: 'child-' + idx,
          nativeId: 'child-' + idx,
          agent: 'codex',
          title: 'Track 80 · Subtask #' + idx + ' Long Title Overflow Guard',
          updatedAt: now,
          activity: { state: idx < 10 ? 'running' : 'idle' },
        },
      ]),
    ]);
    const summary = summarizeSupervisedDelegations(model(workspace as never), 'lead-1', sessions as never);
    const selected: string[] = [];
    (window as unknown as { __selected: string[] }).__selected = selected;
    createRoot(document.getElementById('root')!).render(
      <SupervisorActiveBar
        sessionId="lead-1"
        summary={summary}
        sessionsById={sessions as never}
        isEn={false}
        onPreviewSession={(id) => {
          selected.push(id);
        }}
      />,
    );
  `;

  const bundle = await build({
    stdin: { contents: browserFixture, resolveDir: mattersDir, loader: 'tsx' },
    bundle: true,
    format: 'esm',
    jsx: 'automatic',
    outdir: 'out',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
  });
  const assets = new Map(
    bundle.outputFiles.map((file) => ['/' + basename(file.path), file.contents]),
  );
  const cssAsset = [...assets.keys()].find((k) => k.endsWith('.css')) ?? '/stdin.css';
  const jsAsset = [...assets.keys()].find((k) => k.endsWith('.js')) ?? '/stdin.js';
  const html = `<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root {
    --bg-canvas: #ffffff;
    --bg-elevated: #f8fafc;
    --bg-subtle: #f1f5f9;
    --bg-hover: #e2e8f0;
    --border-subtle: #e2e8f0;
    --border-default: #cbd5e1;
    --border-strong: #94a3b8;
    --ink-primary: #0f172a;
    --ink-secondary: #334155;
    --ink-muted: #64748b;
    --dot-running: #16a34a;
    --tone-running: #15803d;
    --dot-attention: #d97706;
    --tone-attention: #b45309;
    --tone-attention-bg: rgba(217, 119, 6, 0.12);
    --radius-sm: 8px;
    --radius-xs: 5px;
  }
  [data-theme='dark'] {
    --bg-canvas: #0b1120;
    --bg-elevated: #111827;
    --bg-subtle: #1f2937;
    --bg-hover: #334155;
    --border-subtle: #1f2937;
    --border-default: #334155;
    --border-strong: #475569;
    --ink-primary: #f8fafc;
    --ink-secondary: #cbd5e1;
    --ink-muted: #94a3b8;
    --dot-running: #4ade80;
    --tone-running: #4ade80;
    --dot-attention: #fbbf24;
    --tone-attention: #fbbf24;
    --tone-attention-bg: rgba(251, 191, 36, 0.16);
  }
  body { margin: 0; background: var(--bg-canvas); color: var(--ink-primary); font-family: system-ui, sans-serif; }
</style>
<link rel="stylesheet" href="${cssAsset}">
<div id="root"></div>
<script type="module" src="${jsAsset}"></script>`;

  const server = createServer((req, res) => {
    const path = req.url?.split('?')[0];
    if (path === '/') {
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    }
    const asset = path && assets.get(path);
    if (!asset) return res.writeHead(404).end();
    res
      .writeHead(200, { 'Content-Type': path.endsWith('.css') ? 'text/css' : 'text/javascript' })
      .end(asset);
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = `http://127.0.0.1:${addr.port}`;

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(url);

  const toggle = page.getByTestId('supervisor-active-bar-toggle');
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.match((await toggle.textContent()) ?? '', /10 个子任务运行中 · 1 个待验收 · 1 个托管中/);

  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.getByTestId('supervisor-active-item').count(), 12);

  // Verify vertical scroll cap is enforced on the expanded list (max-height <= 200px on 390px mobile)
  const listMetrics = await page.getByTestId('supervisor-active-list').evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      overflowY: style.overflowY,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    };
  });
  assert.equal(listMetrics.overflowY, 'auto');
  assert.ok(
    listMetrics.clientHeight <= 215,
    `expected bounded height, got ${listMetrics.clientHeight}`,
  );
  assert.ok(
    listMetrics.scrollHeight > listMetrics.clientHeight,
    'expected 12 items to scroll inside bounded list',
  );

  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((nextTheme) => {
      document.documentElement.dataset.theme = nextTheme;
    }, theme);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    assert.equal(overflow, false, `390px ${theme} must not overflow horizontally`);
  }

  await page.getByTestId('supervisor-active-open-child-0').click();
  const selected = await page.evaluate(
    () => (window as unknown as { __selected: string[] }).__selected,
  );
  assert.deepEqual(selected, ['child-0']);
});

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
  filterVisibleCoordinatorEntries,
  model,
  summarizeSupervisedDelegations,
} from '../src/web/sidebar-model.ts';

const mattersDir = resolve(import.meta.dirname, '..');

function makeSession(
  id: string,
  state: Session['activity']['state'] = 'idle',
  options?: {
    title?: string;
    updatedAt?: string;
    waiting?: Session['activity']['waiting'];
  },
): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    title: options?.title ?? id,
    cwd: '/tmp/work/ai-pier',
    updatedAt: options?.updatedAt ?? '2026-12-28T09:00:00.000Z',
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

test('summarizeSupervisedDelegations deduplicates, classifies categories, excludes terminal/paused, and handles missing sessions', () => {
  const delegations: MatterDelegation[] = [
    makeDelegation('d-1', 'lead-1', 'child-active-1', 'active', 'Implement sidebar noise cleanup'),
    makeDelegation('d-2', 'lead-1', 'child-active-2', 'active', 'Aggregate coordinator subtasks'),
    makeDelegation('d-3', 'lead-1', 'child-review-busy', 'reviewing', 'Still running tests'),
    makeDelegation('d-4', 'lead-1', 'child-review-idle', 'reviewing', 'Ready for review'),
    makeDelegation('d-5', 'lead-1', 'child-approval', 'waiting-approval', 'Need shell approval'),
    makeDelegation(
      'd-6',
      'lead-1',
      'child-active-approval',
      'active',
      'Active but awaiting approval',
    ),
    makeDelegation('d-7', 'lead-1', 'child-needs-human', 'needs-human', 'Escalate to human'),
    // Duplicate lower-priority record for child-needs-human should not double-count.
    makeDelegation('d-7b', 'lead-1', 'child-needs-human', 'active', 'Older active record'),
    // Terminal / paused records must be excluded.
    makeDelegation('d-8', 'lead-1', 'child-paused', 'paused-by-human', 'Paused'),
    makeDelegation('d-9', 'lead-1', 'child-done', 'completed', 'Done'),
    makeDelegation('d-10', 'lead-1', 'child-cancelled', 'cancelled', 'Cancelled'),
    // Child missing from sessionMap should not crash and still count by delegation status.
    makeDelegation('d-11', 'lead-1', 'child-missing', 'active', 'Unloaded child'),
  ];

  const sessions = new Map<string, Session>([
    ['lead-1', makeSession('lead-1', 'idle', { title: 'Main Coordinator' })],
    ['child-active-1', makeSession('child-active-1', 'running', { title: 'Subtask A' })],
    ['child-active-2', makeSession('child-active-2', 'idle', { title: 'Subtask B' })],
    [
      'child-review-busy',
      makeSession('child-review-busy', 'idle', {
        title: 'Subtask C',
        waiting: [{ kind: 'task', label: 'pnpm test' }],
      }),
    ],
    ['child-review-idle', makeSession('child-review-idle', 'idle', { title: 'Subtask D' })],
    ['child-approval', makeSession('child-approval', 'idle', { title: 'Subtask E' })],
    [
      'child-active-approval',
      makeSession('child-active-approval', 'waiting-approval', { title: 'Subtask F' }),
    ],
    ['child-needs-human', makeSession('child-needs-human', 'idle', { title: 'Subtask G' })],
    ['child-paused', makeSession('child-paused', 'running', { title: 'Paused Child' })],
    ['child-done', makeSession('child-done', 'idle', { title: 'Done Child' })],
  ]);

  const m = model(makeWorkspace(delegations));
  const summary = summarizeSupervisedDelegations(m, 'lead-1', sessions);

  // running: child-active-1, child-active-2, child-review-busy, child-missing => 4
  assert.equal(summary.running, 4);
  // reviewing: child-review-idle => 1
  assert.equal(summary.reviewing, 1);
  // waitingApproval: child-approval, child-active-approval => 2
  assert.equal(summary.waitingApproval, 2);
  // needsHuman: child-needs-human => 1 (never included in nonEscalatedItems)
  assert.equal(summary.needsHuman, 1);
  assert.equal(summary.nonEscalatedItems.length, 7);
  assert.equal(
    summary.nonEscalatedItems.some(
      (item) => item.delegation.childSessionId === 'child-needs-human',
    ),
    false,
  );
  assert.equal(
    summary.nonEscalatedItems.some((item) => item.delegation.childSessionId === 'child-paused'),
    false,
  );
});

test('buildActiveCoordinatorEntries and filterVisibleCoordinatorEntries aggregate running subtasks and stay consistent under running triage', () => {
  const delegations: MatterDelegation[] = [
    makeDelegation('d-1', 'lead-1', 'child-1', 'active', 'Track 80 UI'),
    makeDelegation('d-2', 'lead-1', 'child-2', 'active', 'Track 80 Tests'),
    // lead-idle only has paused / completed / cancelled delegations => must stay idle
    makeDelegation('d-3', 'lead-idle', 'child-3', 'paused-by-human', 'Paused'),
    makeDelegation('d-4', 'lead-idle', 'child-4', 'completed', 'Completed'),
    makeDelegation('d-5', 'lead-idle', 'child-5', 'cancelled', 'Cancelled'),
  ];

  const allById = new Map<string, Session>([
    [
      'lead-1',
      makeSession('lead-1', 'idle', {
        title: 'AI Pier Lead',
        updatedAt: '2026-12-28T08:00:00.000Z',
      }),
    ],
    [
      'lead-idle',
      makeSession('lead-idle', 'idle', {
        title: 'Newer Idle Lead',
        updatedAt: '2026-12-28T10:00:00.000Z',
      }),
    ],
    ['child-1', makeSession('child-1', 'running', { title: 'Track 80 UI' })],
    ['child-2', makeSession('child-2', 'running', { title: 'Track 80 Tests' })],
    ['child-3', makeSession('child-3', 'running', { title: 'Paused Child' })],
    ['child-4', makeSession('child-4', 'idle', { title: 'Done Child' })],
    ['child-5', makeSession('child-5', 'idle', { title: 'Cancelled Child' })],
  ]);

  const m = model(makeWorkspace(delegations));
  const entries = buildActiveCoordinatorEntries(m, allById, {});

  // lead-1 ranks ahead of lead-idle even though lead-idle has a newer timestamp, because lead-1 has running subtasks.
  assert.equal(entries.length, 2);
  assert.equal(entries[0].session.id, 'lead-1');
  assert.equal(entries[0].running, true);
  assert.equal(entries[0].supervisedRunningCount, 2);

  assert.equal(entries[1].session.id, 'lead-idle');
  assert.equal(entries[1].running, false);
  assert.equal(entries[1].supervisedRunningCount, 0);

  // Under triage === 'running', host filteredById only has child-1 and child-2 (lead-1 itself is idle).
  // filterVisibleCoordinatorEntries must still include lead-1 so the Leads tab & Running filter stay consistent.
  const filteredById = new Map<string, Session>([
    ['child-1', allById.get('child-1')!],
    ['child-2', allById.get('child-2')!],
  ]);
  const visibleRunning = filterVisibleCoordinatorEntries(entries, filteredById, 'running', '');
  assert.deepEqual(
    visibleRunning.map((e) => e.session.id),
    ['lead-1'],
  );

  // Search filter also matches supervised subtask title when triage === 'running'.
  const visibleRunningSearch = filterVisibleCoordinatorEntries(
    entries,
    new Map(),
    'running',
    'track 80',
  );
  assert.deepEqual(
    visibleRunningSearch.map((e) => e.session.id),
    ['lead-1'],
  );
  const visibleRunningMiss = filterVisibleCoordinatorEntries(
    entries,
    new Map(),
    'running',
    'unrelated-query',
  );
  assert.deepEqual(visibleRunningMiss, []);
});

test('SidebarSessions renders aggregated subtask pill only when coordinator is not already live, and SupervisorActiveBar works in light/dark/390px', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'pier-supervisor-bar-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  // 1. Verify SidebarSessions pill generation via SSR harness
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
      const captured: SidebarSessionRowOptions[] = [];
      const { renderSessionItem } = createSessionRows(
        m,
        map,
        map,
        {
          isEn,
          dismiss: () => {},
          dismissible: new Set(),
          mountSessionRow: (_el, opts) => {
            captured.push(opts);
            return { update: () => {}, dispose: () => {} };
          },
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
      // Read props directly from React element (HostSessionRow) since useLayoutEffect does not run in SSR.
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

  // When lead itself is running, do not duplicate subtask running pill.
  const runningLeadSessions = [
    makeSession('lead-1', 'running', { title: 'Lead' }),
    makeSession('child-1', 'running', { title: 'Child One' }),
  ];
  const pillsBusyZh = ssrHarness.inspectPills(wsWithRunning, runningLeadSessions, 'lead-1', false);
  assert.equal(
    pillsBusyZh.some((p) => p.label.includes('子任务运行中')),
    false,
  );

  // Reviewing-only subtasks show warning pill when lead is idle.
  const wsReviewOnly = makeWorkspace([
    makeDelegation('d-rev', 'lead-1', 'child-rev', 'reviewing', 'Verify patch'),
  ]);
  const reviewSessions = [
    makeSession('lead-1', 'idle', { title: 'Lead' }),
    makeSession('child-rev', 'idle', { title: 'Child Review' }),
  ];
  const pillsRevZh = ssrHarness.inspectPills(wsReviewOnly, reviewSessions, 'lead-1', false);
  assert.ok(pillsRevZh.some((p) => p.label === '1 待验收' && p.tone === 'warning'));

  // 2. Real browser verification for SupervisorActiveBar in light/dark + 390px narrow viewport
  const browserFixture = `
    import { createRoot } from 'react-dom/client';
    import './src/web/styles/supervisor-active-bar.css';
    import { SupervisorActiveBar } from './src/web/SupervisorActiveBar.tsx';
    import { model, summarizeSupervisedDelegations } from './src/web/sidebar-model.ts';

    const now = '2026-12-28T09:00:00.000Z';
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
      delegations: [
        {
          id: 'd-1',
          matterId: 'm-1',
          supervisorSessionId: 'lead-1',
          childSessionId: 'child-1',
          goal: 'Implement sidebar noise cleanup with very long description to verify ellipsis',
          status: 'active',
          autoRounds: 0,
          maxAutoRounds: 5,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'd-2',
          matterId: 'm-1',
          supervisorSessionId: 'lead-1',
          childSessionId: 'child-2',
          goal: 'Review PR changes',
          status: 'reviewing',
          autoRounds: 0,
          maxAutoRounds: 5,
          createdAt: now,
          updatedAt: now,
        },
      ],
      memoryCounts: {},
    };
    const sessions = new Map([
      ['lead-1', { id: 'lead-1', nativeId: 'lead-1', agent: 'codex', title: 'Lead', updatedAt: now, activity: { state: 'idle' } }],
      ['child-1', { id: 'child-1', nativeId: 'child-1', agent: 'codex', title: 'Track 80 · Sidebar Noise Reduction & Long Title Overflow Guard', updatedAt: now, activity: { state: 'running' } }],
      ['child-2', { id: 'child-2', nativeId: 'child-2', agent: 'codex', title: 'Track 80 · Review Checklist', updatedAt: now, activity: { state: 'idle' } }],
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
        onSelectSession={(id) => {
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
  assert.match((await toggle.textContent()) ?? '', /1 个子任务运行中 · 1 个待验收/);

  // Expand and verify items + click jump in both light and dark themes at 390px width.
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.getByTestId('supervisor-active-item').count(), 2);

  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((nextTheme) => {
      document.documentElement.dataset.theme = nextTheme;
    }, theme);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    assert.equal(overflow, false, `390px ${theme} must not overflow horizontally`);
  }

  await page.getByTestId('supervisor-active-open-child-1').click();
  const selected = await page.evaluate(
    () => (window as unknown as { __selected: string[] }).__selected,
  );
  assert.deepEqual(selected, ['child-1']);
});

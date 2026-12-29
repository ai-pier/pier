import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost, PierWebState } from '@ai-pier/core/plugin';
import type { MatterWorkspaceSnapshot } from '../src/model.ts';
import { COORDINATORS_SCOPE, STANDALONE_SCOPE, model } from '../src/web/sidebar-model.ts';
import { createSidebarScope } from '../src/web/sidebar-scope.ts';

function makeSession(
  id: string,
  state: Session['activity']['state'] = 'idle',
  updatedAt = '2026-12-22T01:00:00.000Z',
): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '/tmp/work',
    updatedAt,
    activity: { state },
  };
}

function makeWorkspace(): MatterWorkspaceSnapshot {
  const now = '2026-12-22T01:00:00.000Z';
  const policy = { defaultMaxAutoRounds: 5, autoWakeSupervisors: true };
  return {
    enabled: true,
    revision: 1,
    matters: [
      {
        id: 'm-alpha',
        title: 'Alpha',
        summary: '',
        status: 'active',
        parentId: null,
        policy,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'm-alpha-sub',
        title: 'Alpha Sub',
        summary: '',
        status: 'active',
        parentId: 'm-alpha',
        policy,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'm-beta',
        title: 'Beta',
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
        sessionId: 's-alpha-lead',
        matterId: 'm-alpha',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: now,
        updatedAt: now,
      },
      {
        sessionId: 's-alpha-member',
        matterId: 'm-alpha-sub',
        role: 'member',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: now,
        updatedAt: now,
      },
      {
        sessionId: 's-beta-lead',
        matterId: 'm-beta',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: now,
        updatedAt: now,
      },
    ],
    delegations: [],
    memoryCounts: {},
  };
}

function createFakeHost(initialState: PierWebState) {
  let state = initialState;
  const listeners = new Set<() => void>();
  const selectedCalls: string[] = [];
  let invalidations = 0;

  const host = {
    getState: () => state,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    selectSession(id: string) {
      selectedCalls.push(id);
      state = { ...state, selectedSessionId: id };
      for (const fn of listeners) fn();
    },
    invalidate() {
      invalidations += 1;
    },
  } as unknown as PierWebPluginHost;

  return {
    host,
    selectedCalls,
    get invalidations() {
      return invalidations;
    },
    setState(patch: Partial<PierWebState>) {
      state = { ...state, ...patch };
      for (const fn of listeners) fn();
    },
  };
}

test('createSidebarScope orthogonal filterScope state machine & partitioner contract', () => {
  const sessions = [
    makeSession('s-alpha-lead', 'running'),
    makeSession('s-alpha-member', 'running'),
    makeSession('s-beta-lead', 'idle'),
    makeSession('s-standalone', 'running'),
  ];
  const workspace = makeWorkspace();
  const m = model(workspace);
  const fake = createFakeHost({
    sessions,
    selectedSessionId: 's-alpha-lead',
    devices: [],
    runtimes: [],
  });
  const scope = createSidebarScope(
    fake.host,
    () => workspace,
    () => {},
  );

  // 1. Normal mode: focus standalone -> standaloneFocused=true, suppressStandalone=false
  scope.setScope(STANDALONE_SCOPE, '');
  assert.deepEqual(scope.resolveSidebarPartition(m, sessions, { hasActiveFilter: false }), {
    suppressStandalone: false,
    standaloneFocused: true,
    suppressEmptyState: false,
  });

  // Normal mode: focus coordinators -> suppressStandalone=true, standaloneFocused=false
  scope.setScope(COORDINATORS_SCOPE, '');
  assert.deepEqual(scope.resolveSidebarPartition(m, sessions, { hasActiveFilter: false }), {
    suppressStandalone: true,
    standaloneFocused: false,
    suppressEmptyState: false,
  });

  // 2. Enter filter mode: starts at across-all-scopes (''), standalone visible, not focused
  assert.deepEqual(scope.resolveSidebarPartition(m, sessions, { hasActiveFilter: true }), {
    suppressStandalone: false,
    standaloneFocused: false,
    suppressEmptyState: false,
  });
  assert.deepEqual(scope.resolveEffectiveFilterScope(m), { scope: '', drillId: '' });

  // 3. Filter mode: toggle coordinators -> narrows, suppresses standalone, never auto-selects session
  const beforeSelectCount = fake.selectedCalls.length;
  scope.toggleFilterScope(COORDINATORS_SCOPE);
  assert.equal(fake.selectedCalls.length, beforeSelectCount);
  // Read-only non-sidebar partition callers omit filterCtx; they must NEVER wipe filterScope!
  assert.deepEqual(scope.resolveSidebarPartition(m, sessions, undefined), {
    suppressStandalone: true,
    standaloneFocused: false,
    suppressEmptyState: true,
  });
  assert.deepEqual(scope.resolveEffectiveFilterScope(m), {
    scope: COORDINATORS_SCOPE,
    drillId: '',
  });
  assert.deepEqual(scope.resolveSidebarPartition(m, sessions, { hasActiveFilter: true }), {
    suppressStandalone: true,
    standaloneFocused: false,
    suppressEmptyState: true,
  });

  // Clicking highlighted coordinators again returns to across-all-scopes ('')
  scope.toggleFilterScope(COORDINATORS_SCOPE);
  assert.deepEqual(scope.resolveEffectiveFilterScope(m), { scope: '', drillId: '' });
  assert.deepEqual(scope.resolveSidebarPartition(m, sessions, { hasActiveFilter: true }), {
    suppressStandalone: false,
    standaloneFocused: false,
    suppressEmptyState: false,
  });

  // 4. Filter mode: toggle standalone -> standaloneFocused=true, suppressEmptyState=true
  scope.toggleFilterScope(STANDALONE_SCOPE);
  assert.equal(fake.selectedCalls.length, beforeSelectCount);
  assert.deepEqual(scope.resolveSidebarPartition(m, sessions, { hasActiveFilter: true }), {
    suppressStandalone: false,
    standaloneFocused: true,
    suppressEmptyState: true,
  });

  // 5. Filter mode: select sub-matter -> resolves root + drill, suppresses standalone, no autoSelect
  scope.setFilterScope('m-alpha', 'm-alpha-sub');
  assert.equal(fake.selectedCalls.length, beforeSelectCount);
  assert.deepEqual(scope.resolveEffectiveFilterScope(m), {
    scope: 'm-alpha',
    drillId: 'm-alpha-sub',
  });
  assert.deepEqual(scope.resolveSidebarPartition(m, sessions, { hasActiveFilter: true }), {
    suppressStandalone: true,
    standaloneFocused: false,
    suppressEmptyState: true,
  });

  // 6. Exiting filter mode with explicit filterScope promotes it smoothly to normal focusedScope
  assert.deepEqual(scope.resolveSidebarPartition(m, sessions, { hasActiveFilter: false }), {
    suppressStandalone: true,
    standaloneFocused: false,
    suppressEmptyState: false,
  });
  assert.equal(scope.resolveEffectiveScope(m, sessions, 's-alpha-lead'), 'm-alpha');
  assert.equal(scope.drillMatterId, 'm-alpha-sub');
  assert.equal(scope.filterScope, '');
  assert.equal(fake.selectedCalls.length, beforeSelectCount);

  scope.dispose();
});

test('selecting a session during filter mode never hijacks normal focusedScope', () => {
  const sessions = [
    makeSession('s-alpha-lead', 'running'),
    makeSession('s-alpha-member', 'running'),
    makeSession('s-beta-lead', 'running'),
    makeSession('s-standalone', 'running'),
  ];
  const workspace = makeWorkspace();
  const m = model(workspace);
  const fake = createFakeHost({
    sessions,
    selectedSessionId: 's-alpha-lead',
    devices: [],
    runtimes: [],
  });
  const scope = createSidebarScope(
    fake.host,
    () => workspace,
    () => {},
  );

  // User explicitly focuses Coordinators in normal mode.
  scope.setScope(COORDINATORS_SCOPE, '');
  assert.equal(scope.resolveEffectiveScope(m, sessions, 's-alpha-lead'), COORDINATORS_SCOPE);

  // User switches to Running filter (stays on across-all-scopes) and inspects a standalone session and a Beta session.
  scope.syncFilterActive(true);
  fake.setState({ selectedSessionId: 's-standalone' });
  fake.setState({ selectedSessionId: 's-beta-lead' });

  // Returning to All restores Coordinators untouched!
  scope.syncFilterActive(false);
  assert.equal(scope.resolveEffectiveScope(m, sessions, 's-beta-lead'), COORDINATORS_SCOPE);

  // Same check when user originally focused Alpha and inspects standalone during filter mode.
  scope.setScope('m-alpha', '');
  scope.syncFilterActive(true);
  fake.setState({ selectedSessionId: 's-standalone' });
  scope.syncFilterActive(false);
  assert.equal(scope.resolveEffectiveScope(m, sessions, 's-standalone'), 'm-alpha');

  scope.dispose();
});

test('selecting an active standalone session in parallel tree mode keeps matters scope instead of hijacking to standalone tab', () => {
  const sessions = [makeSession('s-alpha-lead', 'running'), makeSession('s-standalone', 'running')];
  const workspace = makeWorkspace();
  const m = model(workspace);
  const fake = createFakeHost({
    sessions,
    selectedSessionId: 's-alpha-lead',
    devices: [],
    runtimes: [],
  });
  const storage = new Map<string, string>([['pier.matters.sidebar.parallelTree.v1', '1']]);
  const prevWindow = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      innerWidth: 1280,
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });
  try {
    const scope = createSidebarScope(
      fake.host,
      () => workspace,
      () => {},
    );
    scope.setScope('m-alpha', '');
    fake.setState({ selectedSessionId: 's-standalone' });
    assert.equal(scope.resolveEffectiveScope(m, sessions, 's-standalone'), 'm-alpha');

    // When parallel tree is OFF, selecting a standalone session still switches to standalone scope.
    storage.delete('pier.matters.sidebar.parallelTree.v1');
    fake.setState({ selectedSessionId: 's-alpha-lead' });
    fake.setState({ selectedSessionId: 's-standalone' });
    assert.equal(scope.resolveEffectiveScope(m, sessions, 's-standalone'), STANDALONE_SCOPE);
    scope.dispose();
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
    }
  }
});

test('a new selection waits for membership even when the host has no catalog revision', () => {
  const workspace = makeWorkspace();
  const sessions = [makeSession('s-alpha-lead'), makeSession('s-alpha-member')];
  const fake = createFakeHost({
    sessions,
    selectedSessionId: 's-alpha-lead',
    devices: [],
    runtimes: [],
  });
  let checks = 0;
  const scope = createSidebarScope(
    fake.host,
    () => workspace,
    () => {
      checks++;
    },
  );
  scope.setScope('m-alpha');
  scope.syncSelection();
  scope.markRefreshed();

  workspace.pendingSessionIds = ['new'];
  const next = [...sessions, makeSession('new', 'running')];
  fake.setState({ sessions: next, selectedSessionId: 'new' });
  assert.equal(checks, 1);
  assert.equal(scope.resolveEffectiveScope(model(workspace), next, 'new'), 'm-alpha');
  scope.setScope(STANDALONE_SCOPE, '', { autoSelect: true });
  assert.deepEqual(fake.selectedCalls, []);
  scope.setScope('m-alpha');
  delete workspace.pendingSessionIds;
  scope.syncSelection();
  assert.equal(scope.resolveEffectiveScope(model(workspace), next, 'new'), STANDALONE_SCOPE);
  scope.dispose();
});

test('passive catalogRevision bypasses 5s cooldown on new session IDs or missing focused-matter bindings while throttling status jitter', () => {
  const sessions = [makeSession('s-alpha-lead', 'running')];
  let workspace = makeWorkspace();
  let nowMs = 10_000;
  let refreshCount = 0;

  const fake = createFakeHost({
    sessions,
    selectedSessionId: 's-alpha-lead',
    catalogRevision: 1,
    devices: [],
    runtimes: [],
  });
  const scope = createSidebarScope(
    fake.host,
    () => workspace,
    () => {
      refreshCount += 1;
    },
    { cooldownMs: 5_000, now: () => nowMs },
  );
  scope.setScope('m-alpha', '');
  scope.markRefreshed();
  assert.equal(refreshCount, 0);

  // 1. Focused matter m-alpha has missing binding s-alpha-member -> first revision bump bypasses 5s cooldown immediately.
  nowMs += 300;
  fake.setState({ catalogRevision: 2 });
  assert.equal(
    refreshCount,
    1,
    'missing binding in focused matter must bypass 5s cooldown immediately',
  );

  // 2. Repeated status jitter with identical missing signature stays throttled inside 5s cooldown.
  nowMs += 400;
  fake.setState({
    sessions: [makeSession('s-alpha-lead', 'idle')],
    catalogRevision: 3,
  });
  assert.equal(refreshCount, 1, 'repeated jitter without new session must remain throttled');

  // 3. Brand-new session ID appears in catalog -> bypasses 5s cooldown immediately!
  nowMs += 500;
  fake.setState({
    sessions: [
      makeSession('s-alpha-lead', 'idle'),
      makeSession('s-alpha-member', 'running'),
      makeSession('s-brand-new', 'running'),
    ],
    catalogRevision: 4,
  });
  assert.equal(refreshCount, 2, 'brand-new session ID must bypass 5s passive refresh cooldown');

  // 4. Subsequent high-frequency status updates on already-known sessions stay throttled!
  nowMs += 200;
  fake.setState({
    sessions: [
      makeSession('s-alpha-lead', 'running'),
      makeSession('s-alpha-member', 'idle'),
      makeSession('s-brand-new', 'idle'),
    ],
    catalogRevision: 5,
  });
  assert.equal(refreshCount, 2, 'status jitter on known sessions must respect 5s cooldown');

  // 5. After cooldown elapses (or when workspace revision updates with a newly missing binding), refresh triggers cleanly.
  workspace = { ...workspace, revision: 2 };
  nowMs += 5_100;
  fake.setState({ catalogRevision: 6 });
  assert.equal(refreshCount, 3, 'refresh runs once cooldown elapses');

  scope.dispose();
});

test('setScope autoSelect defers cleanly while catalog is empty and selects coordinator once sessions finish loading', () => {
  const workspace = makeWorkspace();
  const fake = createFakeHost({
    sessions: [],
    selectedSessionId: undefined,
    catalogRevision: undefined,
    devices: [],
    runtimes: [],
  });
  const scope = createSidebarScope(
    fake.host,
    () => workspace,
    () => {},
  );

  // User focuses Beta while /api/sessions is still loading (sessions === []).
  scope.setScope('m-beta', '', { autoSelect: true });
  assert.deepEqual(fake.selectedCalls, []);

  // Catalog finishes loading -> Beta coordinator is automatically selected!
  fake.setState({
    sessions: [makeSession('s-alpha-lead', 'idle'), makeSession('s-beta-lead', 'running')],
    catalogRevision: 1,
  });
  assert.deepEqual(fake.selectedCalls, ['s-beta-lead']);

  // Once consumed, clearing selectedSessionId (e.g. clicking New Chat) must NOT hijack back!
  fake.setState({ selectedSessionId: undefined, catalogRevision: 2 });
  assert.deepEqual(fake.selectedCalls, ['s-beta-lead']);

  scope.dispose();
});

test('P1-5: permanently missing binding on focused matter stays throttled across 20 unrelated workspace mutations within 2s', () => {
  const sessions = [makeSession('s-alpha-lead', 'running')];
  let workspace = makeWorkspace();
  let nowMs = 50_000;
  let refreshCount = 0;

  const fake = createFakeHost({
    sessions,
    selectedSessionId: 's-alpha-lead',
    catalogRevision: 1,
    devices: [],
    runtimes: [],
  });
  const scope = createSidebarScope(
    fake.host,
    () => workspace,
    () => {
      refreshCount += 1;
    },
    { cooldownMs: 5_000, now: () => nowMs },
  );
  scope.setScope('m-alpha', '');
  scope.markRefreshed();

  // First catalog bump sees missing binding `s-alpha-member` -> bypasses cooldown once.
  nowMs += 100;
  fake.setState({ catalogRevision: 2 });
  assert.equal(refreshCount, 1);

  // Next 19 unrelated matter edits (bumping workspace.revision 2..20) + 19 catalogRevision bumps within 2s:
  // focused matter's missing binding ID set (`s-alpha-member`) is unchanged -> strictly throttled!
  for (let i = 2; i <= 20; i++) {
    nowMs += 100;
    workspace = {
      ...workspace,
      revision: i,
      matters: workspace.matters.map((m) =>
        m.id === 'm-beta' ? { ...m, summary: `unrelated-edit-${i}` } : m,
      ),
    };
    fake.setState({ catalogRevision: i + 1 });
  }
  assert.equal(
    refreshCount,
    1,
    'unrelated workspace mutations must not cause a refresh storm for unchanged missing bindings',
  );

  // Adding a genuinely NEW missing binding to the focused matter DOES bypass cooldown immediately.
  nowMs += 100;
  workspace = {
    ...workspace,
    revision: 21,
    bindings: [
      ...workspace.bindings,
      {
        sessionId: 's-alpha-new-missing',
        matterId: 'm-alpha',
        role: 'member',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: '2026-12-22T01:05:00.000Z',
        updatedAt: '2026-12-22T01:05:00.000Z',
      },
    ],
  };
  fake.setState({ catalogRevision: 22 });
  assert.equal(refreshCount, 2, 'new missing binding ID in focused matter must bypass cooldown');

  scope.dispose();
});

test('P1-6: bumping newSessionEpoch or leaving console cancels pending autoSelect before catalog arrives', () => {
  const workspace = makeWorkspace();
  const fake = createFakeHost({
    sessions: [],
    selectedSessionId: undefined,
    catalogRevision: undefined,
    newSessionEpoch: 0,
    consoleActive: true,
    devices: [],
    runtimes: [],
  });
  const scope = createSidebarScope(
    fake.host,
    () => workspace,
    () => {},
  );

  // 1. User selects Beta while sessions are empty, then manually clicks "New Chat" (newSessionEpoch++).
  scope.setScope('m-beta', '', { autoSelect: true });
  fake.setState({ newSessionEpoch: 1 });
  fake.setState({
    sessions: [makeSession('s-alpha-lead', 'idle'), makeSession('s-beta-lead', 'running')],
    catalogRevision: 1,
  });
  assert.deepEqual(
    fake.selectedCalls,
    [],
    'clicking New Chat while catalog loads must cancel deferred autoSelect',
  );

  // 2. Leaving console (consoleActive: false) also cancels deferred autoSelect.
  fake.setState({ sessions: [], catalogRevision: 2 });
  scope.setScope('m-alpha', '', { autoSelect: true });
  fake.setState({ consoleActive: false });
  fake.setState({
    consoleActive: true,
    sessions: [makeSession('s-alpha-lead', 'running')],
    catalogRevision: 3,
  });
  assert.deepEqual(
    fake.selectedCalls,
    [],
    'leaving console view while catalog loads must cancel deferred autoSelect',
  );

  scope.dispose();
});

test('R2-P1-5: 20 new bound sessions in unrelated matter within 290ms trigger at most 1 refresh under 5s cooldown', () => {
  const initialSessions = [
    makeSession('s-alpha-lead', 'running'),
    makeSession('s-alpha-member', 'idle'),
  ];
  let workspace = makeWorkspace();
  let nowMs = 80_000;
  let refreshCount = 0;

  const fake = createFakeHost({
    sessions: initialSessions,
    selectedSessionId: 's-alpha-lead',
    catalogRevision: 1,
    devices: [],
    runtimes: [],
  });
  const scope = createSidebarScope(
    fake.host,
    () => workspace,
    () => {
      refreshCount += 1;
    },
    { cooldownMs: 5_000, now: () => nowMs },
  );
  scope.setScope('m-alpha', '');
  assert.equal(refreshCount, 0);

  // 20 consecutive new bound sessions added to unrelated matter m-beta across ~290ms:
  // first passive bump runs (lastRefreshAt === 0), remaining 19 stay throttled by 5s cooldown!
  let currentSessions = [...initialSessions];
  for (let i = 1; i <= 20; i++) {
    nowMs += 14;
    const sid = `s-beta-burst-${i}`;
    workspace = {
      ...workspace,
      revision: i + 1,
      bindings: [
        ...workspace.bindings,
        {
          sessionId: sid,
          matterId: 'm-beta',
          role: 'member',
          contextMode: 'collaborate',
          workState: 'active',
          joinedAt: '2026-12-22T02:00:00.000Z',
          updatedAt: '2026-12-22T02:00:00.000Z',
        },
      ],
    };
    currentSessions = [...currentSessions, makeSession(sid, 'running')];
    fake.setState({ sessions: currentSessions, catalogRevision: i + 1 });
  }
  assert.equal(
    refreshCount,
    1,
    '20 new bound sessions in unrelated matter within 290ms must trigger at most 1 refresh',
  );

  // Adding 1 new bound session inside focused matter m-alpha's subtree DOES bypass cooldown immediately.
  nowMs += 14;
  workspace = {
    ...workspace,
    revision: 22,
    bindings: [
      ...workspace.bindings,
      {
        sessionId: 's-alpha-new-sub',
        matterId: 'm-alpha-sub',
        role: 'member',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: '2026-12-22T02:01:00.000Z',
        updatedAt: '2026-12-22T02:01:00.000Z',
      },
    ],
  };
  currentSessions = [...currentSessions, makeSession('s-alpha-new-sub', 'running')];
  fake.setState({ sessions: currentSessions, catalogRevision: 22 });
  assert.equal(
    refreshCount,
    2,
    'new bound session inside focused matter subtree must bypass 5s cooldown immediately',
  );

  scope.dispose();
});

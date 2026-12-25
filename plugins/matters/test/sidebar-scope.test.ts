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

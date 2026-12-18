import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveDeviceBadgeState } from '../src/web/device-badge.ts';
import type { FilesContextResponse } from '../src/model.ts';

function context(overrides: Partial<FilesContextResponse> = {}): FilesContextResponse {
  return {
    deviceId: 'dev_1',
    deviceName: 'Lane Workstation',
    local: true,
    online: true,
    root: '/workspaces/demo',
    canWrite: true,
    maxReadBytes: 1_000_000,
    pluginAvailable: true,
    ...overrides,
  };
}

test('badge is loading while the root load is in flight for a real target', () => {
  const state = resolveDeviceBadgeState({
    workspaceCtx: null,
    treeLoading: true,
    rootError: false,
    hasTarget: true,
  });
  assert.equal(state.kind, 'loading');
});

test('badge settles to error when the root load fails without context (404/400/500)', () => {
  const state = resolveDeviceBadgeState({
    workspaceCtx: null,
    treeLoading: false,
    rootError: true,
    hasTarget: true,
  });
  assert.equal(state.kind, 'error');
});

test('badge shows error even when context arrived but the root tree is missing', () => {
  // Reproduces the missing-workdir case: /context succeeds (best-effort stat),
  // /tree returns root_not_found 404. The badge must not render the device name
  // as if the root were healthy and must never stay on "loading".
  const state = resolveDeviceBadgeState({
    workspaceCtx: context(),
    treeLoading: false,
    rootError: true,
    hasTarget: true,
  });
  assert.equal(state.kind, 'error');
  assert.equal(state.local, true);
});

test('badge is ready with local/remote identity once the root load succeeds', () => {
  const local = resolveDeviceBadgeState({
    workspaceCtx: context(),
    treeLoading: false,
    rootError: false,
    hasTarget: true,
  });
  assert.deepEqual(local, { kind: 'ready', local: true, deviceName: 'Lane Workstation' });

  const remote = resolveDeviceBadgeState({
    workspaceCtx: context({ local: false, deviceName: 'Build Node 7' }),
    treeLoading: false,
    rootError: false,
    hasTarget: true,
  });
  assert.equal(remote.kind, 'ready');
  assert.equal(remote.local, false);
  assert.equal(remote.deviceName, 'Build Node 7');
});

test('badge does not stay loading for a pane with no session or cwd target', () => {
  const state = resolveDeviceBadgeState({
    workspaceCtx: null,
    treeLoading: false,
    rootError: false,
    hasTarget: false,
  });
  assert.equal(state.kind, 'idle');
});

test('a later successful load clears the error state', () => {
  const retrying = resolveDeviceBadgeState({
    workspaceCtx: null,
    treeLoading: true,
    rootError: false,
    hasTarget: true,
  });
  assert.equal(retrying.kind, 'loading');
  const recovered = resolveDeviceBadgeState({
    workspaceCtx: context(),
    treeLoading: false,
    rootError: false,
    hasTarget: true,
  });
  assert.equal(recovered.kind, 'ready');
});

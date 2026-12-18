import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { PermissionMode } from '../packages/core/src/index.ts';
import {
  WorkspacePermissionSettingsStore,
  applyCreatePermissionChain,
  normalizeSessionReference,
  parseWorkspaceDispatchPermissionModeOption,
  resolveCreatePermissionMode,
  type CreatePermissionResolutionDeps,
} from '../apps/daemon/src/permission-defaults.ts';

const codexModes: PermissionMode[] = [
  { id: 'full-access', label: 'Full', description: '' },
  { id: 'auto-review', label: 'Auto', description: '' },
  { id: 'ask-user', label: 'Ask', description: '' },
  { id: 'read-only', label: 'Read', description: '' },
];
const claudeModes: PermissionMode[] = [
  { id: 'bypassPermissions', label: 'Bypass', description: '' },
  { id: 'acceptEdits', label: 'Accept', description: '' },
  { id: 'default', label: 'Default', description: '', requiresConfirmation: true },
  { id: 'plan', label: 'Plan', description: '' },
];

function deps(
  overrides: Partial<CreatePermissionResolutionDeps> = {},
): CreatePermissionResolutionDeps {
  return {
    permissionModes: () => codexModes,
    readSessionPermissionMode: async () => undefined,
    resolvers: [],
    workspaceDefault: () => undefined,
    ...overrides,
  };
}

const baseInput = { agent: 'codex' as const, cwd: '/repo' };

test('explicit permission mode is authoritative and never remapped', async () => {
  const result = await resolveCreatePermissionMode(deps(), {
    ...baseInput,
    explicitPermissionMode: 'some-runtime-specific-id',
  });
  assert.equal(result.source, 'explicit');
  assert.equal(result.permissionMode, 'some-runtime-specific-id');
});

test('caller session mode maps across runtimes without escalation', async () => {
  const result = await resolveCreatePermissionMode(
    deps({
      permissionModes: () => claudeModes,
      readSessionPermissionMode: async () => 'full-access',
    }),
    { ...baseInput, callerSessionId: 'caller-1' },
  );
  assert.equal(result.source, 'caller');
  assert.equal(result.permissionMode, 'bypassPermissions');
});

test('caller auto tier maps to target auto id', async () => {
  const result = await resolveCreatePermissionMode(
    deps({ readSessionPermissionMode: async () => 'auto' }),
    { ...baseInput, callerSessionId: 'caller-1' },
  );
  assert.equal(result.permissionMode, 'auto-review');
});

test('unmappable higher-priority caller mode stops the chain', async () => {
  let pluginCalled = false;
  const result = await resolveCreatePermissionMode(
    deps({
      permissionModes: () => [],
      readSessionPermissionMode: async () => 'full-access',
      resolvers: [
        {
          pluginId: 'matters',
          resolve: async () => {
            pluginCalled = true;
            return 'full-access';
          },
        },
      ],
      workspaceDefault: () => 'full-access',
    }),
    { ...baseInput, callerSessionId: 'caller-1' },
  );
  assert.equal(result.source, 'native');
  assert.equal(result.permissionMode, undefined);
  assert.equal(pluginCalled, false);
});

test('plugin resolver contributes after caller has no mode', async () => {
  const result = await resolveCreatePermissionMode(
    deps({
      permissionModes: () => claudeModes,
      resolvers: [{ pluginId: 'matters', resolve: async () => 'auto' }],
    }),
    { ...baseInput, pluginData: { matters: { matterId: 'm1' } } },
  );
  assert.equal(result.source, 'plugin');
  assert.equal(result.permissionMode, 'acceptEdits');
});

test('first resolver returning a mode wins; empty resolver falls through', async () => {
  const result = await resolveCreatePermissionMode(
    deps({
      resolvers: [
        { pluginId: 'a', resolve: async () => undefined },
        { pluginId: 'b', resolve: async () => 'ask' },
      ],
    }),
    baseInput,
  );
  assert.equal(result.source, 'plugin');
  assert.equal(result.permissionMode, 'ask-user');
});

test('unmappable plugin mode stops before workspace default', async () => {
  const result = await resolveCreatePermissionMode(
    deps({
      permissionModes: () => [],
      resolvers: [{ pluginId: 'matters', resolve: async () => 'read-only' }],
      workspaceDefault: () => 'full-access',
    }),
    baseInput,
  );
  assert.equal(result.source, 'native');
  assert.equal(result.permissionMode, undefined);
});

test('workspace default is used when nothing higher applies', async () => {
  const result = await resolveCreatePermissionMode(
    deps({ workspaceDefault: () => 'read-only' }),
    baseInput,
  );
  assert.equal(result.source, 'workspace');
  assert.equal(result.permissionMode, 'read-only');
});

test('native default is the final fallback', async () => {
  const result = await resolveCreatePermissionMode(deps(), baseInput);
  assert.equal(result.source, 'native');
  assert.equal(result.permissionMode, undefined);
});

test('resolver throwing is observable and skipped, chain continues', async () => {
  const warnings: string[] = [];
  const result = await resolveCreatePermissionMode(
    deps({
      resolvers: [
        {
          pluginId: 'broken',
          resolve: async () => {
            throw new Error('boom');
          },
        },
        { pluginId: 'ok', resolve: async () => 'ask' },
      ],
      warn: (code) => warnings.push(code),
    }),
    baseInput,
  );
  assert.equal(result.permissionMode, 'ask-user');
  assert.ok(warnings.includes('permission_default_resolver_failed'));
});

test('applyCreatePermissionChain injects resolved mode and preserves explicit settings', async () => {
  const injected = await applyCreatePermissionChain(deps({ workspaceDefault: () => 'auto' }), {
    ...baseInput,
    settings: { model: 'm' },
  });
  assert.deepEqual(injected, { model: 'm', permissionMode: 'auto-review' });

  const explicit = await applyCreatePermissionChain(deps({ workspaceDefault: () => 'auto' }), {
    ...baseInput,
    settings: { permissionMode: 'ask-user' },
  });
  assert.deepEqual(explicit, { permissionMode: 'ask-user' });
});

test('parseWorkspaceDispatchPermissionModeOption accepts tiers and unset', () => {
  assert.equal(parseWorkspaceDispatchPermissionModeOption('read-only'), 'read-only');
  assert.equal(parseWorkspaceDispatchPermissionModeOption(' full-access '), 'full-access');
  assert.equal(parseWorkspaceDispatchPermissionModeOption('unset'), null);
  assert.equal(parseWorkspaceDispatchPermissionModeOption(''), null);
  assert.equal(parseWorkspaceDispatchPermissionModeOption(null), undefined);
  assert.equal(parseWorkspaceDispatchPermissionModeOption('nope'), undefined);
});

test('normalizeSessionReference trims and bounds', () => {
  assert.equal(normalizeSessionReference('  abc '), 'abc');
  assert.equal(normalizeSessionReference(''), undefined);
  assert.equal(normalizeSessionReference('x'.repeat(201)), undefined);
  assert.equal(normalizeSessionReference(42), undefined);
});

test('WorkspacePermissionSettingsStore persists, reads and clears atomically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-ws-perm-'));
  try {
    const store = new WorkspacePermissionSettingsStore(dir);
    assert.equal(store.getDefaultDispatchPermissionMode(), undefined);
    store.setDefaultDispatchPermissionMode('read-only');
    assert.equal(store.getDefaultDispatchPermissionMode(), 'read-only');
    const onDisk = JSON.parse(await readFile(join(dir, 'workspace-settings.json'), 'utf8'));
    assert.equal(onDisk.defaultDispatchPermissionMode, 'read-only');
    store.setDefaultDispatchPermissionMode(null);
    assert.equal(store.getDefaultDispatchPermissionMode(), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

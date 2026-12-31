import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Command } from 'commander';
import type { FastifyInstance } from 'fastify';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import type { Adapter, NativeSession } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { PierClient } from '@ai-pier/sdk';
import { registerCli } from '../src/cli.ts';
import { MattersClient } from '../src/client.ts';
import { createMattersPlugin } from '../src/index.ts';
import { profileRoles } from '../src/model.ts';
import { registerBootstrapRoute } from '../src/routes/bootstrap.ts';
import type { MatterRouteContext } from '../src/routes/context.ts';
import { registerDelegationRoutes } from '../src/routes/delegations.ts';
import { registerDispatchRoute } from '../src/routes/dispatch.ts';
import { registerGroupingRoutes } from '../src/routes/grouping.ts';
import { registerHandoverRoute } from '../src/routes/handover.ts';
import { registerMatterRoutes } from '../src/routes/matters.ts';
import { registerNativeGroupsRoutes } from '../src/routes/native-groups.ts';
import { registerDirectoryRoutes } from '../src/routes/directory.ts';
import { registerGlobalMemoryRoutes } from '../src/routes/global-memory.ts';
import { registerResolveRoute } from '../src/routes/resolve.ts';
import { registerRoutingEvidenceRoute } from '../src/routes/routing-evidence.ts';
import { registerSessionRoutes } from '../src/routes/sessions.ts';
import { registerSettingsRoutes } from '../src/routes/settings.ts';

const ROUTE_HELPER_FILES = new Set([
  'bootstrap-launch.ts',
  'context.ts',
  'directory-call-coordinator.ts',
  'dispatch-context.ts',
  'schemas.ts',
]);

const REGISTERED_ROUTE_FILES = new Set([
  'bootstrap.ts',
  'delegations.ts',
  'directory.ts',
  'dispatch.ts',
  'global-memory.ts',
  'grouping.ts',
  'handover.ts',
  'matters.ts',
  'native-groups.ts',
  'resolve.ts',
  'routing-evidence.ts',
  'sessions.ts',
  'settings.ts',
]);

// Map every HTTP route registered by plugin-matters to the exact Commander path
// under `pier` (verified against the live registerCli Command tree).
const ROUTE_TO_CLI_COMMAND: Readonly<Record<string, string>> = {
  'GET /matters/templates': 'matter templates',
  'GET /matters/workspace': 'matter list',
  'GET /matters': 'matter list',
  'POST /matters': 'matter create',
  'PUT /matters/order': 'matter reorder',
  'GET /matters/:matterId': 'matter show',
  'PATCH /matters/:matterId': 'matter update',
  'DELETE /matters/:matterId': 'matter delete',
  'GET /matters/:matterId/grants': 'matter grant list',
  'POST /matters/:matterId/grants': 'matter grant add',
  'DELETE /matters/:matterId/grants/:grantId': 'matter grant revoke',
  'GET /matters/:matterId/context-packs': 'matter context-pack',
  'PUT /matters/:matterId/context-packs/:role': 'matter context-pack',
  'DELETE /matters/:matterId/context-packs/:role': 'matter context-pack',
  'POST /matters/bootstrap': 'matter start',
  'GET /matters/dispatch-presets': 'matter preset list',
  'GET /matters/dispatch-presets/preview': 'matter preset preview',
  'POST /matters/dispatch-presets/preview': 'matter preset preview',
  'POST /matters/dispatch-presets/apply': 'matter preset apply',
  'POST /matters/dispatch-presets/custom': 'matter preset save',
  'GET /matters/settings': 'matter settings',
  'PATCH /matters/settings': 'matter settings',
  'PATCH /matters/sessions/:sessionId/index': 'matter note',
  'GET /matters/sessions/:sessionId/role': 'matter session-context',
  'GET /matters/sessions/:sessionId/context': 'matter session-context',
  'POST /matters/:matterId/sessions': 'matter assign',
  'DELETE /matters/sessions/:sessionId': 'matter unassign',
  'GET /matters/:matterId/memory': 'matter memory',
  'PUT /matters/:matterId/memory/:key': 'matter memory',
  'DELETE /matters/:matterId/memory/:key': 'matter memory delete',
  'GET /matters/delegations': 'matter delegations',
  'POST /matters/delegations': 'matter delegate',
  'POST /matters/delegations/:delegationId/takeover': 'matter takeover',
  'POST /matters/delegations/:delegationId/resume': 'matter resume',
  'POST /matters/delegations/:delegationId/worktree/cleanup': 'matter cleanup',
  'POST /matters/delegations/:delegationId/cancel': 'matter cancel',
  'PATCH /matters/delegations/:delegationId': 'matter delegation',
  'POST /matters/delegations/:delegationId/escalate': 'matter escalate',
  'DELETE /matters/delegations/:delegationId': 'matter delegation',
  'POST /matters/delegations/:delegationId/resolve': 'matter delegation resolve',
  'POST /matters/dispatch': 'matter dispatch',
  'POST /matters/:matterId/distill': 'matter distill-submit',
  'GET /matters/:matterId/progress': 'matter progress',
  'POST /matters/:matterId/handover': 'matter handover',
  'GET /matters/:matterId/roots': 'matter roots',
  'POST /matters/:matterId/roots': 'matter roots',
  'DELETE /matters/:matterId/roots': 'matter roots',
  'GET /matters/intake/guidance': 'matter guidance',
  'GET /matters/intake/candidates': 'matter intake candidates',
  'POST /matters/intake/route': 'matter intake route',
  'GET /matters/sessions/:sessionId/intake': 'matter intake show',
  'POST /matters/sessions/:sessionId/intake/undo': 'matter intake undo',
  'GET /plugins/matters/native-groups': 'matter groups',
  'POST /plugins/matters/native-groups/import': 'matter import-groups',
  'POST /plugins/matters/:matterId/learn-habits': 'matter learn-habits',
  'GET /plugins/matters/directory': 'matter directory list',
  'POST /plugins/matters/directory': 'matter directory register',
  'PATCH /plugins/matters/directory/:id': 'matter directory update',
  'DELETE /plugins/matters/directory/:id': 'matter directory remove',
  'POST /plugins/matters/directory/:id/call': 'matter directory call',
  'GET /plugins/matters/directory/calls': 'matter directory calls',
  'GET /plugins/matters/global-memory': 'matter global-memory list',
  'GET /plugins/matters/global-memory/:key': 'matter global-memory get',
  'PUT /plugins/matters/global-memory/:key': 'matter global-memory set',
  'DELETE /plugins/matters/global-memory/:key': 'matter global-memory delete',
};

// Explicit UI-only allowlist with rationale (every route outside ROUTE_TO_CLI_COMMAND must appear here).
const ROUTE_CLI_ALLOWLIST: Readonly<Record<string, string>> = {
  'POST /matters/:matterId/memory':
    'Web UI auto-slug memory creation convenience route; CLI uses explicit-key PUT via `pier matter memory <matterId> --set <key>`.',
  'POST /matters/sessions/:sessionId/intake/apply':
    'Web UI composer intake confirmation dock action; CLI submits decisions directly via `pier matter intake route`.',
  'POST /matters/sessions/:sessionId/intake/dismiss':
    'Web UI composer intake dismissal action; CLI marks standalone directly via `pier matter intake route --decision standalone`.',
  'GET /matters/routing-evidence':
    'Internal plugin-to-plugin routing evidence projection consumed by coordinator/captain plugins; CLI lists matters via `pier matter list`.',
};

function collectRegisteredRoutes(): string[] {
  const routes: string[] = [];
  const spyApi = {} as Record<string, (path: string) => void>;
  for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
    spyApi[method] = (path: string) => {
      routes.push(`${method.toUpperCase()} ${path}`);
    };
  }
  const fakeCtx = {} as MatterRouteContext;
  const fakeGrouping = {} as never;
  const api = spyApi as unknown as FastifyInstance;
  registerGroupingRoutes(api, fakeCtx, fakeGrouping);
  registerSettingsRoutes(api, fakeCtx);
  registerMatterRoutes(api, fakeCtx);
  registerBootstrapRoute(api, fakeCtx);
  registerSessionRoutes(api, fakeCtx);
  registerDelegationRoutes(api, fakeCtx);
  registerDispatchRoute(api, fakeCtx);
  registerHandoverRoute(api, fakeCtx);
  registerResolveRoute(api, fakeCtx);
  registerRoutingEvidenceRoute(api, fakeCtx);
  registerNativeGroupsRoutes(api, fakeCtx);
  registerDirectoryRoutes(api, fakeCtx);
  registerGlobalMemoryRoutes(api, fakeCtx);
  return routes.sort();
}

function collectCommanderPaths(root: Command, prefix: string[] = []): Set<string> {
  const paths = new Set<string>();
  for (const cmd of root.commands) {
    const next = [...prefix, cmd.name()];
    paths.add(next.join(' '));
    for (const sub of collectCommanderPaths(cmd, next)) {
      paths.add(sub);
    }
  }
  return paths;
}

test('HTTP-to-CLI parity guard: every plugin-matters HTTP route maps to a real Commander command or documented allowlist', async () => {
  // 1. Ensure no new route file in src/routes/ (including subdirectories) escaped the guard.
  const routeFiles = (
    await readdir(new URL('../src/routes/', import.meta.url), { recursive: true })
  )
    .map((file) => String(file).replaceAll('\\', '/'))
    .filter((file) => file.endsWith('.ts') && !ROUTE_HELPER_FILES.has(file))
    .sort();
  assert.deepEqual(
    routeFiles,
    [...REGISTERED_ROUTE_FILES].sort(),
    'Route file list changed — register the new file in cli-parity-guard.test.ts',
  );

  // 2. Collect every registered HTTP route & live Commander command tree.
  const routes = collectRegisteredRoutes();
  assert.ok(routes.length >= 45, `expected >= 45 routes, got ${routes.length}`);

  const program = new Command('pier');
  registerCli({
    program,
    client: () => {
      throw new Error('guard should not invoke network');
    },
    output: () => {},
    config: { port: 0, state: tmpdir(), baseUrl: 'http://127.0.0.1:0' },
    pluginDataDir: (id) => join(tmpdir(), id),
    env: {},
    options: {},
  });
  const cliPaths = collectCommanderPaths(program);

  // 3. Every route must be covered by a real Commander command or justified allowlist.
  const missing: string[] = [];
  const brokenMappings: string[] = [];
  for (const route of routes) {
    const mapped = ROUTE_TO_CLI_COMMAND[route];
    const allowed = ROUTE_CLI_ALLOWLIST[route];
    if (!mapped && !allowed) {
      missing.push(route);
      continue;
    }
    if (mapped && !cliPaths.has(mapped)) {
      brokenMappings.push(`${route} -> "${mapped}" (not found in Commander tree)`);
    }
    if (allowed && !allowed.trim()) {
      brokenMappings.push(`${route} has empty allowlist rationale`);
    }
  }
  assert.deepEqual(missing, [], `Uncovered Matters HTTP routes: ${missing.join(', ')}`);
  assert.deepEqual(brokenMappings, [], `Broken CLI mappings: ${brokenMappings.join('; ')}`);

  // 4. Reject stale mappings or allowlist entries that no longer correspond to real routes.
  const routeSet = new Set(routes);
  const stale = [
    ...Object.keys(ROUTE_TO_CLI_COMMAND).filter((r) => !routeSet.has(r)),
    ...Object.keys(ROUTE_CLI_ALLOWLIST).filter((r) => !routeSet.has(r)),
  ];
  assert.deepEqual(stale, [], `Stale route entries in parity guard: ${stale.join(', ')}`);
});

async function createCliServerFixture(t: TestContext, ambiguous = false) {
  const root = await mkdtemp(join(tmpdir(), 'pier-matters-cli-e2e-'));
  const sentMessages: Array<{ nativeId: string; text: string }> = [];
  const sessions = new Map<string, NativeSession>([
    [
      'lead-native',
      {
        nativeId: 'lead-native',
        title: 'Coordinator Session',
        activity: { state: 'idle' },
        cwd: root,
        updatedAt: '2026-12-22T10:00:00.000Z',
      },
    ],
    [
      'child-native',
      {
        nativeId: 'child-native',
        title: 'Worker Session',
        activity: { state: 'idle' },
        cwd: root,
        updatedAt: '2026-12-22T10:00:00.000Z',
      },
    ],
    [
      'solo-native',
      {
        nativeId: 'solo-native',
        title: 'Standalone Session',
        activity: { state: 'idle' },
        cwd: root,
        updatedAt: '2026-12-22T10:00:00.000Z',
      },
    ],
  ]);

  const adapter: Adapter = {
    agent: 'codex',
    supportedWireApis: ['openai-responses'],
    async create() {
      throw new Error('Preset checks must not launch a model');
    },
    async createModels() {
      return {
        models: [
          {
            id: 'local',
            name: 'Local',
            acceptsImages: true,
            isDefault: true,
            efforts: ['low', 'medium', 'high', 'xhigh'].map((id) => ({ id, description: id })),
          },
        ],
      };
    },
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const s = sessions.get(nativeId);
      if (!s) throw new Error('not_found');
      return s;
    },
    async read(nativeId) {
      const s = sessions.get(nativeId);
      if (!s) throw new Error('not_found');
      return {
        session: s,
        messages: [],
        turns: [],
        access: { mode: 'reply' },
      };
    },
    async send(nativeId, text) {
      sentMessages.push({ nativeId, text });
      return { nativeId, turnId: `turn-${sentMessages.length}` };
    },
  };

  const service = new PierService([{ adapter, source: 'codex-src' }], () => true);
  const listed = (await service.list()).sessions;
  const leadId = listed.find((s) => s.nativeId === 'lead-native')!.id;
  const childId = listed.find((s) => s.nativeId === 'child-native')!.id;
  const soloId = listed.find((s) => s.nativeId === 'solo-native')!.id;

  const journal = new SendJournal(join(root, 'journal'));
  const server = buildServer({
    service,
    journal,
    plugins: [
      createMattersPlugin({ coalesceMs: 60_000 }),
      {
        id: 'recipe',
        name: 'Recipe',
        version: '1.0.0',
        protocolVersion: 1,
        server(host) {
          host.registerProviderExtension!({
            providers: [
              {
                id: 'team',
                label: 'Team',
                wireApi: 'openai-responses',
                baseUrl: 'http://127.0.0.1:1',
                modelTiers: { codex: { flagship: 'large', balanced: 'base', fast: 'small' } },
                async listModels() {
                  return [
                    { id: 'model-a', aliases: ['large'], acceptsImages: true },
                    ...(ambiguous ? [{ id: 'org/large' }] : []),
                    { id: 'org/base' },
                    { id: 'org/small' },
                  ];
                },
              },
            ],
          });
        },
      },
    ],
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const sdkClient = new PierClient({ baseUrl: base, token: journal.token });

  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  async function runCli(args: string[]): Promise<unknown> {
    let captured: unknown;
    const program = new Command('pier');
    program.exitOverride();
    program.configureOutput({
      writeOut: () => {},
      writeErr: () => {},
    });
    registerCli({
      program,
      client: () => sdkClient,
      output: (value) => {
        captured = value;
      },
      config: { port: 0, state: root, baseUrl: base },
      pluginDataDir: (id) => join(root, id),
      env: {},
      options: {},
    });
    await program.parseAsync(['node', 'pier', ...args]);
    return captured;
  }

  return { runCli, leadId, childId, soloId, sentMessages, server, token: journal.token, sdkClient };
}

test('a provider alias colliding with another model suffix blocks the preset', async (t) => {
  const { runCli } = await createCliServerFixture(t, true);
  const preview = (await runCli([
    'matter',
    'preset',
    'preview',
    'official:single',
    '--providers',
    '{"codex":"team"}',
  ])) as import('../src/dispatch-presets.ts').PresetPreview;
  assert.equal(preview.status, 'partial');
  assert.ok(preview.issues.some((i) => i.blocking && i.message.includes('large')));
  assert.equal(preview.profiles.coordinator?.model, undefined);
});

test('workspace preset switching verifies the device, preserves other roles and detects stale writes', async (t) => {
  const { runCli, server, token } = await createCliServerFixture(t);
  const preset = (...args: string[]) => runCli(['matter', 'preset', ...args]);
  const list = async () =>
    (await preset('list')) as import('../src/dispatch-presets.ts').PresetList;
  const apply = (p: import('../src/dispatch-presets.ts').PresetPreview) =>
    preset('apply', p.id, '--token', p.token, '--confirm');
  const initial = await list();
  assert.equal(initial.presets.filter((x) => x.source === 'official').length, 4);
  const single = initial.presets.find((p) => p.id === 'official:single')!;
  assert.equal(single.status, 'ready');
  const tool = async (name: string, payload: object) =>
    server.inject({
      url: '/api/agent/tools/matter_preset_' + name + '?access=read',
      method: 'POST',
      payload,
      headers: { authorization: 'Bearer ' + token },
    });
  const check = await tool('preview', { id: single.id });
  assert.equal(check.statusCode, 200, check.body);
  assert.equal(check.json().token, single.token);
  assert.equal(
    (await tool('apply', { id: single.id, token: single.token, confirm: true })).statusCode,
    403,
  );
  assert.equal(single.issues.filter((i) => i.message.includes('原生账号')).length, 0);
  const providers = { codex: 'team' };
  const selected = await tool('preview', { id: single.id, providers });
  assert.equal(selected.statusCode, 200, selected.body);
  const viaCli = (await preset(
    'preview',
    single.id,
    '--providers',
    JSON.stringify(providers),
  )) as typeof single;
  assert.equal(viaCli.status, 'ready', JSON.stringify(viaCli.issues));
  assert.equal(selected.json().token, viaCli.token);
  assert.equal(viaCli.profiles.coordinator?.model, 'model-a');
  assert.equal(viaCli.profiles.work?.model, 'org/base');
  assert.equal(viaCli.profiles.fast?.model, 'org/small');
  assert.equal(viaCli.profiles.work?.effort, undefined);
  await assert.rejects(apply(viaCli), /重新预览/);
  await preset(
    'apply',
    single.id,
    '--providers',
    JSON.stringify(providers),
    '--token',
    viaCli.token,
    '--confirm',
  );
  const switched = await list();
  assert.equal(switched.current.work?.provider, 'team');
  assert.deepEqual(switched.presets.find((p) => p.id === single.id)!.changes, []);
  await apply(switched.undo!);
  const partial = initial.presets.find((p) => p.id === 'official:balanced')!;
  assert.equal(partial.status, 'partial');
  await assert.rejects(apply(partial), /claude/i);
  assert.deepEqual((await list()).current, {});
  await runCli([
    'matter',
    'settings',
    '--set',
    JSON.stringify({
      dispatchProfiles: {
        review: { agent: 'codex' },
        plan: { agent: 'codex', provider: 'native', model: 'local' },
      },
      rolePrompts: { work: 'keep' },
    }),
  ]);
  await assert.rejects(apply(single), /重新预览/);
  const before = await list();
  const { id } = (await preset('save', 'Mine', '--version', before.version)) as { id: string };
  await assert.rejects(preset('delete', id, '--version', before.version), /重新预览/);
  const profiles = JSON.stringify({
    work: { agent: 'codex', provider: 'native', model: 'local' },
    review: {},
  });
  const edit = (await preset('preview', '--profiles', profiles)) as typeof single;
  await preset('apply', '--profiles', profiles, '--token', edit.token, '--confirm');
  const changed = await list();
  assert.ok(!('enabled' in changed) && !('pilotEnabled' in changed));
  assert.equal(changed.current.work?.model, 'local');
  assert.equal(changed.current.review, undefined);
  assert.deepEqual(changed.current.plan, before.current.plan);
  await apply(changed.undo!);
  const restored = await list();
  assert.deepEqual(restored.current, before.current);
  assert.equal(restored.undo, undefined);
  await apply(restored.presets.find((p) => p.id === single.id)!);
  const active = await list();
  assert.equal(active.current.coordinator?.effort, 'high');
  assert.equal(active.current.fast?.effort, 'low');
  const same = active.presets.find((p) => p.id === single.id)!;
  assert.deepEqual(same.changes, []);
  assert.equal(((await apply(same)) as { applied: boolean }).applied, false);
  assert.deepEqual((await list()).undo, active.undo);
  await apply(active.presets.find((p) => p.id === id)!);
  const reset = await list();
  assert.deepEqual(reset.current, before.current, 'empty roles must reset to automatic routing');
  assert.deepEqual(
    ((await runCli(['matter', 'settings'])) as { rolePrompts: unknown }).rolePrompts,
    { work: 'keep' },
  );
  await preset('rename', id, 'New', '--version', reset.version);
  const renamed = await list();
  assert.equal(renamed.presets.find((x) => x.id === id)?.name, 'New');
  await preset('delete', id, '--version', renamed.version);
  const deleted = await list();
  assert.ok(!deleted.presets.some((x) => x.id === id));

  // Two named presets can resolve to the same concrete profiles.
  await apply(deleted.presets.find((p) => p.id === single.id)!);
  const copy = (await preset('save', 'Copy', '--version', (await list()).version)) as {
    id: string;
  };
  const copied = await list();
  assert.equal(copied.activeId, single.id);
  await apply(copied.presets.find((p) => p.id === copy.id)!);
  const selectedCopy = await list();
  assert.equal(selectedCopy.activeId, copy.id);
  assert.deepEqual(selectedCopy.undo?.profiles, copied.undo?.profiles);
  await apply(selectedCopy.undo!);
  const undone = await list();
  assert.deepEqual(undone.current, deleted.current);
  await preset('save', 'Manual', '--version', undone.version);
  assert.equal(
    (await list()).activeId,
    undefined,
    'saving without applying must not activate a matching snapshot',
  );
  await apply((await list()).presets.find((p) => p.id === copy.id)!);
  assert.equal((await list()).activeId, copy.id);
  await apply((await list()).undo!);
  assert.equal((await list()).activeId, undefined);
});

test('custom snapshots replace all roles, while metadata edits keep the saved roles', async (t) => {
  const { runCli, sdkClient } = await createCliServerFixture(t);
  const client = new MattersClient(sdkClient);
  const preset = (...args: string[]) => runCli(['matter', 'preset', ...args]);
  const current = { review: { agent: 'codex' } };
  await client.updateSettings({ dispatchProfiles: current });
  const { version } = await client.listDispatchPresets();
  const { id } = (await preset('save', 'Blank', '--profiles', '{}', '--version', version)) as {
    id: string;
  };
  const blank = await client.previewDispatchPreset({ id });
  const empty = Object.fromEntries(profileRoles.map((role) => [role, {}]));
  assert.deepEqual(blank.profiles, empty);
  const work = { agent: 'codex', provider: 'native', model: 'local' };
  await preset(
    'update',
    id,
    'Team',
    '--profiles',
    JSON.stringify({ work }),
    '--description',
    'A'.repeat(200),
    '--version',
    blank.version,
  );
  const edited = await client.previewDispatchPreset({ id });
  assert.equal(edited.description, 'A'.repeat(200));
  assert.deepEqual(edited.profiles, { ...empty, work });
  const update = { action: 'update', id, version: edited.version } as const;
  await assert.rejects(client.editDispatchPreset({ ...update, description: 'A'.repeat(201) }), {
    code: 'invalid_request',
  });
  const clear = (access: 'read' | 'read-write') =>
    sdkClient.callPluginAgentTool('matter_preset_custom', { ...update, description: '' }, access);
  await assert.rejects(clear('read'), { status: 403 });
  assert.deepEqual(await clear('read-write'), { id, action: 'update' });
  const after = await client.previewDispatchPreset({ id });
  assert.equal(after.name, 'Team');
  assert.equal(after.description, undefined);
  assert.deepEqual(after.profiles, edited.profiles);
  assert.deepEqual(after.current, current);
  assert.ok(!('currentEnabled' in after) && !('enabled' in after) && !('pilotEnabled' in after));
});

test('saving and applying a custom preset validates the snapshot before either write', async (t) => {
  const { sdkClient } = await createCliServerFixture(t);
  const client = new MattersClient(sdkClient);
  const current = { review: { agent: 'codex' } };
  await client.updateSettings({ dispatchProfiles: current });
  const { deviceId, version } = await client.listDispatchPresets();
  const work = { agent: 'codex', provider: 'native', model: 'local' };
  const profiles = { ...Object.fromEntries(profileRoles.map((role) => [role, {}])), work };
  const { token } = await client.previewDispatchPreset({ profiles, deviceId });
  const input = { action: 'save', name: 'Team', profiles, deviceId, version, token } as const;
  await assert.rejects(client.editDispatchPreset(input), { code: 'invalid_request' });
  await assert.rejects(client.editDispatchPreset({ ...input, confirm: true, profiles: {} }), {
    code: 'preset_changed',
  });
  const blocked = { ...profiles, work: { ...work, model: 'missing' } };
  const preview = await client.previewDispatchPreset({ profiles: blocked, deviceId });
  await assert.rejects(
    client.editDispatchPreset({ ...input, confirm: true, profiles: blocked, token: preview.token }),
    { code: 'preset_unavailable' },
  );
  assert.equal((await client.listDispatchPresets()).version, version);
  const saved = await client.editDispatchPreset({ ...input, confirm: true });
  assert.deepEqual(saved.settings?.dispatchProfiles, { work });
  const again = await client.previewDispatchPreset({ profiles, deviceId });
  const updated = await client.editDispatchPreset({
    ...input,
    action: 'update',
    id: saved.id,
    name: 'Updated',
    version: again.version,
    token: again.token,
    confirm: true,
  });
  assert.deepEqual(updated.settings, saved.settings);
  const applied = await client.listDispatchPresets();
  assert.equal(applied.activeId, saved.id);
  assert.equal(applied.presets.find((p) => p.id === saved.id)?.name, 'Updated');
  assert.equal(saved.settings?.autoGroupEnabled, false);
  const undo = await client.applyDispatchPreset({
    id: 'undo',
    token: applied.undo!.token,
    confirm: true,
  });
  assert.deepEqual(undo.settings.dispatchProfiles, current);
  assert.equal(undo.settings.autoGroupEnabled, false);
  assert.deepEqual((await client.previewDispatchPreset({ id: saved.id })).profiles, profiles);
});

test('preserving configured roles without changing any role keeps the applied identity and undo', async (t) => {
  const { sdkClient } = await createCliServerFixture(t);
  const client = new MattersClient(sdkClient);
  const { version } = await client.listDispatchPresets();
  const blank = await client.editDispatchPreset({
    action: 'save',
    name: 'Blank',
    profiles: {},
    version,
  });
  const work = { agent: 'codex', provider: 'native', model: 'local' };
  const profiles = { ...Object.fromEntries(profileRoles.map((role) => [role, {}])), work };
  const preview = await client.previewDispatchPreset({ profiles });
  const active = await client.editDispatchPreset({
    action: 'save',
    name: 'Active',
    profiles,
    version: preview.version,
    token: preview.token,
    confirm: true,
  });
  const input = { id: blank.id, preserveExisting: true };
  const keep = await client.previewDispatchPreset(input);
  assert.deepEqual(keep.skippedRoles, ['work']);
  const result = await client.applyDispatchPreset({ ...input, token: keep.token, confirm: true });
  assert.equal(result.applied, false);
  const after = await client.listDispatchPresets();
  assert.equal(after.activeId, active.id);
  assert.equal(after.version, keep.version);
});

test('new P0 Matters CLI commands execute end-to-end against live daemon routes', async (t) => {
  const { runCli, leadId, childId, soloId, sentMessages } = await createCliServerFixture(t);

  // Create matter & assign coordinator + member.
  const created = (await runCli([
    'matter',
    'create',
    'CLI Parity Matter',
    '--summary',
    'End-to-end P0 CLI check',
  ])) as { id: string; title: string };
  assert.ok(created.id);

  await runCli(['matter', 'assign', created.id, leadId, '--role', 'coordinator']);
  // Omitting --role on an unassigned session defaults to member / organize (zero pollution)
  const assignedChild = (await runCli(['matter', 'assign', created.id, childId])) as {
    role: string;
    contextMode: string;
  };
  assert.equal(assignedChild.role, 'member');
  assert.equal(assignedChild.contextMode, 'organize');

  // Omitting --role when toggling mode on a coordinator in the same matter preserves coordinator
  const leadOrganize = (await runCli([
    'matter',
    'assign',
    created.id,
    leadId,
    '--mode',
    'organize',
  ])) as { role: string; contextMode: string };
  assert.equal(leadOrganize.role, 'coordinator');
  assert.equal(leadOrganize.contextMode, 'organize');
  await runCli(['matter', 'assign', created.id, leadId, '--role', 'coordinator']);

  // Moving a coordinator to another matter without --role is rejected instead of silently demoting
  const secondMatter = (await runCli(['matter', 'create', 'CLI Assign Target'])) as { id: string };
  await assert.rejects(() => runCli(['matter', 'assign', secondMatter.id, leadId]), {
    code: 'coordinator_role_required',
    status: 409,
  });
  const movedLead = (await runCli([
    'matter',
    'assign',
    secondMatter.id,
    leadId,
    '--role',
    'coordinator',
  ])) as { matterId: string; role: string; contextMode: string; coordinatorHint?: string };
  assert.equal(movedLead.matterId, secondMatter.id);
  assert.equal(movedLead.role, 'coordinator');
  assert.equal(movedLead.contextMode, 'collaborate');
  assert.match(movedLead.coordinatorHint ?? '', /CLI Assign Target/);
  // Move back to created as coordinator for the rest of the CLI parity test
  await runCli(['matter', 'assign', created.id, leadId, '--role', 'coordinator']);
  await runCli(['matter', 'delete', secondMatter.id, '--yes']);

  // 1. pier matter session-context <sessionId> [--role-only] [--json]
  const leadRole = (await runCli([
    'matter',
    'session-context',
    leadId,
    '--role-only',
    '--json',
  ])) as { role: string };
  assert.equal(leadRole.role, 'coordinator');

  const soloRole = (await runCli([
    'matter',
    'session-context',
    soloId,
    '--role-only',
    '--json',
  ])) as { role: string };
  assert.equal(soloRole.role, 'standalone');

  const leadCtx = (await runCli(['matter', 'session-context', leadId, '--json'])) as {
    bound: boolean;
    matter: { id: string; title: string };
  };
  assert.equal(leadCtx.bound, true);
  assert.equal(leadCtx.matter.id, created.id);

  const soloCtx = (await runCli(['matter', 'session-context', soloId, '--json'])) as {
    bound: boolean;
    sessionId: string;
  };
  assert.equal(soloCtx.bound, false);
  assert.equal(soloCtx.sessionId, soloId);

  // 2. pier matter memory delete <matterId> <key> [--json] (plus legacy read/upsert compatibility)
  await runCli([
    'matter',
    'memory',
    created.id,
    '--set',
    'architecture',
    '--title',
    'Arch',
    '--content',
    'Keep plugin isolated',
  ]);
  const memBefore = (await runCli(['matter', 'memory', created.id])) as {
    own: Array<{ key: string }>;
  };
  assert.equal(memBefore.own.length, 1);
  assert.equal(memBefore.own[0]!.key, 'architecture');

  const memDeleted = (await runCli([
    'matter',
    'memory',
    'delete',
    created.id,
    'architecture',
    '--json',
  ])) as { deleted: boolean; key: string };
  assert.equal(memDeleted.deleted, true);
  assert.equal(memDeleted.key, 'architecture');

  const memAfter = (await runCli(['matter', 'memory', created.id])) as {
    own: Array<{ key: string }>;
  };
  assert.equal(memAfter.own.length, 0);

  // 3. pier matter grant add / list / revoke
  const addedGrant = (await runCli([
    'matter',
    'grant',
    'add',
    created.id,
    '--mode',
    'read-only',
    '--ttl',
    '600',
    '--subject',
    'ci-audit-runner',
    '--json',
  ])) as { grantId: string; token: string; mode: string; subject?: string };
  assert.ok(addedGrant.grantId);
  assert.ok(addedGrant.token);
  assert.equal(addedGrant.mode, 'read-only');
  assert.equal(addedGrant.subject, 'ci-audit-runner');

  const listedGrants = (await runCli(['matter', 'grant', 'list', created.id, '--json'])) as Array<{
    grantId: string;
    mode: string;
  }>;
  assert.equal(listedGrants.length, 1);
  assert.equal(listedGrants[0]!.grantId, addedGrant.grantId);

  const revokedGrant = (await runCli([
    'matter',
    'grant',
    'revoke',
    created.id,
    addedGrant.grantId,
    '--json',
  ])) as { ok: boolean };
  assert.equal(revokedGrant.ok, true);

  const grantsAfter = (await runCli([
    'matter',
    'grant',
    'list',
    created.id,
    '--json',
  ])) as unknown[];
  assert.equal(grantsAfter.length, 0);

  // 4. pier matter delegation resolve <delegationId> [--option | --note] [--target] [--json]
  const del = (await runCli([
    'matter',
    'delegate',
    created.id,
    leadId,
    childId,
    '--goal',
    'Verify resolve CLI',
  ])) as { id: string };
  await runCli([
    'matter',
    'escalate',
    del.id,
    '--reason',
    'Choose rollout option',
    '--option',
    'Rollout A',
    '--option',
    'Rollout B',
  ]);

  // Reject missing both --option and --note.
  await assert.rejects(
    () => runCli(['matter', 'delegation', 'resolve', del.id]),
    /--option 与 --note 必须且只能传一个/,
  );

  // Resolve by --option index targeting child.
  const resolvedOpt = (await runCli([
    'matter',
    'delegation',
    'resolve',
    del.id,
    '--option',
    '1',
    '--target',
    'child',
    '--json',
  ])) as { delegation: { status: string; escalation?: { resolution?: string } } };
  assert.equal(resolvedOpt.delegation.status, 'active');
  assert.equal(resolvedOpt.delegation.escalation?.resolution, 'Rollout B');
  assert.equal(sentMessages.at(-1)?.nativeId, 'child-native');
  assert.match(sentMessages.at(-1)?.text ?? '', /Rollout B/);

  // Re-escalate and resolve with custom --note targeting supervisor.
  await runCli(['matter', 'escalate', del.id, '--reason', 'Need custom sign-off']);
  const resolvedNote = (await runCli([
    'matter',
    'delegation',
    'resolve',
    del.id,
    '--note',
    'Proceed with phased rollout',
    '--target',
    'supervisor',
    '--json',
  ])) as { delegation: { status: string; escalation?: { resolution?: string } } };
  assert.equal(resolvedNote.delegation.escalation?.resolution, 'Proceed with phased rollout');
  assert.equal(sentMessages.at(-1)?.nativeId, 'lead-native');
  assert.match(sentMessages.at(-1)?.text ?? '', /Proceed with phased rollout/);

  // Verify legacy `pier matter delegation <id> --status completed` remains compatible.
  const closed = (await runCli([
    'matter',
    'delegation',
    del.id,
    '--status',
    'completed',
    '--summary',
    'Done',
  ])) as { status: string };
  assert.equal(closed.status, 'completed');

  // 4b. pier matter reorder <matterIds...>
  const reorderPeer = (await runCli(['matter', 'create', 'CLI Reorder Peer'])) as { id: string };
  const reordered = (await runCli(['matter', 'reorder', reorderPeer.id, created.id])) as Array<{
    id: string;
    sortOrder?: number;
  }>;
  assert.deepEqual(
    reordered.map((m) => [m.id, m.sortOrder]),
    [
      [reorderPeer.id, 0],
      [created.id, 1],
    ],
  );
  await runCli(['matter', 'delete', reorderPeer.id, '--yes']);

  // 5. pier matter delete <matterId> [--yes] [--json]
  await assert.rejects(() => runCli(['matter', 'delete', created.id]), /--yes/);

  // Matter still exists after rejected delete.
  const stillThere = (await runCli(['matter', 'show', created.id])) as { matter: { id: string } };
  assert.equal(stillThere.matter.id, created.id);

  // Confirmed delete succeeds.
  const deleted = (await runCli(['matter', 'delete', created.id, '--yes', '--json'])) as {
    deleted: boolean;
    matterId: string;
  };
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.matterId, created.id);
});

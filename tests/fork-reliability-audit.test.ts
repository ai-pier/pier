import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  isPreDeliveryRejectionError,
  nativeProviderId,
  type Activity,
  type Adapter,
  type Message,
  type NativeSession,
  type PermissionMode,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import {
  resolveCrossRuntimeForkCwd,
  resolveForkPermissionSettings,
} from '../apps/daemon/src/server/fork-settings.ts';
import { loadRemoteRuntimes } from '../apps/daemon/src/federated-runtimes.ts';
import type { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { shouldRotateForkRequestId } from '../apps/web/src/fork-request-id.ts';
import { resolveValidatedForkSettings } from '../apps/web/src/execution-labels.ts';

const CODEX_MODES: PermissionMode[] = [
  { id: 'read-only', label: '只读', description: 'read-only' },
  { id: 'ask-user', label: '询问', description: 'ask', isDefault: true },
  { id: 'auto-review', label: '自动', description: 'auto' },
  { id: 'full-access', label: '完全访问', description: 'full', requiresConfirmation: true },
];

const CLAUDE_MODES: PermissionMode[] = [
  { id: 'plan', label: '规划', description: 'plan' },
  { id: 'default', label: '默认', description: 'ask', isDefault: true },
  { id: 'acceptEdits', label: '自动编辑', description: 'auto' },
  { id: 'bypassPermissions', label: '跳过检查', description: 'full', requiresConfirmation: true },
];

test('PierService scopedDetail keeps canFork true across active/error/in-use read-only states while respecting explicit false', async (t) => {
  const projectDir = await mkdtemp(join(tmpdir(), 'pier-fork-canfork-'));
  t.after(() => rm(projectDir, { recursive: true, force: true }));

  const cases: Array<{
    id: string;
    access:
      | { mode: 'reply' }
      | {
          mode: 'read-only';
          reason: string;
          reasonCode?: 'session_in_use' | 'native_context_unavailable';
        };
    state: Activity['state'];
    explicitCanFork?: boolean;
    expectCanFork: boolean;
  }> = [
    {
      id: 'in-use',
      access: { mode: 'read-only', reason: 'held by terminal', reasonCode: 'session_in_use' },
      state: 'idle',
      expectCanFork: true,
    },
    {
      id: 'running-ro',
      access: { mode: 'read-only', reason: 'turn active' },
      state: 'running',
      expectCanFork: true,
    },
    {
      id: 'failed-ro',
      access: { mode: 'read-only', reason: 'runtime error' },
      state: 'failed',
      expectCanFork: true,
    },
    {
      id: 'waiting-approval-ro',
      access: { mode: 'read-only', reason: 'waiting approval' },
      state: 'waiting-approval',
      expectCanFork: true,
    },
    {
      id: 'explicit-false',
      access: { mode: 'reply' },
      state: 'idle',
      explicitCanFork: false,
      expectCanFork: false,
    },
    {
      id: 'native-context-unavailable',
      access: { mode: 'read-only', reason: 'foreign', reasonCode: 'native_context_unavailable' },
      state: 'failed',
      expectCanFork: false,
    },
    {
      id: 'static-idle-ro',
      access: { mode: 'read-only', reason: 'missing dir' },
      state: 'idle',
      expectCanFork: false,
    },
  ];

  const byId = new Map(cases.map((c) => [c.id, c]));
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    list: async () =>
      cases.map((c) => ({
        nativeId: c.id,
        cwd: projectDir,
        title: c.id,
        updatedAt: '2026-12-24T00:00:00.000Z',
        activity: { state: c.state },
      })),
    lookup: async (nativeId) => {
      const c = byId.get(nativeId);
      if (!c) throw new PierError('session_not_found', 'missing', 404);
      return {
        nativeId: c.id,
        cwd: projectDir,
        title: c.id,
        updatedAt: '2026-12-24T00:00:00.000Z',
        activity: { state: c.state },
      };
    },
    read: async (nativeId) => {
      const c = byId.get(nativeId);
      if (!c) throw new PierError('session_not_found', 'missing', 404);
      return {
        session: {
          nativeId: c.id,
          cwd: projectDir,
          title: c.id,
          updatedAt: '2026-12-24T00:00:00.000Z',
          activity: { state: c.state },
        },
        access: c.access,
        ...(c.explicitCanFork !== undefined && { canFork: c.explicitCanFork }),
        messages: [{ id: 'm1', role: 'user', text: 'hi' }],
      };
    },
    send: async (nativeId) => ({ nativeId }),
    create: async () => ({ nativeId: 'created-1' }),
    fork: async () => ({ nativeId: 'forked-1' }),
  };

  const service = new PierService([{ source: 'codex-src', adapter }], () => true);
  const { sessions } = await service.list();
  for (const c of cases) {
    const publicId = sessions.find((s) => s.nativeId === c.id)?.id;
    assert.ok(publicId, `session ${c.id} listed`);
    const detail = await service.read(publicId);
    assert.equal(detail.canFork, c.expectCanFork, `case ${c.id}`);
  }
  const rt = service.runtimeSources().find((r) => r.id === 'codex');
  assert.equal(rt?.supportsPierMcp, true);
  assert.equal(rt?.canFork, true);
});

test('PierService authorizeDirectory & creationDirectory block .. traversal and symlink escapes outside visible root while permitting internal symlinks', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-fork-symlink-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const allowedDir = join(root, 'allowed');
  const insideSub = join(allowedDir, 'sub');
  const internalLink = join(allowedDir, 'internal-link');
  const outsideDir = join(root, 'outside');
  const escapeLink = join(allowedDir, 'escape-link');
  await mkdir(insideSub, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await symlink(insideSub, internalLink);
  await symlink(outsideDir, escapeLink);

  let forked = false;
  const session: NativeSession = {
    nativeId: 'sym-session',
    cwd: internalLink,
    title: 'Internal symlink session',
    updatedAt: '2026-12-24T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  const adapter: Adapter = {
    agent: 'codex',
    list: async () => [session],
    lookup: async () => session,
    read: async () => ({
      session,
      access: { mode: 'reply' },
      canFork: true,
      messages: [{ id: 'u1', role: 'user', text: 'hello' }],
    }),
    send: async (nativeId) => ({ nativeId }),
    create: async () => ({ nativeId: 'created-ok' }),
    fork: async () => {
      forked = true;
      return { nativeId: 'sym-forked' };
    },
  };

  const service = new PierService(
    [{ source: 'codex-sym', adapter }],
    ({ cwd }) => cwd === allowedDir || cwd.startsWith(allowedDir + '/'),
  );

  // 1. Lexical `..` traversal escaping `allowedDir` MUST be rejected (404 session_not_found).
  const traversalPath = join(allowedDir, '..', 'outside');
  assert.throws(
    () => service.authorizeDirectory(traversalPath),
    (err: unknown) => err instanceof PierError && err.status === 404,
  );
  await assert.rejects(
    () => service.prepareCreate('codex', traversalPath, randomUUID(), 'escape'),
    (err: unknown) => err instanceof PierError && err.status === 404,
  );

  // 2. Symlink inside `allowedDir` pointing to `outsideDir` MUST be rejected (404 session_not_found).
  assert.throws(
    () => service.authorizeDirectory(escapeLink),
    (err: unknown) => err instanceof PierError && err.status === 404,
  );
  await assert.rejects(
    () => service.prepareCreate('codex', escapeLink, randomUUID(), 'escape'),
    (err: unknown) => err instanceof PierError && err.status === 404,
  );

  // 3. Symlink staying within `allowedDir` resolves safely and forks cleanly.
  const { sessions } = await service.list();
  const id = sessions[0]!.id;
  const prepared = await service.prepareFork(id, { requestId: randomUUID() });
  const receipt = await prepared.deliver();
  assert.equal(forked, true);
  assert.ok(receipt.sessionId.endsWith('.sym-forked'));
});

test('resolveForkPermissionSettings enforces no silent escalation across all restricted tiers and ceilings', () => {
  // 1. Target has no permission modes (e.g. sidecar) + full-access (rank 3) & no ceiling -> smoothly omitted
  const omitted = resolveForkPermissionSettings({
    settings: { provider: nativeProviderId, permissionMode: 'full-access' },
    requestedMode: 'full-access',
    targetCeiling: undefined,
    availableModes: [],
    crossRuntime: true,
    authorizedViaReadOnlyFork: false,
  });
  assert.equal(omitted.settings?.permissionMode, undefined);
  assert.equal(omitted.effectiveMaxPermissionMode, undefined);

  // 2. Target has no permission modes + ANY non-full-access explicit mode (rank 0/1/2/unknown) -> MUST reject!
  for (const restrictedMode of ['read-only', 'plan', 'ask-user', 'auto-review', 'custom-limited']) {
    assert.throws(
      () =>
        resolveForkPermissionSettings({
          settings: { permissionMode: restrictedMode },
          requestedMode: restrictedMode,
          targetCeiling: undefined,
          availableModes: [],
          crossRuntime: true,
          authorizedViaReadOnlyFork: false,
        }),
      (err: unknown) => err instanceof PierError && err.code === 'permission_mode_unavailable',
      `permissionless target must reject restricted mode ${restrictedMode}`,
    );
  }

  // 3. Target has no permission modes + parent auto ceiling -> must reject (never silently escalate)
  assert.throws(
    () =>
      resolveForkPermissionSettings({
        settings: {},
        requestedMode: undefined,
        targetCeiling: 'auto-review',
        availableModes: [],
        crossRuntime: true,
        authorizedViaReadOnlyFork: false,
      }),
    (err: unknown) => err instanceof PierError && err.code === 'permission_mode_unavailable',
  );

  // 4. targetCeiling is rank 2 (auto) and requestedMode is rank 1 (ask-user), but target lacks rank 1:
  //    MUST downgrade to rank 0 (plan), NEVER escalate to rank 2 (acceptEdits)!
  const noAskModesWithPlan: PermissionMode[] = [
    { id: 'plan', label: '规划', description: 'plan' },
    { id: 'acceptEdits', label: '自动编辑', description: 'auto' },
    { id: 'bypassPermissions', label: '全权', description: 'full', requiresConfirmation: true },
  ];
  const downgraded = resolveForkPermissionSettings({
    settings: { permissionMode: 'ask-user' },
    requestedMode: 'ask-user',
    targetCeiling: 'auto-review',
    availableModes: noAskModesWithPlan,
    crossRuntime: true,
    authorizedViaReadOnlyFork: false,
  });
  assert.equal(downgraded.settings?.permissionMode, 'plan');
  assert.equal(downgraded.effectiveMaxPermissionMode, 'acceptEdits');

  // 5. Same scenario when target has NO mode <= requestedMode (only rank 2 & 3) -> MUST reject 409!
  const highOnlyModes: PermissionMode[] = [
    { id: 'acceptEdits', label: '自动编辑', description: 'auto' },
    { id: 'bypassPermissions', label: '全权', description: 'full', requiresConfirmation: true },
  ];
  assert.throws(
    () =>
      resolveForkPermissionSettings({
        settings: { permissionMode: 'ask-user' },
        requestedMode: 'ask-user',
        targetCeiling: 'auto-review',
        availableModes: highOnlyModes,
        crossRuntime: true,
        authorizedViaReadOnlyFork: false,
      }),
    (err: unknown) => err instanceof PierError && err.code === 'permission_mode_unavailable',
  );

  // 6. Cross-runtime semantic mapping without escalation (Codex auto-review -> Claude acceptEdits)
  const mappedAuto = resolveForkPermissionSettings({
    settings: { permissionMode: 'auto-review' },
    requestedMode: 'auto-review',
    targetCeiling: undefined,
    availableModes: CLAUDE_MODES,
    crossRuntime: true,
    authorizedViaReadOnlyFork: false,
  });
  assert.equal(mappedAuto.settings?.permissionMode, 'acceptEdits');

  // 7. Cross-runtime read-only mapping (Claude plan -> Codex read-only)
  const mappedReadOnly = resolveForkPermissionSettings({
    settings: { permissionMode: 'plan' },
    requestedMode: 'plan',
    targetCeiling: 'plan',
    availableModes: CODEX_MODES,
    crossRuntime: true,
    authorizedViaReadOnlyFork: false,
  });
  assert.equal(mappedReadOnly.settings?.permissionMode, 'read-only');
  assert.equal(mappedReadOnly.effectiveMaxPermissionMode, 'read-only');
});

test('resolveCrossRuntimeForkCwd normalizes local symlinked boundCwd, aligns out-of-bounds cwd, and never touches Hub fs for remote paths', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-fork-boundcwd-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const boundReal = join(root, 'bound-ws');
  const boundLink = join(root, 'bound-link');
  const otherDir = join(root, 'other-ws');
  await mkdir(boundReal, { recursive: true });
  await mkdir(otherDir, { recursive: true });
  await symlink(boundReal, boundLink);

  const sameViaSymlink = resolveCrossRuntimeForkCwd({
    sourceCwd: boundLink,
    boundCwd: await realpath(boundReal),
  });
  assert.equal(sameViaSymlink.cwd, await realpath(boundReal));
  assert.equal(sameViaSymlink.alignedToBoundCwd, false);

  const aligned = resolveCrossRuntimeForkCwd({
    sourceCwd: otherDir,
    boundCwd: boundReal,
  });
  assert.equal(aligned.cwd, boundReal);
  assert.equal(aligned.alignedToBoundCwd, true);

  // Remote target: preserves remote subdirectory without calling Hub realpathSync
  const remoteSub = resolveCrossRuntimeForkCwd({
    sourceCwd: '/remote-only/repo/packages/app',
    boundCwd: '/remote-only/repo',
    isRemote: true,
  });
  assert.equal(remoteSub.cwd, '/remote-only/repo/packages/app');
  assert.equal(remoteSub.alignedToBoundCwd, false);

  // Remote target: lexical `..` escaping remote boundCwd aligns to boundCwd rather than matching Hub symlinks
  const remoteEscape = resolveCrossRuntimeForkCwd({
    sourceCwd: '/remote-only/repo/../other',
    boundCwd: '/remote-only/repo',
    isRemote: true,
  });
  assert.equal(remoteEscape.cwd, '/remote-only/repo');
  assert.equal(remoteEscape.alignedToBoundCwd, true);
});

test('HTTP /fork sanitizes stale model/effort, skips unsupported pierMcp/permissions, aligns boundCwd, and avoids forbid false-positives on provider switch', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-fork-audit-state-'));
  const projectDir = await mkdtemp(join(tmpdir(), 'pier-fork-audit-proj-'));
  const sidecarDir = await mkdtemp(join(tmpdir(), 'pier-fork-audit-sidecar-'));
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
    await rm(sidecarDir, { recursive: true, force: true });
  });

  const journal = new SendJournal(stateDir);
  const providers = new ProviderStore(stateDir, process.env);
  providers.registerExtension('mock-ext', {
    providers: [
      {
        id: 'proxy-alpha',
        label: 'Proxy Alpha',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:9/v1',
        defaultModel: 'alpha-model',
        models: ['alpha-model'],
        listModels: async () => [
          {
            id: 'alpha-model',
            name: 'Alpha Model',
            efforts: [{ id: 'xhigh', description: 'extra high' }],
            defaultEffort: 'xhigh',
          },
        ],
      },
      {
        id: 'proxy-beta',
        label: 'Proxy Beta',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:9/v1',
        defaultModel: 'beta-default',
        models: ['beta-default'],
        listModels: async () => [
          {
            id: 'beta-default',
            name: 'Beta Default',
            efforts: [{ id: 'medium', description: 'medium' }],
            defaultEffort: 'medium',
          },
        ],
      },
    ],
  });

  const codexProviderMap = new Map<string, string>([['codex-src-1', 'proxy-alpha']]);
  const codexForkCalls: Array<{ settings?: ReplySettings }> = [];
  const claudeCreateCalls: Array<{ cwd: string; text: string; settings?: ReplySettings }> = [];
  const sidecarCreateCalls: Array<{
    cwd: string;
    text: string;
    settings?: ReplySettings;
    pierMcp?: string;
  }> = [];

  const codexSession: NativeSession = {
    nativeId: 'codex-src-1',
    cwd: projectDir,
    title: 'Source Codex',
    updatedAt: '2026-12-24T00:00:00.000Z',
    activity: { state: 'failed' },
  };
  const codexMessages: Message[] = [
    { id: 'm1', role: 'user', text: 'Ship release' },
    { id: 'm2', role: 'assistant', text: 'Hit quota on proxy-alpha.' },
  ];

  const codexAdapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    pierMcpAccess: () => 'read-write',
    sessionProvider: (id) => codexProviderMap.get(id),
    permissionModes: async () => CODEX_MODES,
    replyModels: async () => ({
      controls: { model: true, effort: true },
      current: { model: 'codex-native-1', effort: 'high' },
      models: [
        {
          id: 'codex-native-1',
          name: 'Codex Native 1',
          efforts: [{ id: 'high', description: 'high' }],
          defaultEffort: 'high',
          isDefault: true,
        },
      ],
    }),
    createModels: async () => ({
      controls: { model: true, effort: true },
      current: { model: 'codex-native-1', effort: 'high' },
      models: [
        {
          id: 'codex-native-1',
          name: 'Codex Native 1',
          efforts: [{ id: 'high', description: 'high' }],
          defaultEffort: 'high',
          isDefault: true,
        },
      ],
    }),
    list: async () => [codexSession],
    lookup: async (id) => {
      if (id === 'codex-src-1') return codexSession;
      return { ...codexSession, nativeId: id };
    },
    read: async (id) => ({
      session: id === 'codex-src-1' ? codexSession : { ...codexSession, nativeId: id },
      access: { mode: 'reply' },
      canFork: true,
      replySelection: { model: 'alpha-model', effort: 'xhigh', permissionMode: 'auto-review' },
      messages: codexMessages,
    }),
    send: async (nativeId) => ({ nativeId }),
    create: async () => ({ nativeId: 'codex-created-' + randomUUID().slice(0, 6) }),
    fork: async (_nativeId, opts) => {
      codexForkCalls.push({ settings: opts.settings });
      const forkedId = 'codex-forked-' + randomUUID().slice(0, 6);
      if (opts.settings?.provider) codexProviderMap.set(forkedId, opts.settings.provider);
      return { nativeId: forkedId, turnId: 't-fork' };
    },
  };

  const claudeAdapter: Adapter = {
    agent: 'claude',
    supportsPierMcp: true,
    supportedWireApis: ['anthropic-messages'],
    permissionModes: async () => CLAUDE_MODES,
    createModels: async () => ({
      controls: { model: true, effort: true },
      current: { model: 'claude-sonnet', effort: 'medium' },
      models: [
        {
          id: 'claude-sonnet',
          name: 'Claude Sonnet',
          efforts: [{ id: 'medium', description: 'medium' }],
          defaultEffort: 'medium',
          isDefault: true,
        },
      ],
    }),
    list: async () => [],
    lookup: async (nativeId) => ({
      nativeId,
      cwd: projectDir,
      title: 'Claude',
      updatedAt: '2026-12-24T00:00:00.000Z',
      activity: { state: 'idle' },
    }),
    read: async (nativeId) => ({
      session: {
        nativeId,
        cwd: projectDir,
        title: 'Claude',
        updatedAt: '2026-12-24T00:00:00.000Z',
        activity: { state: 'idle' },
      },
      access: { mode: 'reply' },
      messages: [],
    }),
    send: async (nativeId) => ({ nativeId }),
    create: async (cwd, text, _images, settings) => {
      claudeCreateCalls.push({ cwd, text, settings });
      return { nativeId: 'claude-new-' + randomUUID().slice(0, 6), turnId: 't-claude' };
    },
  };

  // Sidecar-like runtime: boundCwd, NO permissionModes, NO createModels, NO supportsPierMcp
  const sidecarAdapter: Adapter = {
    agent: 'sidecar-ide',
    boundCwd: sidecarDir,
    list: async () => [],
    lookup: async (nativeId) => ({
      nativeId,
      cwd: sidecarDir,
      title: 'Sidecar',
      updatedAt: '2026-12-24T00:00:00.000Z',
      activity: { state: 'idle' },
    }),
    read: async (nativeId) => ({
      session: {
        nativeId,
        cwd: sidecarDir,
        title: 'Sidecar',
        updatedAt: '2026-12-24T00:00:00.000Z',
        activity: { state: 'idle' },
      },
      access: { mode: 'reply' },
      messages: [],
    }),
    send: async (nativeId) => ({ nativeId }),
    create: async (cwd, text, _images, settings, opts) => {
      if ((await realpath(cwd)) !== (await realpath(sidecarDir))) {
        throw new PierError('invalid_directory', 'Directory mismatch', 409, undefined, {
          boundCwd: sidecarDir,
        });
      }
      sidecarCreateCalls.push({ cwd, text, settings, pierMcp: opts?.pierMcp });
      return { nativeId: 'sidecar-new-' + randomUUID().slice(0, 6), turnId: 't-sidecar' };
    },
  };

  const service = new PierService(
    [
      { source: 'codex-audit', adapter: codexAdapter },
      { source: 'claude-audit', adapter: claudeAdapter },
      { source: 'sidecar-audit', adapter: sidecarAdapter },
    ],
    () => true,
  );
  const app = buildServer({ service, journal, providers });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    journal.close();
    await providers.close();
  });

  const client = new PierClient({ baseUrl, token: journal.token });
  const { sessions } = await client.list();
  const sourceId = sessions.find((s) => s.nativeId === 'codex-src-1')!.id;

  // Add a routing forbid rule on source provider `proxy-alpha` so we verify switching away to `proxy-beta` is NOT blocked!
  const prefRes = await fetch(`${baseUrl}/api/routing/preferences`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${journal.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      scope: 'workspace',
      action: 'forbid',
      agent: 'codex',
      provider: 'proxy-alpha',
      model: 'alpha-model',
      note: 'Quota exhausted on alpha',
    }),
  });
  assert.equal(prefRes.status, 200);

  // 0. Unified fail-closed contract: explicit unsupported effort (`xhigh`) across provider/runtime
  //    switches MUST reject with 409 reply_settings_invalid and 0 fork/create calls.
  for (const req of [
    { settings: { provider: 'proxy-beta', model: 'alpha-model', effort: 'xhigh' } },
    { settings: { provider: nativeProviderId, model: 'alpha-model', effort: 'xhigh' } },
    {
      agent: 'claude',
      settings: {
        provider: nativeProviderId,
        model: 'alpha-model',
        effort: 'xhigh',
        permissionMode: 'auto-review',
      },
    },
    {
      agent: 'sidecar-ide',
      settings: {
        provider: nativeProviderId,
        model: 'alpha-model',
        effort: 'xhigh',
        permissionMode: 'full-access',
      },
    },
  ]) {
    await assert.rejects(
      () => client.fork(sourceId, randomUUID(), req),
      (err: unknown) =>
        err instanceof PierClientError &&
        err.status === 409 &&
        err.code === 'reply_settings_invalid',
    );
  }
  assert.equal(codexForkCalls.length, 0);
  assert.equal(claudeCreateCalls.length, 0);
  assert.equal(sidecarCreateCalls.length, 0);

  // 1. Same-runtime provider switch without explicit effort: inherits source `xhigh` and downgrades to proxy-beta default `medium`.
  const betaReceipt = await client.fork(sourceId, randomUUID(), {
    settings: {
      provider: 'proxy-beta',
      model: 'alpha-model',
    },
  });
  assert.ok(betaReceipt.sessionId);
  assert.equal(codexForkCalls.length, 1);
  assert.equal(codexForkCalls[0]!.settings?.provider, 'proxy-beta');
  assert.equal(codexForkCalls[0]!.settings?.model, 'beta-default');
  assert.equal(codexForkCalls[0]!.settings?.effort, 'medium');

  // 2. Same-runtime provider switch without explicit effort: proxy-alpha -> native downgrades inherited `xhigh` to `high`.
  const nativeReceipt = await client.fork(sourceId, randomUUID(), {
    settings: {
      provider: nativeProviderId,
      model: 'alpha-model',
    },
  });
  assert.ok(nativeReceipt.sessionId);
  assert.equal(codexForkCalls.length, 2);
  assert.equal(codexForkCalls[1]!.settings?.provider, nativeProviderId);
  assert.equal(codexForkCalls[1]!.settings?.model, undefined);
  assert.equal(codexForkCalls[1]!.settings?.effort, 'high');

  // 3. Cross-runtime switch without explicit effort: codex -> claude downgrades inherited `xhigh` to `medium` & maps `auto-review` -> `acceptEdits`.
  const claudeReceipt = await client.fork(sourceId, randomUUID(), {
    agent: 'claude',
    settings: {
      provider: nativeProviderId,
      model: 'alpha-model',
      permissionMode: 'auto-review',
    },
  });
  assert.ok(claudeReceipt.sessionId);
  assert.equal(claudeCreateCalls.length, 1);
  assert.equal(claudeCreateCalls[0]!.settings?.model, undefined);
  assert.equal(claudeCreateCalls[0]!.settings?.effort, 'medium');
  assert.equal(claudeCreateCalls[0]!.settings?.permissionMode, 'acceptEdits');

  // 4. Cross-runtime switch to sidecar-ide without explicit effort (boundCwd, no permissionModes, no createModels, no pierMcp)
  //    strips stale model, inherited effort, full-access permission, and inherited pierMcp='full'.
  const sidecarReceipt = await client.fork(sourceId, randomUUID(), {
    agent: 'sidecar-ide',
    settings: {
      provider: nativeProviderId,
      model: 'alpha-model',
      permissionMode: 'full-access',
    },
  });
  assert.ok(sidecarReceipt.sessionId);
  assert.equal(sidecarCreateCalls.length, 1);
  assert.equal(await realpath(sidecarCreateCalls[0]!.cwd), await realpath(sidecarDir));
  assert.equal(sidecarCreateCalls[0]!.settings?.model, undefined);
  assert.equal(sidecarCreateCalls[0]!.settings?.effort, undefined);
  assert.equal(sidecarCreateCalls[0]!.settings?.permissionMode, undefined);
  assert.equal(sidecarCreateCalls[0]!.pierMcp, undefined);
  assert.match(sidecarCreateCalls[0]!.text, /已自动对齐至绑定项目目录/);

  // 5. Cross-runtime READ-ONLY fork to sidecar-ide (no permission control) MUST reject (no silent escalation).
  await assert.rejects(
    () =>
      client.fork(sourceId, randomUUID(), {
        agent: 'sidecar-ide',
        maxPermissionMode: 'read-only',
      }),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'permission_mode_unavailable',
  );

  // 6. Catalog offline fail-closed regression: when model catalog throws Error('catalog offline'),
  //    explicit effort='xhigh' MUST reject 409 reply_settings_unavailable across proxy-beta, native,
  //    and claude with 0 fork/create calls, while omitting explicit effort still degrades cleanly.
  const origReplyModels = providers.replyModels.bind(providers);
  const origCodexReplyModels = codexAdapter.replyModels;
  const origCodexCreateModels = codexAdapter.createModels;
  const origClaudeCreateModels = claudeAdapter.createModels;
  providers.replyModels = async () => {
    throw new Error('catalog offline');
  };
  codexAdapter.replyModels = async () => {
    throw new Error('catalog offline');
  };
  codexAdapter.createModels = async () => {
    throw new Error('catalog offline');
  };
  claudeAdapter.createModels = async () => {
    throw new Error('catalog offline');
  };
  try {
    const codexCallsBefore = codexForkCalls.length;
    const claudeCallsBefore = claudeCreateCalls.length;
    for (const req of [
      { settings: { provider: 'proxy-beta', model: 'alpha-model', effort: 'xhigh' } },
      { settings: { provider: nativeProviderId, model: 'alpha-model', effort: 'xhigh' } },
      {
        agent: 'claude',
        settings: { provider: nativeProviderId, model: 'alpha-model', effort: 'xhigh' },
      },
    ]) {
      await assert.rejects(
        () => client.fork(sourceId, randomUUID(), req),
        (err: unknown) =>
          err instanceof PierClientError &&
          err.status === 409 &&
          err.code === 'reply_settings_unavailable',
      );
    }
    assert.equal(codexForkCalls.length, codexCallsBefore);
    assert.equal(claudeCreateCalls.length, claudeCallsBefore);

    // Inherited switch (no explicit effort) still strips inherited effort and succeeds.
    const offlineInheritedBeta = await client.fork(sourceId, randomUUID(), {
      settings: { provider: 'proxy-beta', model: 'alpha-model' },
    });
    assert.ok(offlineInheritedBeta.sessionId);
    assert.equal(codexForkCalls.length, codexCallsBefore + 1);
    assert.equal(codexForkCalls.at(-1)?.settings?.effort, undefined);

    const offlineInheritedClaude = await client.fork(sourceId, randomUUID(), {
      agent: 'claude',
      settings: { provider: nativeProviderId, model: 'alpha-model' },
    });
    assert.ok(offlineInheritedClaude.sessionId);
    assert.equal(claudeCreateCalls.length, claudeCallsBefore + 1);
    assert.equal(claudeCreateCalls.at(-1)?.settings?.effort, undefined);
  } finally {
    providers.replyModels = origReplyModels;
    codexAdapter.replyModels = origCodexReplyModels;
    codexAdapter.createModels = origCodexCreateModels;
    claudeAdapter.createModels = origClaudeCreateModels;
  }
});

test('shouldRotateForkRequestId & isPreDeliveryRejectionError strictly block rotation on post-delivery/ambiguous failures', () => {
  const rotatable: Array<[string, number]> = [
    ['request_conflict', 409],
    ['invalid_request', 400],
    ['permission_locked', 403],
    ['session_not_found', 404],
    ['permission_mode_unavailable', 409],
    ['http_error', 400],
    ['cli_not_installed', 503],
    ['device_offline', 503],
    ['server_shutting_down', 503],
    ['runtime_unavailable', 503],
    ['runtime_resource_exhausted', 503],
    ['permissions_unavailable', 502],
  ];
  for (const [code, status] of rotatable) {
    const err = new PierClientError(code, 'rejected', status);
    assert.equal(isPreDeliveryRejectionError(err), true, `expected rotatable: ${status} ${code}`);
    assert.equal(shouldRotateForkRequestId(err), true, `expected rotatable: ${status} ${code}`);
  }

  const nonRotatable: Array<[string, number]> = [
    ['delivery_unknown', 502],
    ['delivery_unknown', 409],
    ['send_in_progress', 409],
    ['request_timeout', 408],
    ['rate_limited', 429],
    ['client_closed', 499],
    ['http_error', 500],
    ['http_error', 502],
    ['http_error', 504],
    ['plugin_binding_failed', 500],
    ['internal_error', 500],
    ['device_error', 502],
    ['rpc_serialization_failed', 502],
    ['source_identity_mismatch', 502],
    ['gateway_timeout', 504],
  ];
  for (const [code, status] of nonRotatable) {
    const err = new PierClientError(code, 'ambiguous', status);
    assert.equal(isPreDeliveryRejectionError(err), false, `MUST NOT rotate: ${status} ${code}`);
    assert.equal(shouldRotateForkRequestId(err), false, `MUST NOT rotate: ${status} ${code}`);
  }
  assert.equal(isPreDeliveryRejectionError(new Error('Failed to fetch')), false);
  assert.equal(shouldRotateForkRequestId(new Error('Failed to fetch')), false);
});

test('resolveValidatedForkSettings falls back stale models/efforts and degrades safely when catalog fails or runtime is native-managed', async () => {
  // 1. Native-managed runtime (canListModels: false) strips model/effort cleanly.
  const nativeManaged = await resolveValidatedForkSettings({
    model: 'stale-model',
    effort: 'high',
    provider: { id: nativeProviderId },
    allowModelFallback: true,
    canListModels: false,
    loadCatalog: async () => {
      throw new Error('should not be called');
    },
  });
  assert.deepEqual(nativeManaged, {});

  // 2. Proxy switch with stale model & stale effort falls back to target defaultModel + defaultEffort.
  const proxyFallback = await resolveValidatedForkSettings({
    model: 'old-channel-model',
    effort: 'xhigh',
    provider: { id: 'proxy-b', defaultModel: 'b-default' },
    allowModelFallback: true,
    loadCatalog: async () => ({
      controls: { model: true, effort: true },
      models: [
        {
          id: 'b-default',
          name: 'B Default',
          efforts: [{ id: 'medium', description: '' }],
          defaultEffort: 'medium',
          isDefault: true,
        },
      ],
    }),
  });
  assert.deepEqual(proxyFallback, { model: 'b-default', effort: 'medium' });

  // 3. Catalog fetch failure on proxy drops unverified effort instead of crashing or failing submission.
  const proxyErrorFallback = await resolveValidatedForkSettings({
    model: 'custom-model',
    effort: 'xhigh',
    provider: { id: 'proxy-b', defaultModel: 'b-default' },
    allowModelFallback: true,
    loadCatalog: async () => {
      throw new Error('upstream 503');
    },
  });
  assert.deepEqual(proxyErrorFallback, { model: 'custom-model' });
});

test('loadRemoteRuntimes respects reported runtimeForkable for runtimes without proxy wireApis', async () => {
  const fakeHub = {
    store: {
      get: async () => ({ id: 'dev-1', name: 'Remote Box' }),
    },
    pierCreationSources: () => [
      { agent: 'agy', source: 'agy.000000000000000000000001', label: 'Agy CLI' },
      { agent: 'sidecar-ide', source: 'sidecar-ide.000000000000000000000002', label: 'Sidecar' },
    ],
    runtimeWireApis: () => ({}),
    runtimeForkable: () => ({ agy: true, 'sidecar-ide': false }),
    runtimeBoundCwds: () => ({ 'sidecar-ide': '/remote/bound' }),
    online: () => true,
    supportsRuntimeBoundCwdsRpc: () => false,
    supportsCreationControls: () => true,
  } as unknown as DeviceHub;

  const runtimes = await loadRemoteRuntimes(fakeHub, 'dev-1');
  const agy = runtimes.find((r) => r.id === 'agy');
  const sidecar = runtimes.find((r) => r.id === 'sidecar-ide');
  assert.equal(agy?.canFork, true);
  assert.equal(agy?.supportsPierMcp, true);
  assert.equal(sidecar?.canFork, undefined);
  assert.equal(sidecar?.boundCwd, '/remote/bound');
});

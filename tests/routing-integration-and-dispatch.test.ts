import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type ReplyModels,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import type { RoutingDecision } from '../packages/core/src/routing.ts';
import { DeviceQuotaService } from '../apps/daemon/src/quota-service.ts';
import { QuotaStore } from '../apps/daemon/src/quota-store.ts';
import { createProviderQuotaReader } from '../apps/daemon/src/provider-quota.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { RoutingService } from '../apps/daemon/src/routing/service.ts';
import { SqliteRoutingPreferenceStore } from '../apps/daemon/src/routing/preference-store.ts';
import { routingPolicyDir } from '../apps/daemon/src/routing/policy-loader.ts';
import { createMattersPlugin, dispatchTarget } from '../plugins/matters/src/index.ts';
import {
  COORDINATOR_COLDSTART_PREVIEW_EN,
  COORDINATOR_COLDSTART_PREVIEW_ZH,
} from '../plugins/matters/src/cold-start.ts';
import {
  formatQuotaOverviewText,
  formatQuotaSessionText,
  usageTools,
} from '../plugins/usage/src/index.ts';

class RoutingMockAdapter implements Adapter {
  readonly agent: string;
  readonly label: string;
  readonly supportedWireApis = ['openai-responses'] as const;
  readonly sessions = new Map<string, NativeSession>();
  readonly selections = new Map<string, ReplySettings>();
  readonly createdCalls: Array<{
    cwd: string;
    text: string;
    settings?: ReplySettings;
    requestId: string;
  }> = [];
  readonly models: ReplyModels;
  quotaCapabilities?: Adapter['quotaCapabilities'];
  quotaScope?: Adapter['quotaScope'];
  readQuota?: Adapter['readQuota'];
  private counter = 0;

  constructor(agent: string, models: ReplyModels) {
    this.agent = agent;
    this.label = agent;
    this.models = models;
  }

  seedSession(nativeId: string, cwd: string, selection?: ReplySettings) {
    this.sessions.set(nativeId, {
      nativeId,
      title: `Session ${nativeId}`,
      cwd,
      updatedAt: '2026-12-22T02:00:00.000Z',
      activity: { state: 'idle' },
    });
    if (selection) this.selections.set(nativeId, selection);
  }

  async list() {
    return [...this.sessions.values()];
  }

  async read(nativeId: string) {
    const session = this.sessions.get(nativeId);
    if (!session) throw new PierError('not_found', 'Not found', 404);
    const sel = this.selections.get(nativeId);
    return {
      session,
      messages: [],
      access: { mode: 'reply' as const },
      canConfigureReply: true,
      ...(sel && { replySelection: sel }),
      ...(sel?.provider && { provider: sel.provider }),
    };
  }

  async createModels() {
    return this.models;
  }

  async replyModels(nativeId: string) {
    return {
      ...this.models,
      current: this.selections.get(nativeId) ?? this.models.current,
    };
  }

  async lookup(nativeId: string) {
    const session = this.sessions.get(nativeId);
    if (!session) throw new PierError('not_found', 'Not found', 404);
    return session;
  }

  async permissionModes() {
    return [
      { id: 'read-only', label: 'Read Only', description: 'Read only' },
      { id: 'auto', label: 'Auto', description: 'Auto', isDefault: true },
    ];
  }

  async create(
    cwd: string,
    text: string,
    _images?: readonly import('../packages/core/src/index.ts').ReplyImage[],
    settings?: ReplySettings,
    options?: { requestId?: string },
  ) {
    const nativeId = `child-${++this.counter}`;
    this.createdCalls.push({
      cwd,
      text,
      settings,
      requestId: options?.requestId ?? '',
    });
    this.seedSession(nativeId, cwd, settings);
    return { nativeId, acceptedAt: '2026-12-22T02:00:01.000Z' };
  }

  async send(nativeId: string) {
    return { nativeId, acceptedAt: '2026-12-22T02:00:02.000Z' };
  }
}

const alphaModels: ReplyModels = {
  controls: { model: true, effort: true },
  models: [
    {
      id: 'model-alpha',
      name: 'Model Alpha',
      aliases: ['alpha-alias'],
      isDefault: true,
      defaultEffort: 'medium',
      efforts: [
        { id: 'low', description: 'Low' },
        { id: 'medium', description: 'Medium' },
        { id: 'high', description: 'High' },
        { id: 'xhigh', description: 'Extra high' },
      ],
      acceptsImages: true,
    },
    {
      id: 'model-beta',
      name: 'Model Beta',
      aliases: ['beta-alias'],
      defaultEffort: 'medium',
      efforts: [
        { id: 'low', description: 'Low' },
        { id: 'medium', description: 'Medium' },
        { id: 'high', description: 'High' },
      ],
      acceptsImages: true,
    },
  ],
};

function makeHarness(stateDir: string, cwd: string, options: { providers?: ProviderStore } = {}) {
  const adapterA = new RoutingMockAdapter('runtime-a', alphaModels);
  const adapterB = new RoutingMockAdapter('runtime-b', {
    controls: { model: true, effort: true },
    models: [
      {
        id: 'model-gamma',
        name: 'Model Gamma',
        isDefault: true,
        defaultEffort: 'medium',
        efforts: [
          { id: 'low', description: 'Low' },
          { id: 'medium', description: 'Medium' },
          { id: 'high', description: 'High' },
        ],
        acceptsImages: true,
      },
    ],
  });
  adapterA.seedSession('lead-1', cwd, {
    provider: 'native',
    model: 'model-alpha',
    effort: 'xhigh',
  });
  adapterA.seedSession('lead-2', cwd, {
    provider: 'native',
    model: 'model-alpha',
    effort: 'xhigh',
  });

  const service = new PierService(
    [
      { adapter: adapterA, source: join(stateDir, 'src-a') },
      { adapter: adapterB, source: join(stateDir, 'src-b') },
    ],
    () => true,
  );
  const journal = new SendJournal(stateDir);
  const providers = options.providers ?? new ProviderStore(stateDir, {});
  const plugins = [createMattersPlugin()];
  const app = buildServer({ service, journal, providers, plugins });
  const auth = { authorization: 'Bearer ' + journal.token };
  return { app, auth, adapterA, adapterB, service, journal, providers };
}

async function resolveSeededIds(service: PierService) {
  const { sessions } = await service.list();
  const lead1Id = sessions.find((s) => s.nativeId === 'lead-1')?.id;
  const lead2Id = sessions.find((s) => s.nativeId === 'lead-2')?.id;
  assert.ok(lead1Id && lead2Id);
  return { lead1Id, lead2Id };
}

test('Matters dispatch eliminates xhigh inheritance, enforces forbid across alias/default-gw/handover, and persists across restart', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-routing-int-'));
  const workDir = await mkdtemp(join(tmpdir(), 'pier-routing-cwd-'));
  let harness = makeHarness(stateDir, workDir);
  await harness.app.ready();
  const { lead1Id, lead2Id } = await resolveSeededIds(harness.service);

  try {
    // 1. Create matter and bind lead-1 (running at effort=xhigh on model-alpha) as coordinator
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: harness.auth,
      payload: {
        title: 'Routing Test Matter',
        coordinatorSessionId: lead1Id,
      },
    });
    assert.equal(created.statusCode, 200);
    const matterId = created.json<{ matter: { id: string } }>().matter.id;

    // 2. Dispatch child with explicit same model ("model-alpha") and omitted effort:
    //    MUST NOT inherit supervisor's xhigh — must get routed 'medium'!
    const dispatch1 = await harness.app.inject({
      method: 'POST',
      url: '/api/matters/dispatch',
      headers: harness.auth,
      payload: {
        matterId,
        supervisorSessionId: lead1Id,
        goal: 'Implement feature X',
        text: 'Please implement feature X',
        settings: { model: 'model-alpha' },
      },
    });
    assert.equal(dispatch1.statusCode, 200);
    assert.equal(harness.adapterA.createdCalls.length, 1);
    assert.equal(harness.adapterA.createdCalls[0]?.settings?.model, 'model-alpha');
    assert.equal(harness.adapterA.createdCalls[0]?.settings?.effort, 'medium');

    // 3. Explicit effort still respected
    const dispatch2 = await harness.app.inject({
      method: 'POST',
      url: '/api/matters/dispatch',
      headers: harness.auth,
      payload: {
        matterId,
        supervisorSessionId: lead1Id,
        goal: 'Deep fix',
        text: 'Please debug carefully',
        settings: { model: 'model-alpha', effort: 'high' },
      },
    });
    assert.equal(dispatch2.statusCode, 200);
    assert.equal(harness.adapterA.createdCalls[1]?.settings?.effort, 'high');

    // 4. Default preference write goes to personal workspace scope (does not touch matter memory)
    const setForbid = await harness.app.inject({
      method: 'POST',
      url: '/api/routing/preferences',
      headers: harness.auth,
      payload: {
        action: 'forbid',
        model: 'model-beta',
        note: 'Never use beta',
      },
    });
    assert.equal(setForbid.statusCode, 200);
    const savedForbid = setForbid.json<{ rule: { scope: string; scopeId: string; id: string } }>();
    assert.equal(savedForbid.rule.scope, 'workspace');
    assert.equal(savedForbid.rule.scopeId, 'default');

    // Verify matter memory was NOT polluted
    const ctxRes = await harness.app.inject({
      method: 'GET',
      url: `/api/matters/${matterId}`,
      headers: harness.auth,
    });
    assert.equal(ctxRes.statusCode, 200);
    assert.equal(ctxRes.json<{ memory: { own: unknown[] } }>().memory.own.length, 0);

    // 5. Hard forbid blocks direct model AND alias ("beta-alias")
    const blockedDirect = await harness.app.inject({
      method: 'POST',
      url: '/api/matters/dispatch',
      headers: harness.auth,
      payload: {
        matterId,
        supervisorSessionId: lead1Id,
        goal: 'Try forbidden direct',
        text: 'Run beta',
        settings: { model: 'model-beta' },
      },
    });
    assert.equal(blockedDirect.statusCode, 403);
    assert.equal(blockedDirect.json<{ error: { code: string } }>().error.code, 'route_forbidden');

    const blockedAlias = await harness.app.inject({
      method: 'POST',
      url: '/api/matters/dispatch',
      headers: harness.auth,
      payload: {
        matterId,
        supervisorSessionId: lead1Id,
        goal: 'Try forbidden alias',
        text: 'Run beta alias',
        settings: { model: 'beta-alias' },
      },
    });
    assert.equal(blockedAlias.statusCode, 403);
    assert.equal(blockedAlias.json<{ error: { code: string } }>().error.code, 'route_forbidden');

    // 6. Coordinator handover to lead-2: forbid rule STILL blocks new coordinator!
    const handover = await harness.app.inject({
      method: 'POST',
      url: `/api/matters/${matterId}/handover`,
      headers: harness.auth,
      payload: {
        fromSessionId: lead1Id,
        toSessionId: lead2Id,
        notify: false,
      },
    });
    assert.equal(handover.statusCode, 200);

    const blockedAfterHandover = await harness.app.inject({
      method: 'POST',
      url: '/api/matters/dispatch',
      headers: harness.auth,
      payload: {
        matterId,
        supervisorSessionId: lead2Id,
        goal: 'After handover',
        text: 'Try beta after handover',
        settings: { model: 'beta-alias' },
      },
    });
    assert.equal(blockedAfterHandover.statusCode, 403);

    // 7. Default gateway fallback forbid: forbid gw-forbidden, set it as default gateway,
    //    and confirm direct assertDispatchRouteAllowed catches omitted provider!
    harness.providers.upsert({
      id: 'gw-forbidden',
      label: 'Forbidden Gateway',
      wireApi: 'openai-responses',
      baseUrl: 'https://example.invalid/v1',
      models: ['model-alpha'],
      agents: ['runtime-a'],
    });
    harness.providers.setDefaultForWireApi('openai-responses', 'gw-forbidden');
    await harness.app.inject({
      method: 'POST',
      url: '/api/routing/preferences',
      headers: harness.auth,
      payload: {
        action: 'forbid',
        provider: 'gw-forbidden',
      },
    });
    // Recommend must NOT choose gw-forbidden
    const rec = await harness.app.inject({
      method: 'POST',
      url: '/api/routing/recommend',
      headers: harness.auth,
      payload: { operation: 'create', role: 'work', target: { cwd: workDir } },
    });
    assert.equal(rec.statusCode, 200);
    assert.notEqual(rec.json<RoutingDecision>().settings?.provider, 'gw-forbidden');

    // Explicit dispatch to gw-forbidden is blocked
    const blockedGw = await harness.app.inject({
      method: 'POST',
      url: '/api/matters/dispatch',
      headers: harness.auth,
      payload: {
        matterId,
        supervisorSessionId: lead2Id,
        goal: 'Try forbidden gw',
        text: 'Use gw-forbidden',
        settings: { provider: 'gw-forbidden', model: 'model-alpha' },
      },
    });
    assert.equal(blockedGw.statusCode, 403);

    // Direct pre-dispatch guard with OMITTED provider catches default-gateway fallback
    // AND catches cross-device forbidden targets!
    const prefStoreCheck = new SqliteRoutingPreferenceStore(stateDir);
    const guardService = new RoutingService({
      stateDir,
      localDeviceId: 'local-dev',
      service: harness.service,
      providerStore: harness.providers,
      preferenceStore: prefStoreCheck,
      quotaOverviewProviders: [],
      scopeAuthorizers: [],
      getPrincipal: () => ({ id: 'admin', role: 'admin' }),
      isRemoteDevice: (d) => Boolean(d && d !== 'local-dev'),
      assertDeviceOwner: async () => {},
      requireAdmin: () => {},
    });
    try {
      await assert.rejects(
        () =>
          guardService.assertDispatchRouteAllowed(
            {},
            {
              role: 'work',
              cwd: workDir,
              agent: 'runtime-a',
              // provider intentionally omitted -> resolves to default gateway 'gw-forbidden'
            },
          ),
        (err: unknown) => err instanceof PierError && err.code === 'route_forbidden',
      );
      await assert.rejects(
        () =>
          guardService.assertDispatchRouteAllowed(
            {},
            {
              role: 'work',
              deviceId: 'remote-device-x',
              cwd: '/remote/repo',
              agent: 'runtime-a',
              provider: 'gw-forbidden',
              model: 'model-alpha',
            },
          ),
        (err: unknown) => err instanceof PierError && err.code === 'route_forbidden',
      );
    } finally {
      await prefStoreCheck.close();
    }

    // 8. Restart fresh daemon instance against same stateDir -> preferences survive!
    await harness.app.close();
    harness = makeHarness(stateDir, workDir);
    await harness.app.ready();

    const listAfterRestart = await harness.app.inject({
      method: 'GET',
      url: '/api/routing/preferences',
      headers: harness.auth,
    });
    assert.equal(listAfterRestart.statusCode, 200);
    assert.equal(listAfterRestart.json<{ rules: unknown[] }>().rules.length, 2);

    // Corrupted policy pack surfaces explicit blocked status on /api/routing/recommend
    const polDir = routingPolicyDir(stateDir);
    await mkdir(polDir, { recursive: true });
    await writeFile(join(polDir, 'active.json'), '{broken');
    const badPolicyRec = await harness.app.inject({
      method: 'POST',
      url: '/api/routing/recommend',
      headers: harness.auth,
      payload: { operation: 'create', role: 'work' },
    });
    assert.equal(badPolicyRec.statusCode, 200);
    const badDecision = badPolicyRec.json<RoutingDecision>();
    assert.equal(badDecision.status, 'blocked');
    assert.equal(badDecision.reasons[0], 'policy_pack_invalid');
  } finally {
    await harness.app.close();
    await rm(stateDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('Matters dispatch with a mode preset uses routing engine, avoids xhigh inheritance, and enforces forbid', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-routing-mn-'));
  const workDir = await mkdtemp(join(tmpdir(), 'pier-routing-mn-cwd-'));
  const harness = makeHarness(stateDir, workDir);
  await harness.app.ready();
  const { lead1Id } = await resolveSeededIds(harness.service);

  try {
    const boot = await harness.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: harness.auth,
      payload: {
        title: 'Preset Routing Test',
        coordinatorSessionId: lead1Id,
      },
    });
    assert.equal(boot.statusCode, 200);
    const matterId = boot.json<{ matter: { id: string } }>().matter.id;

    const settings = await harness.app.inject({
      method: 'PATCH',
      url: '/api/matters/settings',
      headers: harness.auth,
      payload: {
        enabled: true,
        dispatchProfiles: { work: { provider: 'native', model: 'model-alpha' } },
      },
    });
    assert.equal(settings.statusCode, 200);
    // Supervisor is on model-alpha @ xhigh; profile specifies model-alpha with no effort -> gets medium
    const disp = await harness.app.inject({
      method: 'POST',
      url: '/api/matters/dispatch',
      headers: harness.auth,
      payload: {
        matterId,
        supervisorSessionId: lead1Id,
        mode: 'work',
        worktree: 'none',
        goal: 'Build module',
        text: 'Implement cleanly',
      },
    });
    assert.equal(disp.statusCode, 200);
    assert.equal(harness.adapterA.createdCalls[0]?.settings?.model, 'model-alpha');
    assert.equal(harness.adapterA.createdCalls[0]?.settings?.effort, 'medium');

    // Forbid model-beta in workspace -> matters dispatch blocks with 403
    await harness.app.inject({
      method: 'POST',
      url: '/api/routing/preferences',
      headers: harness.auth,
      payload: { action: 'forbid', model: 'model-beta' },
    });
    const blocked = await harness.app.inject({
      method: 'POST',
      url: '/api/matters/dispatch',
      headers: harness.auth,
      payload: {
        matterId,
        supervisorSessionId: lead1Id,
        mode: 'work',
        worktree: 'none',
        goal: 'Try forbidden',
        text: 'Use beta',
        settings: { model: 'beta-alias' },
      },
    });
    assert.equal(blocked.statusCode, 403);
    assert.equal(blocked.json<{ error: { code: string } }>().error.code, 'route_forbidden');
  } finally {
    await harness.app.close();
    await rm(stateDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('dispatchTarget pure fallback never copies xhigh and cold-start hint stays concise', () => {
  const lead = {
    session: { agent: 'runtime-a', device: { id: 'dev-1' }, cwd: '/repo' },
    provider: 'native',
    replySelection: { model: 'model-alpha', effort: 'xhigh' },
  } as Parameters<typeof dispatchTarget>[1];

  const sameModel = dispatchTarget({ settings: { model: 'model-alpha' } }, lead);
  assert.equal(sameModel.settings?.effort, undefined);

  const inherited = dispatchTarget({}, lead);
  assert.equal(inherited.settings?.effort, undefined);

  assert.ok(COORDINATOR_COLDSTART_PREVIEW_ZH.includes('route_recommend'));
  assert.ok(COORDINATOR_COLDSTART_PREVIEW_ZH.includes('route_preference_set'));
  assert.ok(COORDINATOR_COLDSTART_PREVIEW_EN.includes('route_recommend'));
  assert.ok(COORDINATOR_COLDSTART_PREVIEW_EN.includes('route_preference_set'));
});

test('usage quota_read MCP tool is strictly read-only GET and CLI formatters avoid hidden leakage', async () => {
  const quotaTool = usageTools.find((t) => t.name === 'quota_read');
  assert.ok(quotaTool);
  assert.equal(quotaTool.access, 'read');
  assert.equal(quotaTool.annotations?.readOnlyHint, true);

  const calls: Array<{ method: string; url: string }> = [];
  await quotaTool.handler(
    { deviceId: 'dev-a' },
    {
      access: 'read',
      async request(req) {
        calls.push({ method: req.method, url: req.url });
        return { version: 1, devices: [] };
      },
    },
  );
  await quotaTool.handler(
    { sessionId: 'runtime-a.012345678901234567890123.s1' },
    {
      access: 'read',
      async request(req) {
        calls.push({ method: req.method, url: req.url });
        return { version: 1, quotaVisibility: 'hidden', canRefresh: false };
      },
    },
  );
  assert.deepEqual(calls, [
    { method: 'GET', url: '/api/plugins/usage/quota?deviceId=dev-a' },
    {
      method: 'GET',
      url: '/api/plugins/usage/sessions/runtime-a.012345678901234567890123.s1/quota',
    },
  ]);

  const hiddenOverview = formatQuotaOverviewText({
    version: 1,
    devices: [
      {
        deviceId: 'dev-secret',
        deviceName: 'Hidden Node',
        online: true,
        status: 'hidden',
        views: [],
      },
    ],
  });
  assert.match(hiddenOverview, /Quota hidden/);

  const hiddenSession = formatQuotaSessionText({
    version: 1,
    attribution: {
      sessionId: 's-1',
      deviceId: 'dev-secret',
      sourceBindingId: 'runtime-a.012345678901234567890123',
      agent: 'runtime-a',
      observedAt: '2026-12-22T02:00:00.000Z',
      channel: 'native',
      nativeMode: 'subscription',
    },
    quotaVisibility: 'hidden',
    canRefresh: false,
  });
  assert.match(hiddenSession, /Visibility: hidden/);
});

test('Read-only route_recommend ingests passive quota update, avoids low weekly pool after 60s, and enforces requireFreshQuota', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-routing-quota-e2e-'));
  const workDir = await mkdtemp(join(tmpdir(), 'pier-routing-quota-cwd-'));
  const polDir = routingPolicyDir(stateDir);
  await mkdir(polDir, { recursive: true });
  await writeFile(
    join(polDir, 'active.json'),
    JSON.stringify({
      schemaVersion: 1,
      packId: 'quota-e2e-pack',
      packVersion: '1.0.0',
      minProtocolVersion: 1,
      defaults: { weeklyReservePercent: 20 },
      roles: {
        work: [
          { agent: 'codex', model: 'codex-default', effort: 'medium' },
          { agent: 'agy', model: 'partner-opus', effort: 'medium' },
          { agent: 'agy', model: 'alpha-pro', effort: 'medium' },
        ],
      },
    }),
  );

  const store = new QuotaStore(stateDir);
  const codexScope = store.scope('codex-source', 'acct-codex');
  const agyScope = store.scope('agy-source', 'acct-agy');
  let nowMs = Date.parse('2026-12-22T02:00:00.000Z');
  const futureReset = '2026-12-28T03:30:29.000Z';

  let codexActiveRefreshes = 0;
  let agyActiveRefreshes = 0;
  let codexUsedPercent = 69;
  let codexObservedIso = new Date(nowMs).toISOString();

  const codexAdapter = new RoutingMockAdapter('codex', {
    controls: { model: true, effort: true },
    models: [
      {
        id: 'codex-default',
        name: 'Codex Default',
        isDefault: true,
        defaultEffort: 'medium',
        efforts: [{ id: 'medium', description: 'Medium' }],
        acceptsImages: true,
      },
    ],
  });
  codexAdapter.quotaCapabilities = { active: 'supported', passive: true };
  codexAdapter.quotaScope = async () => codexScope;
  codexAdapter.readQuota = async (opts) => {
    if (opts.mode === 'refresh') codexActiveRefreshes++;
    return {
      kind: 'available',
      snapshot: {
        version: 1,
        scope: codexScope,
        label: 'Codex',
        observedAt: codexObservedIso,
        completeness: opts.mode === 'refresh' ? 'complete' : 'partial',
        windows: [
          {
            id: 'codex:primary',
            label: 'codex · 7d窗',
            modelMatch: { kind: 'all' },
            metric: {
              kind: 'percent',
              usedPercent: codexUsedPercent,
              remainingPercent: 100 - codexUsedPercent,
            },
            windowSeconds: 7 * 24 * 3600,
            resetsAt: futureReset,
            observedAt: codexObservedIso,
            source: opts.mode === 'refresh' ? 'active' : 'history',
          },
          {
            id: 'codex:credits',
            label: 'Credits',
            modelMatch: { kind: 'unknown' },
            metric: { kind: 'amount', unit: 'credits', remaining: '0' },
            observedAt: codexObservedIso,
            source: opts.mode === 'refresh' ? 'active' : 'history',
            upstreamActive: false,
          },
        ],
        plan: { id: 'prolite' },
        extraUsage: {
          enabled: false,
          metric: { kind: 'amount', unit: 'credits', remaining: '0' },
        },
      },
    };
  };

  const agyAdapter = new RoutingMockAdapter('agy', {
    controls: { model: true, effort: true },
    models: [
      {
        id: 'partner-opus',
        name: 'Partner Opus',
        isDefault: true,
        defaultEffort: 'medium',
        efforts: [{ id: 'medium', description: 'Medium' }],
        acceptsImages: true,
        quotaGroupRef: 'Partner Models',
      },
      {
        id: 'alpha-pro',
        name: 'Alpha Pro',
        defaultEffort: 'medium',
        efforts: [{ id: 'medium', description: 'Medium' }],
        acceptsImages: true,
        quotaGroupRef: 'Primary Models',
      },
    ],
  });
  agyAdapter.quotaCapabilities = { active: 'supported', passive: false };
  agyAdapter.quotaScope = async () => agyScope;
  agyAdapter.readQuota = async (opts) => {
    if (opts.mode === 'refresh') agyActiveRefreshes++;
    const obs = new Date(nowMs).toISOString();
    return {
      kind: 'available',
      snapshot: {
        version: 1,
        scope: agyScope,
        label: 'Agy CLI',
        observedAt: obs,
        completeness: 'complete',
        windows: [
          {
            id: 'Primary Models:primary-weekly',
            label: 'Primary Models · Weekly Limit Remaining',
            modelMatch: { kind: 'group', groupId: 'Primary Models', modelIds: ['alpha-pro'] },
            metric: { kind: 'percent', usedPercent: 22, remainingPercent: 78 },
            windowSeconds: 7 * 24 * 3600,
            resetsAt: futureReset,
            observedAt: obs,
            source: 'active',
          },
          {
            id: 'Partner Models:partner-weekly',
            label: 'Partner Models · Weekly Limit Remaining',
            modelMatch: { kind: 'group', groupId: 'Partner Models', modelIds: ['partner-opus'] },
            metric: { kind: 'percent', usedPercent: 89, remainingPercent: 11 },
            windowSeconds: 7 * 24 * 3600,
            resetsAt: futureReset,
            observedAt: obs,
            source: 'active',
          },
        ],
      },
    };
  };

  const service = new PierService(
    [
      { adapter: codexAdapter, source: join(stateDir, 'codex-src') },
      { adapter: agyAdapter, source: join(stateDir, 'agy-src') },
    ],
    () => true,
  );
  const journal = new SendJournal(stateDir);
  const providers = new ProviderStore(stateDir, {});
  const quota = new DeviceQuotaService({
    deviceId: 'local-dev',
    service,
    store,
    providers: createProviderQuotaReader(
      () => [],
      () => undefined,
    ),
    clock: () => nowMs,
  });
  const prefStore = new SqliteRoutingPreferenceStore(stateDir);
  const routing = new RoutingService({
    stateDir,
    localDeviceId: 'local-dev',
    service,
    providerStore: providers,
    quota,
    preferenceStore: prefStore,
    quotaOverviewProviders: [],
    scopeAuthorizers: [],
    getPrincipal: () => ({ id: 'admin', role: 'admin' }),
    isRemoteDevice: () => false,
    assertDeviceOwner: async () => {},
    requireAdmin: () => {},
    clock: () => nowMs,
  });

  try {
    // Prime active baselines once at T=0.
    const bindings = service.quotaBindings();
    const codexBinding = bindings.find((b) => b.agent === 'codex')!;
    const agyBinding = bindings.find((b) => b.agent === 'agy')!;
    await quota.read(
      codexBinding.sourceBindingId,
      { kind: 'runtime', agent: 'codex' },
      { mode: 'refresh' },
    );
    await quota.read(
      agyBinding.sourceBindingId,
      { kind: 'runtime', agent: 'agy' },
      { mode: 'refresh' },
    );
    assert.equal(codexActiveRefreshes, 1);
    assert.equal(agyActiveRefreshes, 1);

    // At T=0 (Codex 31% > 20%), Codex stays recommended.
    const initialDecision = await routing.recommend(
      {},
      { operation: 'create', role: 'work', target: { cwd: workDir } },
    );
    assert.equal(initialDecision.status, 'recommended');
    assert.equal(initialDecision.agent, 'codex');
    assert.equal(initialDecision.quota.weeklyRemainingPercent, 31);

    // Advance 5 minutes (300s > 60s fresh TTL, < 30m soft TTL).
    // Passive Codex update drops remaining quota to 17% (83% used) while Agy stays cached at 5m old.
    nowMs += 300_000;
    codexUsedPercent = 83;
    codexObservedIso = new Date(nowMs - 120_000).toISOString();

    // Soft recommend is strictly read-only (zero active refreshes), picks up passive 17%,
    // avoids Codex (17% <= 20%) AND Agy Partner group (11% <= 20%), and selects Agy Primary (78%)!
    const rerouted = await routing.recommend(
      {},
      { operation: 'create', role: 'work', target: { cwd: workDir } },
    );
    assert.equal(rerouted.status, 'recommended');
    assert.equal(rerouted.agent, 'agy');
    assert.equal(rerouted.settings?.model, 'alpha-pro');
    assert.equal(rerouted.quota.state, 'stale');
    assert.equal(rerouted.quota.ageSeconds, 300);
    assert.equal(
      codexActiveRefreshes,
      1,
      'route_recommend must never trigger active Codex refresh',
    );
    assert.equal(agyActiveRefreshes, 1, 'route_recommend must never trigger active Agy refresh');

    // Hard requireFreshQuota=true strictly returns needs_observation on >60s cached snapshots.
    const strict = await routing.recommend(
      {},
      {
        operation: 'create',
        role: 'work',
        budget: { requireFreshQuota: true },
        target: { cwd: workDir },
      },
    );
    assert.equal(strict.status, 'needs_observation');
    assert.equal(strict.observationNeeded, true);
    assert.equal(codexActiveRefreshes, 1);
    assert.equal(agyActiveRefreshes, 1);
  } finally {
    await routing.close();
    await providers.close();
    journal.close();
    store.close();
    await rm(stateDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

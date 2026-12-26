import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CAPABILITY_LIMITS,
  SESSION_TOPOLOGY_GOAL_SUMMARY_MAX_LENGTH,
  SESSION_TOPOLOGY_GROUP_SUMMARY_MAX_LENGTH,
  mergeUsageOverviewContributions,
  sanitizeChannelOverviewItem,
  sanitizeExtensionSummaryItem,
  sanitizeScheduleOverviewItem,
  sanitizeUsageOverviewContribution,
  type Adapter,
  type CapabilityOverviewResponse,
  type ChannelOverviewResponse,
  type ExtensionSummaryResponse,
  type NativeSession,
  type ScheduleOverviewResponse,
  type SessionTopologyInfo,
  type UsageOverviewResponse,
} from '../../../packages/core/src/index.ts';
import type {
  PierPlugin,
  PierPluginServerHost,
  PierWebSdkClient,
  PluginPrincipal,
} from '../../../packages/core/src/plugin.ts';
import { PierService } from '../../../packages/core/src/service.ts';
import { PierClient } from '../../../packages/sdk/src/index.ts';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { buildServer } from '../src/server.ts';
import { hashNewPassword } from '../src/server/access-helpers.ts';
import { createCapabilityProviderRegistry } from '../src/server/capability-providers.ts';
import { createMattersPlugin, MattersStore } from '../../../plugins/matters/src/index.ts';
import { createCronPlugin } from '../../../plugins/cron/src/index.ts';
import { redactErrorSummary } from '../../../plugins/cron/src/schedule-overview-provider.ts';
import { createUsagePlugin, UsageStore } from '../../../plugins/usage/src/index.ts';

// Static parity: PierClient must satisfy PierWebSdkClient (including new capability methods).
type AssertAssignable<To, _From extends To> = true;
type _CheckClientWebSdkParity = AssertAssignable<PierWebSdkClient, PierClient>;
const _parityOk: _CheckClientWebSdkParity = true;
assert.equal(_parityOk, true);

function makeStubAdapter(sessions: NativeSession[], onList?: () => void): Adapter {
  return {
    agent: 'codex',
    async list() {
      onList?.();
      return sessions;
    },
    async lookup(nativeId) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new Error('not found');
      return found;
    },
    async read(nativeId) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new Error('not found');
      return {
        session: { ...found, activity: found.activity ?? { state: 'idle' } },
        access: { mode: 'reply' as const },
        messages: [],
        turns: [],
      };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };
}

function makePolicy(
  users: Readonly<Record<string, PluginPrincipal>>,
  visibleByUser: Readonly<Record<string, ReadonlySet<string>>>,
) {
  return {
    resolvePrincipal(req: { headers: Record<string, string | string[] | undefined> }) {
      const raw = req.headers['x-test-user'];
      const key = typeof raw === 'string' ? raw : undefined;
      return key ? users[key] : undefined;
    },
    authorizeSession(principal: PluginPrincipal, _action: string, ctx: { sessionId: string }) {
      if (principal.role === 'admin') return true;
      return Boolean(visibleByUser[principal.id]?.has(ctx.sessionId));
    },
  };
}

test('Core capability sanitizers enforce text truncation, control-char stripping, finite numbers, and enum whitelists', () => {
  const longName = `<b>Daily\n\tSync</b> ${'x'.repeat(120)}`;
  const longSummary = `<script>alert(1)</script> ${'y'.repeat(200)}`;
  const sched = sanitizeScheduleOverviewItem({
    id: 'job-1',
    name: longName,
    scheduleExpr: '0 9 * * *',
    enabled: true,
    status: 'running',
    lastRunAt: '2026-12-26T09:00:00.000Z',
    nextRunAt: 'not-a-timestamp',
    targetSessionId: 'codex.0123456789abcdef01234567.s1',
    lastSummary: longSummary,
  });
  assert.ok(sched);
  assert.ok(sched.name.length <= CAPABILITY_LIMITS.nameMaxLength);
  assert.ok(!/[<>\n\t]/.test(sched.name));
  assert.equal(sched.nextRunAt, undefined);
  assert.ok(sched.lastSummary && sched.lastSummary.length <= CAPABILITY_LIMITS.summaryMaxLength);
  assert.ok(!/[<>]/.test(sched.lastSummary!));

  // Invalid enum or forbidden id rejected
  assert.equal(
    sanitizeScheduleOverviewItem({
      id: '__proto__',
      name: 'bad',
      scheduleExpr: '* * * * *',
      enabled: true,
      status: 'idle',
    }),
    undefined,
  );
  assert.equal(
    sanitizeScheduleOverviewItem({
      id: 'job-2',
      name: 'bad status',
      scheduleExpr: '* * * * *',
      enabled: true,
      status: 'paused',
    }),
    undefined,
  );

  // Channel sanitization
  const ch = sanitizeChannelOverviewItem({
    id: 'ch-1',
    label: 'Team <IM>\u0007',
    kind: 'im',
    connected: true,
    activeRulesCount: 3.9,
    recentInboundCount: -2,
    lastActivityAt: '2026-12-26T10:00:00.000Z',
  });
  assert.deepEqual(ch, {
    id: 'ch-1',
    label: 'Team IM',
    kind: 'im',
    connected: true,
    activeRulesCount: 3,
    lastActivityAt: '2026-12-26T10:00:00.000Z',
  });
  assert.equal(
    sanitizeChannelOverviewItem({ id: 'ch-2', label: 'bad', kind: 'sms', connected: true }),
    undefined,
  );

  // Usage sanitization & multi-provider merge
  const u1 = sanitizeUsageOverviewContribution({
    today: {
      totalTokens: 1000,
      inputTokens: 700,
      outputTokens: 300,
      estimatedCostUsd: 0.05,
      activeSessions: 2,
      completedTurns: 5,
    },
    trailing7dTokens: 5000,
    byAgent: [
      { agent: 'codex', totalTokens: 600, turns: 3 },
      { agent: 'claude', totalTokens: 400, turns: 2 },
    ],
  });
  const u2 = sanitizeUsageOverviewContribution({
    today: {
      totalTokens: 500,
      inputTokens: 300,
      outputTokens: 200,
      estimatedCostUsd: Number.NaN,
      activeSessions: 1,
      completedTurns: 2,
    },
    trailing7dTokens: 2000,
    byAgent: [{ agent: 'codex', totalTokens: 500, turns: 2 }],
  });
  assert.ok(u1 && u2);
  const merged = mergeUsageOverviewContributions([u1, u2]);
  assert.deepEqual(merged, {
    today: {
      totalTokens: 1500,
      inputTokens: 1000,
      outputTokens: 500,
      estimatedCostUsd: 0.05,
      activeSessions: 3,
      completedTurns: 7,
    },
    trailing7dTokens: 7000,
    byAgent: [
      { agent: 'codex', totalTokens: 1100, turns: 5 },
      { agent: 'claude', totalTokens: 400, turns: 2 },
    ],
  });

  // Extension summary sanitization & authoritative pluginId anti-spoofing
  const summary = sanitizeExtensionSummaryItem(
    {
      id: 'card-1',
      pluginId: 'spoofed-plugin',
      title: `<b>Build\nQueue</b> ${'t'.repeat(100)}`,
      status: 'warning',
      metricLabel: `Pending ${'m'.repeat(40)}`,
      metricValue: `12 / 15 ${'v'.repeat(60)}`,
      detail: `<script>x</script> ${'d'.repeat(200)}`,
    },
    'real-owner',
  );
  assert.ok(summary);
  assert.equal(summary.pluginId, 'real-owner');
  assert.ok(summary.title.length <= CAPABILITY_LIMITS.titleMaxLength);
  assert.ok(!/[<>\n]/.test(summary.title));
  assert.ok(
    summary.metricLabel && summary.metricLabel.length <= CAPABILITY_LIMITS.metricLabelMaxLength,
  );
  assert.ok(
    summary.metricValue && summary.metricValue.length <= CAPABILITY_LIMITS.metricValueMaxLength,
  );
  assert.ok(summary.detail && summary.detail.length <= CAPABILITY_LIMITS.detailMaxLength);
  assert.ok(!/[<>]/.test(summary.detail!));
  assert.equal(
    sanitizeExtensionSummaryItem({ id: 'c2', title: 'Bad', status: 'error' }, 'real-owner'),
    undefined,
  );

  // P2-2: Cron error summary redaction covers trailing punctuation (=, !, quotes) and CLI secret flags
  const redacted = redactErrorSummary(
    'curl --token secret123! --api-key=ak_test_123456== --secret "top!" --password \'pw!\' Bearer abcdef123456== token=raw_val!',
  );
  assert.ok(!redacted.includes('secret123'));
  assert.ok(!redacted.includes('ak_test_123456'));
  assert.ok(!redacted.includes('top!'));
  assert.ok(!redacted.includes('pw!'));
  assert.ok(!redacted.includes('abcdef123456'));
  assert.ok(!redacted.includes('raw_val'));
});

test('Capability provider registry supports O(1) empty path, fault isolation, and clean plugin uninstall', async () => {
  const warnings: string[] = [];
  const registry = createCapabilityProviderRegistry({
    sessionTopologyProviders: [],
    getPrincipal: () => undefined,
    logWarn: (_fields, msg) => warnings.push(msg),
  });

  // 0 providers
  assert.deepEqual(registry.readCapabilityAvailability(), {
    topology: { available: false, hasProvider: false, providerCount: 0 },
    schedules: { available: false, hasProvider: false, providerCount: 0 },
    channels: { available: false, hasProvider: false, providerCount: 0 },
    usage: { available: false, hasProvider: false, providerCount: 0 },
    summaries: { available: false, hasProvider: false, providerCount: 0 },
    quota: { available: false, hasProvider: false, providerCount: 0 },
  });
  assert.deepEqual(await registry.readScheduleOverview(), {
    available: false,
    hasProvider: false,
    providerCount: 0,
    items: [],
  });

  // 1 throwing provider + 1 healthy provider -> isolated
  const offBad = registry.registerScheduleOverviewProvider('bad-plug', () => {
    throw new Error('boom');
  });
  const offGood = registry.registerScheduleOverviewProvider('good-plug', () => [
    { id: 's1', name: 'Job 1', scheduleExpr: '*/5 * * * *', enabled: true, status: 'idle' },
  ]);

  const combined = await registry.readScheduleOverview();
  assert.equal(combined.available, true);
  assert.equal(combined.hasProvider, true);
  assert.equal(combined.providerCount, 2);
  assert.equal(combined.items.length, 1);
  assert.ok(warnings.includes('pier.plugin.schedule_overview_failed'));

  // Uninstall healthy -> only failing remains -> hasProvider: true, available: false
  offGood();
  const onlyBad = await registry.readScheduleOverview();
  assert.equal(onlyBad.available, false);
  assert.equal(onlyBad.hasProvider, true);
  assert.equal(onlyBad.providerCount, 1);
  assert.deepEqual(onlyBad.items, []);

  // Uninstall failing -> resets to hasProvider: false, providerCount: 0
  offBad();
  assert.deepEqual(await registry.readScheduleOverview(), {
    available: false,
    hasProvider: false,
    providerCount: 0,
    items: [],
  });
  assert.equal(registry.readCapabilityAvailability().schedules.hasProvider, false);

  // P2-3: schedules & channels deduplicate by `${pluginId}:${item.id}` so distinct plugins never collide
  registry.registerScheduleOverviewProvider('plug-x', () => [
    { id: 'shared-id', name: 'X Job', scheduleExpr: '0 * * * *', enabled: true, status: 'idle' },
  ]);
  registry.registerScheduleOverviewProvider('plug-y', () => [
    { id: 'shared-id', name: 'Y Job', scheduleExpr: '5 * * * *', enabled: true, status: 'idle' },
  ]);
  const mergedSchedules = await registry.readScheduleOverview();
  assert.deepEqual(mergedSchedules.items.map((item) => item.name).sort(), ['X Job', 'Y Job']);
  registry.registerChannelOverviewProvider('plug-x', () => [
    { id: 'shared-ch', label: 'X Channel', kind: 'im', connected: true },
  ]);
  registry.registerChannelOverviewProvider('plug-y', () => [
    { id: 'shared-ch', label: 'Y Channel', kind: 'webhook', connected: false },
  ]);
  const mergedChannels = await registry.readChannelOverview();
  assert.deepEqual(mergedChannels.items.map((item) => item.label).sort(), [
    'X Channel',
    'Y Channel',
  ]);
  registry.unregisterPlugin('plug-x');
  registry.unregisterPlugin('plug-y');

  // unregisterPlugin removes all capabilities owned by that pluginId
  registry.registerChannelOverviewProvider('plug-a', () => [
    { id: 'c1', label: 'Hook', kind: 'webhook', connected: true },
  ]);
  registry.registerUsageOverviewProvider('plug-a', () => ({ trailing7dTokens: 42 }));
  registry.registerExtensionSummaryProvider('plug-a', () => [
    { id: 'card', pluginId: 'forged-id', title: 'Health', status: 'active' },
  ]);
  assert.equal(registry.readCapabilityAvailability().channels.providerCount, 1);
  assert.equal(registry.readCapabilityAvailability().usage.providerCount, 1);
  assert.equal(registry.readCapabilityAvailability().summaries.providerCount, 1);
  assert.deepEqual(registry.providedCapabilitiesFor('plug-a'), ['channels', 'usage', 'summaries']);
  const summaries = await registry.readExtensionSummaries();
  assert.equal(summaries.items.length, 1);
  assert.equal(summaries.items[0]?.pluginId, 'plug-a');
  registry.unregisterPlugin('plug-a');
  assert.equal(registry.readCapabilityAvailability().channels.providerCount, 0);
  assert.equal(registry.readCapabilityAvailability().usage.providerCount, 0);
  assert.equal(registry.readCapabilityAvailability().summaries.providerCount, 0);
  assert.deepEqual(registry.providedCapabilitiesFor('plug-a'), []);
});

test('GET /api/sessions/topology & /api/capabilities/* enforce availability, sanitization, share 403, and multi-tenant isolation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-cap-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const workDir = join(dir, 'repo');
  const baseSessions: NativeSession[] = [
    {
      nativeId: 'alice-lead',
      title: 'Alice Lead',
      cwd: workDir,
      updatedAt: '2026-12-26T10:00:00.000Z',
      activity: { state: 'idle' },
    },
    {
      nativeId: 'alice-child',
      title: 'Alice Child',
      cwd: workDir,
      updatedAt: '2026-12-26T10:01:00.000Z',
      activity: { state: 'running' },
    },
    {
      nativeId: 'bob-secret',
      title: 'Bob Secret',
      cwd: workDir,
      updatedAt: '2026-12-26T10:02:00.000Z',
      activity: { state: 'idle' },
    },
  ];

  // 1) Zero-provider O(1) server + Share 403 check
  let listCallsNoProvider = 0;
  const service0 = new PierService(
    [
      {
        source: workDir,
        label: 'Codex',
        adapter: makeStubAdapter(baseSessions, () => {
          listCallsNoProvider += 1;
        }),
      },
    ],
    () => true,
  );
  const initialSessions = (await service0.list()).sessions;
  const aliceLeadId = initialSessions.find((s) => s.nativeId === 'alice-lead')!.id;
  const aliceChildId = initialSessions.find((s) => s.nativeId === 'alice-child')!.id;
  const bobSecretId = initialSessions.find((s) => s.nativeId === 'bob-secret')!.id;

  const journal0 = new SendJournal(join(dir, 's0'));
  const events0 = new EventStore(join(dir, 's0'));
  const app0 = buildServer({
    service: service0,
    journal: journal0,
    events: events0,
    plugins: [],
  });
  t.after(async () => {
    await app0.close();
    events0.close();
    journal0.close();
  });
  await app0.ready();

  const auth0 = { authorization: `Bearer ${journal0.token}` };
  listCallsNoProvider = 0;
  for (const path of [
    '/api/capabilities/schedules',
    '/api/capabilities/channels',
    '/api/capabilities/usage',
    '/api/capabilities/summaries',
  ]) {
    const res = await app0.inject({ method: 'GET', url: path, headers: auth0 });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().hasProvider, false);
    assert.equal(res.json().available, false);
    assert.equal(res.json().providerCount, 0);
  }
  const overview0Res = await app0.inject({
    method: 'GET',
    url: '/api/capabilities/overview',
    headers: auth0,
  });
  assert.equal(overview0Res.statusCode, 200);
  const overview0 = overview0Res.json() as CapabilityOverviewResponse;
  assert.equal(overview0.capabilities.topology.hasProvider, false);
  assert.equal(overview0.capabilities.summaries.hasProvider, false);
  assert.deepEqual(overview0.extensions, []);
  assert.equal(listCallsNoProvider, 0, 'Zero-provider capability reads must not scan catalog');

  // Share guest -> 403 across all 5 capability endpoints
  const verifier = await hashNewPassword('pw1234');
  const share = await journal0.createSessionShare(aliceLeadId, 'read-only', verifier, null);
  const shareSession = await journal0.issueShareSession(share.id, verifier);
  assert.ok(shareSession);
  const shareToken = shareSession.token;
  for (const path of [
    '/api/capabilities/overview',
    '/api/capabilities/schedules',
    '/api/capabilities/channels',
    '/api/capabilities/usage',
    '/api/capabilities/summaries',
  ]) {
    const shareRes = await app0.inject({
      method: 'GET',
      url: path,
      headers: { authorization: `Bearer ${shareToken}` },
    });
    assert.equal(shareRes.statusCode, 403, `Expected share 403 for ${path}`);
  }

  // 2) Server with custom providers + multi-tenant Hub policy + SDK client check
  const users: Record<string, PluginPrincipal> = {
    alice: { id: 'alice', role: 'user' },
    bob: { id: 'bob', role: 'user' },
  };
  const visibleByUser: Record<string, ReadonlySet<string>> = {
    alice: new Set([aliceLeadId, aliceChildId]),
    bob: new Set([bobSecretId]),
  };

  let capturedHost: PierPluginServerHost | undefined;
  let scheduleMode: 'empty' | 'populated' = 'empty';
  const observedPrincipals: Array<string | undefined> = [];
  const webEntryFile = join(dir, 'cap-provider-a-entry.js');
  await writeFile(webEntryFile, 'export function register() {}\n', 'utf8');

  const providerPluginA: PierPlugin = {
    protocolVersion: 1,
    id: 'cap-provider-a',
    name: 'Capability Provider A',
    description: '<b>Generic</b> extension providing capabilities',
    web: { entryFile: webEntryFile },
    server(host) {
      capturedHost = host;
      host.registerRoutes(() => {}, { allowUserPrincipals: true });
      host.registerSessionTopologyProvider?.(() => {
        const map = new Map<string, SessionTopologyInfo>();
        map.set(aliceLeadId, {
          groupId: 'grp-1',
          groupTitle: 'Core Track',
          groupSummary: `<b>Group</b> ${'g'.repeat(200)}`,
          role: 'lead',
          isManagedChild: false,
          parentSessionId: bobSecretId, // invisible to alice -> MUST be stripped for alice!
        });
        map.set(aliceChildId, {
          groupId: 'grp-1',
          groupTitle: 'Core Track',
          groupSummary: 'Shared track summary',
          role: 'managed_child',
          isManagedChild: true,
          parentSessionId: aliceLeadId, // visible to alice -> preserved
          delegationStatus: 'waiting_approval',
          goalSummary: `<script>x</script> ${'d'.repeat(180)}`,
        });
        return map;
      });
      host.registerScheduleOverviewProvider?.((ctx) => {
        observedPrincipals.push(ctx.principal?.id);
        if (scheduleMode === 'empty') return [];
        if (ctx.principal?.role === 'user' && ctx.principal.id === 'bob') {
          return [
            {
              id: 'bob-job',
              name: 'Bob Nightly',
              scheduleExpr: '0 2 * * *',
              enabled: true,
              status: 'idle',
              targetSessionId: bobSecretId,
            },
          ];
        }
        return [
          {
            id: 'alice-job',
            name: 'Alice Check',
            scheduleExpr: '*/15 * * * *',
            enabled: true,
            status: 'idle',
            targetSessionId: aliceLeadId,
          },
          {
            id: 'cross-target-job',
            name: 'Cross Target',
            scheduleExpr: '0 8 * * *',
            enabled: true,
            status: 'failed',
            targetSessionId: bobSecretId, // invisible to alice -> targetSessionId stripped
            lastSummary: 'failed: timeout',
          },
        ];
      });
      host.registerChannelOverviewProvider?.((ctx) => {
        if (ctx.principal?.role === 'user' && ctx.principal.id === 'bob') return [];
        return [
          {
            id: 'ch-im',
            label: 'IM Bridge',
            kind: 'im',
            connected: true,
            activeRulesCount: 4,
            recentInboundCount: 12,
            lastActivityAt: '2026-12-26T10:00:00.000Z',
          },
        ];
      });
      host.registerUsageOverviewProvider?.((ctx) => ({
        today: {
          totalTokens: ctx.principal?.id === 'bob' ? 200 : 1000,
          inputTokens: ctx.principal?.id === 'bob' ? 120 : 600,
          outputTokens: ctx.principal?.id === 'bob' ? 80 : 400,
          activeSessions: 1,
          completedTurns: 2,
        },
        trailing7dTokens: ctx.principal?.id === 'bob' ? 200 : 3000,
        byAgent: [
          { agent: 'codex', totalTokens: ctx.principal?.id === 'bob' ? 200 : 1000, turns: 2 },
        ],
      }));
      host.registerExtensionSummaryProvider?.((ctx) => [
        {
          id: 'shared-card',
          pluginId: 'spoofed-by-a',
          title: ctx.principal?.id === 'bob' ? 'Bob Card' : 'Alpha Summary',
          status: 'active',
          metricLabel: 'Runs',
          metricValue: ctx.principal?.id === 'bob' ? '1' : '9',
          detail: 'All healthy',
        },
      ]);
    },
  };

  const failingPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'cap-provider-failing',
    name: 'Failing Provider',
    description: 'Admin-only extension',
    server(host) {
      host.registerScheduleOverviewProvider?.(() => {
        throw new Error('transient schedule error');
      });
      host.registerChannelOverviewProvider?.(() => [
        { id: 'ch-webhook', label: 'Webhook', kind: 'webhook', connected: false },
      ]);
      host.registerUsageOverviewProvider?.(() => ({
        today: {
          totalTokens: 500,
          inputTokens: 300,
          outputTokens: 200,
          activeSessions: 1,
          completedTurns: 1,
        },
        trailing7dTokens: 1000,
        byAgent: [{ agent: 'claude', totalTokens: 500, turns: 1 }],
      }));
      host.registerExtensionSummaryProvider?.(() => [
        {
          id: 'shared-card',
          pluginId: 'spoofed-by-failing',
          title: 'Secondary Card',
          status: 'warning',
          detail: 'Same local card ID in another plugin does not collide',
        },
      ]);
    },
  };

  const service1 = new PierService(
    [{ source: workDir, label: 'Codex', adapter: makeStubAdapter(baseSessions) }],
    () => true,
  );
  const journal1 = new SendJournal(join(dir, 's1'));
  for (const id of [aliceLeadId, aliceChildId]) {
    journal1.setSessionIsolation(id, { delegatedOwnerId: 'alice' });
    journal1.lockSessionPermissionMode(id, 'read-only');
  }
  journal1.setSessionIsolation(bobSecretId, { delegatedOwnerId: 'bob' });
  journal1.lockSessionPermissionMode(bobSecretId, 'read-only');
  const events1 = new EventStore(join(dir, 's1'));
  const app1 = buildServer({
    service: service1,
    journal: journal1,
    events: events1,
    plugins: [providerPluginA, failingPlugin],
    policy: makePolicy(users, visibleByUser),
  });
  t.after(async () => {
    await app1.close();
    events1.close();
    journal1.close();
  });
  await app1.ready();

  // Host readCapabilityAvailability & readSessionTopologyOverview
  assert.ok(capturedHost?.readCapabilityAvailability);
  assert.ok(capturedHost?.readSessionTopologyOverview);
  const avail = capturedHost.readCapabilityAvailability!();
  assert.equal(avail.topology.providerCount, 1);
  assert.equal(avail.schedules.providerCount, 2);
  assert.equal(avail.channels.providerCount, 2);
  assert.equal(avail.usage.providerCount, 2);
  const topoOverview = await capturedHost.readSessionTopologyOverview!();
  assert.equal(topoOverview.hasProvider, true);
  assert.equal(topoOverview.available, true);
  assert.equal(topoOverview.items.get(aliceChildId)?.delegationStatus, 'waiting_approval');

  // Distinguish hasProvider: true + empty items from hasProvider: false
  const authAdmin = { authorization: `Bearer ${journal1.token}` };
  const emptySchedRes = await app1.inject({
    method: 'GET',
    url: '/api/capabilities/schedules',
    headers: authAdmin,
  });
  assert.equal(emptySchedRes.statusCode, 200);
  assert.deepEqual(emptySchedRes.json(), {
    available: true,
    hasProvider: true,
    providerCount: 2,
    items: [],
  });

  // Switch to populated and test Alice principal isolation + invisible parentSessionId/targetSessionId stripping
  scheduleMode = 'populated';
  const aliceTopoRes = await app1.inject({
    method: 'GET',
    url: '/api/sessions/topology',
    headers: { 'x-test-user': 'alice' },
  });
  assert.equal(aliceTopoRes.statusCode, 200);
  const aliceTopo = aliceTopoRes.json().items as Record<string, SessionTopologyInfo>;
  assert.equal(
    aliceTopo[aliceLeadId]?.parentSessionId,
    undefined,
    'Invisible parentSessionId must be stripped for non-admin caller',
  );
  assert.ok(
    aliceTopo[aliceLeadId]?.groupSummary &&
      aliceTopo[aliceLeadId]!.groupSummary!.length <= SESSION_TOPOLOGY_GROUP_SUMMARY_MAX_LENGTH,
  );
  assert.ok(!/[<>]/.test(aliceTopo[aliceLeadId]!.groupSummary!));
  assert.equal(aliceTopo[aliceChildId]?.parentSessionId, aliceLeadId);
  assert.equal(aliceTopo[aliceChildId]?.delegationStatus, 'waiting_approval');
  assert.ok(
    aliceTopo[aliceChildId]?.goalSummary &&
      aliceTopo[aliceChildId]!.goalSummary!.length <= SESSION_TOPOLOGY_GOAL_SUMMARY_MAX_LENGTH,
  );
  assert.ok(!/[<>]/.test(aliceTopo[aliceChildId]!.goalSummary!));

  const aliceSchedRes = await app1.inject({
    method: 'GET',
    url: '/api/capabilities/schedules',
    headers: { 'x-test-user': 'alice' },
  });
  assert.equal(aliceSchedRes.statusCode, 200);
  const aliceSched = aliceSchedRes.json() as ScheduleOverviewResponse;
  assert.equal(aliceSched.available, true);
  assert.equal(aliceSched.hasProvider, true);
  // P1-1: Admin-only cap-provider-failing is hidden from non-admin users (providerCount === 1, not 2)
  assert.equal(aliceSched.providerCount, 1);
  const crossJob = aliceSched.items.find((i) => i.id === 'cross-target-job');
  assert.ok(crossJob);
  assert.equal(
    crossJob.targetSessionId,
    undefined,
    'Invisible targetSessionId must be stripped for Alice',
  );
  assert.equal(aliceSched.items.find((i) => i.id === 'alice-job')?.targetSessionId, aliceLeadId);
  assert.ok(observedPrincipals.includes('alice'));

  // P1-1: Bob only sees user-visible provider counts & payloads across schedules, channels, and usage
  const bobSchedRes = await app1.inject({
    method: 'GET',
    url: '/api/capabilities/schedules',
    headers: { 'x-test-user': 'bob' },
  });
  assert.equal(bobSchedRes.statusCode, 200);
  const bobSched = bobSchedRes.json() as ScheduleOverviewResponse;
  assert.equal(bobSched.providerCount, 1);
  assert.deepEqual(
    bobSched.items.map((i) => i.id),
    ['bob-job'],
  );

  const bobChannelsRes = await app1.inject({
    method: 'GET',
    url: '/api/capabilities/channels',
    headers: { 'x-test-user': 'bob' },
  });
  assert.equal(bobChannelsRes.statusCode, 200);
  const bobChannels = bobChannelsRes.json() as ChannelOverviewResponse;
  assert.equal(bobChannels.providerCount, 1);
  assert.deepEqual(bobChannels.items, []);

  const bobUsageRes = await app1.inject({
    method: 'GET',
    url: '/api/capabilities/usage',
    headers: { 'x-test-user': 'bob' },
  });
  assert.equal(bobUsageRes.statusCode, 200);
  const bobUsage = bobUsageRes.json() as UsageOverviewResponse;
  assert.equal(bobUsage.providerCount, 1);
  assert.equal(bobUsage.today?.totalTokens, 200);
  assert.equal(bobUsage.trailing7dTokens, 200);
  assert.deepEqual(bobUsage.byAgent, [{ agent: 'codex', totalTokens: 200, turns: 2 }]);

  // Channels, Usage, Overview & Summaries via PierClient (SDK round-trip!)
  const address = await app1.listen({ host: '127.0.0.1', port: 0 });
  const sdkClient = new PierClient({ baseUrl: address, token: journal1.token });
  const [sdkTopo, sdkOverview, sdkSched, sdkChannels, sdkUsage, sdkSummaries] = await Promise.all([
    sdkClient.readSessionTopology(),
    sdkClient.readCapabilityOverview(),
    sdkClient.readScheduleOverview(),
    sdkClient.readChannelOverview(),
    sdkClient.readUsageOverview(),
    sdkClient.readExtensionSummaries(),
  ]);
  assert.equal(sdkTopo.items[aliceChildId]?.parentSessionId, aliceLeadId);
  assert.equal(sdkTopo.items[aliceChildId]?.delegationStatus, 'waiting_approval');
  assert.ok(sdkTopo.items[aliceChildId]?.goalSummary);
  assert.ok(sdkTopo.items[aliceChildId]?.groupSummary);
  assert.equal(sdkOverview.capabilities.summaries.hasProvider, true);
  assert.equal(sdkOverview.capabilities.summaries.providerCount, 2);
  assert.equal(sdkOverview.extensions.length, 2);
  const extA = sdkOverview.extensions.find((e) => e.id === 'cap-provider-a');
  assert.ok(extA);
  assert.equal(extA.hasWebView, true);
  assert.ok(extA.description && !/[<>]/.test(extA.description));
  assert.deepEqual(extA.providedCapabilities, [
    'topology',
    'schedules',
    'channels',
    'usage',
    'summaries',
  ]);
  const extFail = sdkOverview.extensions.find((e) => e.id === 'cap-provider-failing');
  assert.ok(extFail);
  assert.equal(extFail.hasWebView, false);
  assert.deepEqual(extFail.providedCapabilities, ['schedules', 'channels', 'usage', 'summaries']);

  // Host readCapabilityOverview matches HTTP single source of truth
  const hostOverview = await capturedHost.readCapabilityOverview!();
  assert.deepEqual(hostOverview, sdkOverview);

  // P1-1: User principal only sees user-enabled extensions AND capability counts in /api/capabilities/overview
  const aliceOverviewRes = await app1.inject({
    method: 'GET',
    url: '/api/capabilities/overview',
    headers: { 'x-test-user': 'alice' },
  });
  assert.equal(aliceOverviewRes.statusCode, 200);
  const aliceOverview = aliceOverviewRes.json() as CapabilityOverviewResponse;
  assert.deepEqual(
    aliceOverview.extensions.map((e) => e.id),
    ['cap-provider-a'],
  );
  assert.equal(aliceOverview.capabilities.schedules.providerCount, 1);
  assert.equal(aliceOverview.capabilities.channels.providerCount, 1);
  assert.equal(aliceOverview.capabilities.usage.providerCount, 1);
  assert.equal(aliceOverview.capabilities.summaries.providerCount, 1);
  assert.equal(aliceOverview.capabilities.quota?.providerCount, 0);

  // Summaries enforce authoritative pluginId (anti-spoofing) & no cross-plugin ID collision
  assert.equal(sdkSummaries.available, true);
  assert.equal(sdkSummaries.hasProvider, true);
  assert.equal(sdkSummaries.providerCount, 2);
  assert.equal(sdkSummaries.items.length, 2);
  assert.deepEqual(sdkSummaries.items.map((item) => `${item.pluginId}:${item.id}`).sort(), [
    'cap-provider-a:shared-card',
    'cap-provider-failing:shared-card',
  ]);
  const bobSummariesRes = await app1.inject({
    method: 'GET',
    url: '/api/capabilities/summaries',
    headers: { 'x-test-user': 'bob' },
  });
  assert.equal(bobSummariesRes.statusCode, 200);
  const bobSummaries = bobSummariesRes.json() as ExtensionSummaryResponse;
  // P1-1: Admin-only cap-provider-failing summary card MUST NOT leak to Bob
  assert.equal(bobSummaries.providerCount, 1);
  assert.equal(bobSummaries.items.length, 1);
  assert.equal(bobSummaries.items[0]?.pluginId, 'cap-provider-a');
  assert.equal(bobSummaries.items[0]?.title, 'Bob Card');

  assert.equal(sdkSched.hasProvider, true);
  assert.equal(sdkSched.items.length, 2);
  assert.equal(sdkChannels.hasProvider, true);
  assert.equal(sdkChannels.providerCount, 2);
  assert.deepEqual(sdkChannels.items.map((c) => c.id).sort(), ['ch-im', 'ch-webhook']);
  assert.equal(sdkUsage.hasProvider, true);
  assert.equal(sdkUsage.providerCount, 2);
  assert.equal(sdkUsage.today?.totalTokens, 1500);
  assert.equal(sdkUsage.trailing7dTokens, 4000);
  assert.deepEqual(sdkUsage.byAgent, [
    { agent: 'codex', totalTokens: 1000, turns: 2 },
    { agent: 'claude', totalTokens: 500, turns: 1 },
  ]);
});

test('Official plugins (matters, cron, usage) register real capability providers with principal isolation and zero prompt leaks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-cap-official-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const workDir = join(dir, 'repo');
  const baseSessions: NativeSession[] = [
    {
      nativeId: 'lead-s',
      title: 'Lead Coordinator',
      cwd: workDir,
      updatedAt: '2026-12-26T10:00:00.000Z',
      activity: { state: 'idle' },
    },
    {
      nativeId: 'child-s',
      title: 'Child Worker',
      cwd: workDir,
      updatedAt: '2026-12-26T10:01:00.000Z',
      activity: { state: 'running' },
    },
    {
      nativeId: 'alice-s',
      title: 'Alice Session',
      cwd: workDir,
      updatedAt: '2026-12-26T10:02:00.000Z',
      activity: { state: 'idle' },
    },
    {
      nativeId: 'alice-own-s',
      title: 'Alice Own Matter Session',
      cwd: workDir,
      updatedAt: '2026-12-26T10:03:00.000Z',
      activity: { state: 'idle' },
    },
  ];

  const service = new PierService(
    [{ source: workDir, label: 'Codex', adapter: makeStubAdapter(baseSessions) }],
    () => true,
  );
  const sessions = (await service.list()).sessions;
  const leadId = sessions.find((s) => s.nativeId === 'lead-s')!.id;
  const childId = sessions.find((s) => s.nativeId === 'child-s')!.id;
  const aliceId = sessions.find((s) => s.nativeId === 'alice-s')!.id;
  const aliceOwnId = sessions.find((s) => s.nativeId === 'alice-own-s')!.id;

  // Seed MattersStore before booting server (including P1-2 cross-tenant Matter isolation cases)
  const mattersStore = new MattersStore(dir);
  const matter = mattersStore.createMatter({
    title: 'Track 59 Core',
    summary: `<b>Core</b> projection layer ${'s'.repeat(180)}`,
  });
  mattersStore.assignSession(matter.id, { sessionId: leadId, role: 'coordinator' });
  mattersStore.assignSession(matter.id, { sessionId: childId, role: 'member' });
  const delegation = mattersStore.createDelegation({
    matterId: matter.id,
    supervisorSessionId: leadId,
    childSessionId: childId,
    goal: `Implement <capability> projections ${'g'.repeat(150)}`,
  });
  mattersStore.updateDelegation(delegation.id, { status: 'needs-human' });

  // Admin-private parent + child Matter bound to Alice's visible session (must NEVER leak to Alice!)
  const adminPrivateMatter = mattersStore.createMatter({
    parentId: matter.id,
    title: 'Admin Secret Initiative',
    summary: 'CONFIDENTIAL_ADMIN_SUMMARY',
  });
  mattersStore.assignSession(adminPrivateMatter.id, { sessionId: aliceId, role: 'member' });
  const secretDelegation = mattersStore.createDelegation({
    matterId: adminPrivateMatter.id,
    supervisorSessionId: leadId,
    childSessionId: aliceId,
    goal: 'CONFIDENTIAL_ADMIN_GOAL',
  });
  mattersStore.updateDelegation(secretDelegation.id, { status: 'reviewing' });

  // Alice-owned Matter nested under admin-private parent Matter (ancestor ID must be hidden from Alice!)
  const aliceMatter = mattersStore.createMatter({
    parentId: matter.id,
    title: 'Alice Workspace',
    summary: 'Alice own group summary',
    ownerId: 'alice',
  });
  mattersStore.assignSession(aliceMatter.id, { sessionId: aliceOwnId, role: 'coordinator' });
  mattersStore.close();

  // Seed UsageStore (shared SQLite DB at <stateDir>/usage.sqlite) before booting server
  const nowMs = Date.now();
  const usageStore = new UsageStore(dir);
  usageStore.upsertCalls([
    {
      callKey: 'call-lead-today',
      tsMs: nowMs - 60_000,
      runtime: 'codex',
      channelId: 'direct:codex',
      channelKind: 'direct',
      rawModel: 'gpt-5-codex',
      canonicalModel: 'gpt-5-codex',
      deviceId: 'local-dev',
      sessionId: leadId,
      projectKey: workDir,
      inputTokens: 800,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: null,
      reasoningTokens: null,
      totalTokens: 1000,
      accuracy: 'exact',
      sourceKind: 'test',
    },
    {
      callKey: 'call-alice-today',
      tsMs: nowMs - 30_000,
      runtime: 'claude',
      channelId: 'direct:claude',
      channelKind: 'direct',
      rawModel: 'claude-sonnet',
      canonicalModel: 'claude-sonnet',
      deviceId: 'local-dev',
      sessionId: aliceId,
      projectKey: workDir,
      inputTokens: 300,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: null,
      reasoningTokens: null,
      totalTokens: 400,
      accuracy: 'exact',
      sourceKind: 'test',
    },
    {
      callKey: 'call-lead-3d-ago',
      tsMs: nowMs - 3 * 24 * 60 * 60 * 1000,
      runtime: 'codex',
      channelId: 'direct:codex',
      channelKind: 'direct',
      rawModel: 'gpt-5-codex',
      canonicalModel: 'gpt-5-codex',
      deviceId: 'local-dev',
      sessionId: leadId,
      projectKey: workDir,
      inputTokens: 1500,
      outputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: null,
      reasoningTokens: null,
      totalTokens: 2000,
      accuracy: 'exact',
      sourceKind: 'test',
    },
  ]);
  usageStore.close();

  const users: Record<string, PluginPrincipal> = {
    alice: { id: 'alice', role: 'user' },
  };
  const visibleByUser: Record<string, ReadonlySet<string>> = {
    alice: new Set([aliceId, aliceOwnId]),
  };

  const journal = new SendJournal(dir);
  for (const id of [aliceId, aliceOwnId]) {
    journal.setSessionIsolation(id, { delegatedOwnerId: 'alice' });
    journal.lockSessionPermissionMode(id, 'read-only');
  }
  const events = new EventStore(dir);
  const app = buildServer({
    service,
    journal,
    events,
    plugins: [
      createMattersPlugin(),
      createCronPlugin(),
      createUsagePlugin({
        disableStartupScan: true,
        pollIntervalMs: 0,
        remoteSyncIntervalMs: 0,
      }),
    ],
    policy: makePolicy(users, visibleByUser),
  });
  t.after(async () => {
    await app.close();
    events.close();
    journal.close();
  });
  await app.ready();

  const authAdmin = { authorization: `Bearer ${journal.token}` };

  // 1) Matters topology provider populates all 4 new fields
  const topoRes = await app.inject({
    method: 'GET',
    url: '/api/sessions/topology',
    headers: authAdmin,
  });
  assert.equal(topoRes.statusCode, 200);
  const topoItems = topoRes.json().items as Record<string, SessionTopologyInfo>;
  assert.equal(topoItems[leadId]?.role, 'lead');
  assert.ok(
    topoItems[leadId]?.groupSummary &&
      topoItems[leadId]!.groupSummary!.includes('Core') &&
      !/[<>]/.test(topoItems[leadId]!.groupSummary!) &&
      topoItems[leadId]!.groupSummary!.length <= SESSION_TOPOLOGY_GROUP_SUMMARY_MAX_LENGTH,
  );
  assert.equal(topoItems[childId]?.role, 'managed_child');
  assert.equal(topoItems[childId]?.parentSessionId, leadId);
  assert.equal(topoItems[childId]?.delegationStatus, 'needs_human');
  assert.ok(
    topoItems[childId]?.goalSummary &&
      topoItems[childId]!.goalSummary!.includes('Implement') &&
      !/[<>]/.test(topoItems[childId]!.goalSummary!) &&
      topoItems[childId]!.goalSummary!.length <= SESSION_TOPOLOGY_GOAL_SUMMARY_MAX_LENGTH,
  );
  assert.deepEqual(topoItems[aliceOwnId]?.ancestorGroupIds, [matter.id]);

  // P1-2: Alice must NEVER see admin-private Matter metadata even when bound to Alice's visible session,
  // and unauthorized ancestor Matter IDs must be stripped from Alice's own Matter.
  const aliceOfficialTopoRes = await app.inject({
    method: 'GET',
    url: '/api/sessions/topology',
    headers: { 'x-test-user': 'alice' },
  });
  assert.equal(aliceOfficialTopoRes.statusCode, 200);
  assert.ok(!aliceOfficialTopoRes.body.includes('Admin Secret Initiative'));
  assert.ok(!aliceOfficialTopoRes.body.includes('CONFIDENTIAL_ADMIN_SUMMARY'));
  assert.ok(!aliceOfficialTopoRes.body.includes('CONFIDENTIAL_ADMIN_GOAL'));
  const aliceOfficialTopo = aliceOfficialTopoRes.json().items as Record<
    string,
    SessionTopologyInfo
  >;
  assert.equal(aliceOfficialTopo[aliceId], undefined);
  assert.equal(aliceOfficialTopo[aliceOwnId]?.groupId, aliceMatter.id);
  assert.equal(aliceOfficialTopo[aliceOwnId]?.groupTitle, 'Alice Workspace');
  assert.equal(aliceOfficialTopo[aliceOwnId]?.ancestorGroupIds, undefined);

  // 2) Cron schedule provider: create admin & alice jobs with secret prompt -> NEVER leaked
  const createAdminJob = await app.inject({
    method: 'POST',
    url: '/api/plugins/cron/jobs',
    headers: { ...authAdmin, 'content-type': 'application/json' },
    payload: JSON.stringify({
      name: 'Admin Digest',
      kind: 'cron',
      cron: '0 9 * * *',
      targetMode: 'existing-session',
      sessionId: leadId,
      prompt: 'TOP_SECRET_PROMPT_DO_NOT_LEAK_sk-1234567890',
    }),
  });
  assert.equal(createAdminJob.statusCode, 201);

  const createAliceJob = await app.inject({
    method: 'POST',
    url: '/api/plugins/cron/jobs',
    headers: { 'x-test-user': 'alice', 'content-type': 'application/json' },
    payload: JSON.stringify({
      name: 'Alice Standup',
      kind: 'cron',
      cron: '30 9 * * *',
      targetMode: 'existing-session',
      sessionId: aliceId,
      prompt: 'ALICE_PRIVATE_PROMPT_SECRET',
    }),
  });
  assert.equal(createAliceJob.statusCode, 201);

  const adminSchedRes = await app.inject({
    method: 'GET',
    url: '/api/capabilities/schedules',
    headers: authAdmin,
  });
  assert.equal(adminSchedRes.statusCode, 200);
  const adminSchedBody = adminSchedRes.body;
  assert.ok(!adminSchedBody.includes('TOP_SECRET_PROMPT'));
  assert.ok(!adminSchedBody.includes('ALICE_PRIVATE_PROMPT'));
  const adminSched = adminSchedRes.json() as ScheduleOverviewResponse;
  assert.equal(adminSched.available, true);
  assert.equal(adminSched.hasProvider, true);
  assert.equal(adminSched.providerCount, 1);
  assert.equal(adminSched.items.length, 2);

  // Alice only sees Alice's cron job
  const aliceSchedRes = await app.inject({
    method: 'GET',
    url: '/api/capabilities/schedules',
    headers: { 'x-test-user': 'alice' },
  });
  assert.equal(aliceSchedRes.statusCode, 200);
  const aliceSched = aliceSchedRes.json() as ScheduleOverviewResponse;
  assert.equal(aliceSched.items.length, 1);
  assert.equal(aliceSched.items[0]?.name, 'Alice Standup');
  assert.equal(aliceSched.items[0]?.targetSessionId, aliceId);
  assert.ok(!aliceSchedRes.body.includes('ALICE_PRIVATE_PROMPT'));

  // 3) Usage provider: reuses shared store, returns today + trailing7dTokens + byAgent, respects user isolation
  const adminUsageRes = await app.inject({
    method: 'GET',
    url: '/api/capabilities/usage',
    headers: authAdmin,
  });
  assert.equal(adminUsageRes.statusCode, 200);
  const adminUsage = adminUsageRes.json() as UsageOverviewResponse;
  assert.equal(adminUsage.available, true);
  assert.equal(adminUsage.hasProvider, true);
  assert.equal(adminUsage.providerCount, 1);
  assert.equal(adminUsage.today?.totalTokens, 1400);
  assert.equal(adminUsage.today?.inputTokens, 1100);
  assert.equal(adminUsage.today?.outputTokens, 300);
  assert.equal(adminUsage.today?.activeSessions, 2);
  assert.equal(adminUsage.today?.completedTurns, 2);
  assert.equal(adminUsage.trailing7dTokens, 3400);
  assert.deepEqual(adminUsage.byAgent, [
    { agent: 'codex', totalTokens: 1000, turns: 1 },
    { agent: 'claude', totalTokens: 400, turns: 1 },
  ]);

  // Alice only sees Alice's usage (400 tokens today, 400 trailing 7d, claude only)
  const aliceUsageRes = await app.inject({
    method: 'GET',
    url: '/api/capabilities/usage',
    headers: { 'x-test-user': 'alice' },
  });
  assert.equal(aliceUsageRes.statusCode, 200);
  const aliceUsage = aliceUsageRes.json() as UsageOverviewResponse;
  assert.equal(aliceUsage.available, true);
  assert.equal(aliceUsage.hasProvider, true);
  assert.equal(aliceUsage.today?.totalTokens, 400);
  assert.equal(aliceUsage.trailing7dTokens, 400);
  assert.deepEqual(aliceUsage.byAgent, [{ agent: 'claude', totalTokens: 400, turns: 1 }]);

  // Channels still has no provider registered -> exact hasProvider: false
  const channelsRes = await app.inject({
    method: 'GET',
    url: '/api/capabilities/channels',
    headers: authAdmin,
  });
  assert.equal(channelsRes.statusCode, 200);
  assert.deepEqual(channelsRes.json() as ChannelOverviewResponse, {
    available: false,
    hasProvider: false,
    providerCount: 0,
    items: [],
  });

  // Overview dynamically reflects registered official plugins & their capabilities without hardcoding
  const officialOverviewRes = await app.inject({
    method: 'GET',
    url: '/api/capabilities/overview',
    headers: authAdmin,
  });
  assert.equal(officialOverviewRes.statusCode, 200);
  const officialOverview = officialOverviewRes.json() as CapabilityOverviewResponse;
  assert.equal(officialOverview.capabilities.topology.hasProvider, true);
  assert.equal(officialOverview.capabilities.schedules.hasProvider, true);
  assert.equal(officialOverview.capabilities.usage.hasProvider, true);
  assert.equal(officialOverview.capabilities.channels.hasProvider, false);
  assert.equal(officialOverview.capabilities.summaries.hasProvider, false);
  const byId = new Map(officialOverview.extensions.map((ext) => [ext.id, ext]));
  assert.ok(byId.get('matters')?.providedCapabilities.includes('topology'));
  assert.ok(byId.get('cron')?.providedCapabilities.includes('schedules'));
  assert.ok(byId.get('usage')?.providedCapabilities.includes('usage'));
});

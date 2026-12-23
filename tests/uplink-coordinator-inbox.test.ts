import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  PierError,
  type Adapter,
  type AutoUpdateStatus,
  type NativeSession,
  type PermissionMode,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import type { AutoUpdateScheduler } from '../apps/daemon/src/auto-update-scheduler.ts';
import { createCoreCliProgram } from '../apps/daemon/src/cli-program.ts';
import { configuration } from '../apps/daemon/src/config.ts';
import { DeviceHub, remoteSession } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  MAX_UPLINK_ALLOWED_SESSION_IDS,
  UplinkPolicyGuard,
  normalizeUplinkPolicy,
  parseStoredUplinkPolicy,
} from '../apps/daemon/src/uplink-policy.ts';

async function until(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(35);
  }
  throw new Error('Timeout waiting for: ' + label);
}

class CoordinatorInboxMockAdapter implements Adapter {
  readonly agent = 'codex';
  readonly label = 'Codex';
  readonly supportsPierMcp = true;
  readonly supportsDisallowedTools: boolean;
  readonly sessions = new Map<string, NativeSession>();
  readonly sentLog: Array<{ nativeId: string; text: string; settings?: ReplySettings }> = [];
  readonly modes: PermissionMode[] = [
    { id: 'read-only', label: 'Read Only', description: 'Inspect only' },
    { id: 'ask', label: 'Ask', description: 'Prompt before writes', isDefault: true },
  ];

  constructor(supportsDisallowedTools = true) {
    this.supportsDisallowedTools = supportsDisallowedTools;
  }

  seed(nativeId: string, cwd: string, title: string) {
    this.sessions.set(nativeId, {
      nativeId,
      title,
      cwd,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    });
  }

  async list() {
    return [...this.sessions.values()];
  }

  async lookup(nativeId: string) {
    const session = this.sessions.get(nativeId);
    if (!session) throw new PierError('session_not_found', '会话不存在。', 404);
    return session;
  }

  async read(nativeId: string) {
    const session = await this.lookup(nativeId);
    const now = session.updatedAt;
    return {
      session,
      messages: [
        { id: 'u1', turnId: 't1', role: 'user' as const, text: session.title, at: now },
        { id: 'a1', turnId: 't1', role: 'assistant' as const, text: `Reply ${nativeId}`, at: now },
      ],
      turns: [{ id: 't1', status: 'completed' as const }],
      access: { mode: 'reply' as const },
      interruptibleTurnId: 'turn-live-1',
    };
  }

  async permissionModes() {
    return this.modes;
  }

  async create(cwd: string, text: string) {
    const nativeId = `created-${randomUUID().slice(0, 8)}`;
    this.seed(nativeId, cwd, text || 'Created');
    return { nativeId, turnId: 't-create' };
  }

  async send(nativeId: string, text: string, _images?: unknown, settings?: ReplySettings) {
    await this.lookup(nativeId);
    this.sentLog.push({ nativeId, text, settings });
    return { nativeId, turnId: 't-send' };
  }

  async fork(nativeId: string) {
    const source = await this.lookup(nativeId);
    const target = `fork-${randomUUID().slice(0, 8)}`;
    this.seed(target, source.cwd, `Fork of ${source.title}`);
    return { nativeId: target, turnId: 't-fork' };
  }

  async interrupt() {}
  async inspectApprovals() {
    return [];
  }
  async decideApproval() {}
}

function makeFakeAutoUpdateScheduler(): AutoUpdateScheduler {
  const status: AutoUpdateStatus = {
    enabled: false,
    mode: 'countdown',
    checkIntervalMin: 60,
    idleGraceSec: 120,
    countdownSec: 60,
    includeExtensions: false,
    lastCheckedAt: null,
    lastKnownLatest: '9.9.9',
    pendingExtensions: [],
    phase: 'update_available',
    scheduledApplyAt: null,
    snoozedUntil: null,
    lastAttemptAt: null,
    lastUpgradedAt: null,
    lastUpgradedVersion: null,
    lastConsumedUpgradeKey: null,
    lastError: null,
    pausedUntil: null,
    skippedVersions: [],
    currentVersion: '0.16.15',
    eligible: true,
    ineligibleReason: null,
    ineligibleMessage: null,
    canSelfRestart: true,
    hasUpdate: true,
    expectedReturnSec: 15,
  };
  return {
    start() {},
    stop() {},
    close() {},
    notifyActivity() {},
    notifyMaintenancePhase() {},
    getStatus: async () => status,
    checkNow: async () => status,
    deferUpdate: async () => status,
    prepareApply: async () => ({ applied: false, reason: 'up_to_date', status }),
    isUpdatingForRestart: () => false,
    isRestartFreezeActive: () => false,
  } as unknown as AutoUpdateScheduler;
}

const probeNodePlugin: PierPlugin = {
  protocolVersion: 1,
  id: 'echo-inbox-probe',
  name: 'Echo Inbox Probe',
  version: '1.0.0',
  node(host) {
    host.registerMethod('ping', async () => ({ pong: true }));
  },
};

test('UplinkPolicyGuard unit: coordinator_inbox fail-closed allowlist, max 64 validation, and disallowedTools union', () => {
  const validS1 = 'codex.0123456789abcdef01234567.s1';
  const validS2 = 'codex.0123456789abcdef01234567.s2';
  // 1. Fail-closed when coordinator_inbox has empty allowedSessionIds
  const emptyInbox = new UplinkPolicyGuard({
    access: 'coordinator_inbox',
    allowPlugins: true,
    allowAutoUpdate: true,
  });
  assert.equal(emptyInbox.allowsOutboundSession({ id: validS1, cwd: '/tmp/a' }), false);
  assert.equal(emptyInbox.allowsPlugins(), false);
  assert.equal(emptyInbox.allowsAutoUpdate(), false);
  assert.throws(
    () => emptyInbox.assertSessionIdAllowed(validS1),
    (e: unknown) => e instanceof PierError && e.code === 'uplink_policy_denied' && e.status === 403,
  );

  // 2. Operation matrix for coordinator_inbox
  assert.doesNotThrow(() => emptyInbox.assertSessionAccess('read'));
  assert.doesNotThrow(() => emptyInbox.assertSessionAccess('send'));
  for (const op of ['fork', 'create', 'interrupt', 'resolve', 'write'] as const) {
    assert.throws(
      () => emptyInbox.assertSessionAccess(op),
      (e: unknown) =>
        e instanceof PierError && e.code === 'uplink_policy_denied' && e.status === 403,
    );
  }

  // 3. Dedupe + validation + max 64 limit
  const normalized = normalizeUplinkPolicy({
    access: 'coordinator_inbox',
    allowedSessionIds: [` ${validS1} `, validS1, validS2],
    disallowedTools: ['Bash', 'Bash', 'Write'],
  });
  assert.deepEqual(normalized.allowedSessionIds, [validS1, validS2]);
  assert.deepEqual(normalized.disallowedTools, ['Bash', 'Write']);

  // Reject federated/invalid session ID in allowlist
  assert.throws(
    () =>
      normalizeUplinkPolicy({
        access: 'coordinator_inbox',
        allowedSessionIds: [`device.11111111-1111-4111-8111-111111111111.${validS1}`],
      }),
    (e: unknown) => e instanceof PierError && e.code === 'invalid_uplink_policy',
  );

  // Reject > 64 allowlist items
  const tooMany = Array.from(
    { length: MAX_UPLINK_ALLOWED_SESSION_IDS + 1 },
    (_, i) => `codex.0123456789abcdef01234567.s${i}`,
  );
  assert.throws(
    () => normalizeUplinkPolicy({ access: 'coordinator_inbox', allowedSessionIds: tooMany }),
    (e: unknown) => e instanceof PierError && e.code === 'invalid_uplink_policy',
  );

  // 4. disallowedTools union only injected when policy has non-empty disallowedTools
  const noToolsGuard = new UplinkPolicyGuard({
    access: 'coordinator_inbox',
    allowedSessionIds: [validS1],
  });
  assert.equal(noToolsGuard.applyDisallowedTools(undefined), undefined);
  assert.deepEqual(noToolsGuard.applyDisallowedTools({ model: 'm1' }), { model: 'm1' });

  const withToolsGuard = new UplinkPolicyGuard(normalized);
  assert.deepEqual(
    withToolsGuard.applyDisallowedTools({ model: 'm1', disallowedTools: ['Edit', 'Bash'] }),
    { model: 'm1', disallowedTools: ['Edit', 'Bash', 'Write'] },
  );
});

test('parseStoredUplinkPolicy fails closed to catalog_only on null, array, primitive, empty object, unknown access, and corrupt JSON', () => {
  const failClosed = {
    access: 'catalog_only',
    allowAutoUpdate: false,
    allowPlugins: false,
  };
  for (const raw of [
    'null',
    '[]',
    '42',
    '"full"',
    '{}',
    '{"access":"unknown_level","allowPlugins":true}',
    '{not-valid-json',
  ]) {
    assert.deepEqual(
      parseStoredUplinkPolicy(raw),
      failClosed,
      `Expected fail-closed catalog_only for stored policy: ${raw}`,
    );
  }
  const valid = parseStoredUplinkPolicy(
    JSON.stringify({
      access: 'coordinator_inbox',
      allowedSessionIds: ['codex.0123456789abcdef01234567.s1'],
      disallowedTools: ['Bash'],
    }),
  );
  assert.equal(valid.access, 'coordinator_inbox');
  assert.deepEqual(valid.allowedSessionIds, ['codex.0123456789abcdef01234567.s1']);
  assert.deepEqual(valid.disallowedTools, ['Bash']);
});

test(
  'Uplink coordinator_inbox E2E: allowlist-only outbound, read/send allowed with disallowedTools union, unauthorized RPCs denied, instant revoke vanishes from central Hub, CLI policy alias',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-uplink-coord-inbox-'));
    const wsDir = join(root, 'workspace');
    mkdirSync(wsDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    // 1. Central Hub
    const centralDir = join(root, 'central');
    const centralJournal = new SendJournal(centralDir);
    const centralDevices = new DevicesStore(centralDir, 'Central Hub');
    const centralHub = new DeviceHub(centralDevices);
    const centralService = new FederatedService([], () => true, centralHub, centralJournal);
    const centralServer = buildServer({
      service: centralService,
      journal: centralJournal,
      hub: centralHub,
      providers: new ProviderStore(centralDir, {}),
    });
    const centralUrl = await centralServer.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => centralServer.close());
    const centralClient = new PierClient({ baseUrl: centralUrl, token: centralJournal.token });

    // 2. Personal Local Hub with 3 sessions: inbox coordinator + internal child + draft
    const localDir = join(root, 'local');
    const localJournal = new SendJournal(localDir);
    const localDevices = new DevicesStore(localDir, 'Personal Hub');
    const localHub = new DeviceHub(localDevices);
    const localAdapter = new CoordinatorInboxMockAdapter(true);
    localAdapter.seed('sess-inbox', wsDir, 'External Coordinator');
    localAdapter.seed('sess-internal', wsDir, 'Private Internal Child');
    localAdapter.seed('sess-draft', wsDir, 'Local Draft');
    const localService = new FederatedService(
      [{ adapter: localAdapter, source: 'local-src' }],
      () => true,
      localHub,
      localJournal,
    );
    const localServer = buildServer({
      service: localService,
      journal: localJournal,
      hub: localHub,
      providers: new ProviderStore(localDir, {}),
      autoUpdateScheduler: makeFakeAutoUpdateScheduler(),
      plugins: [probeNodePlugin],
    });
    const localUrl = await localServer.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => localServer.close());
    const localClient = new PierClient({ baseUrl: localUrl, token: localJournal.token });

    const localCatalog = (await localClient.list()).sessions;
    const inboxLocalId = localCatalog.find((s) => s.nativeId === 'sess-inbox')!.id;
    const internalLocalId = localCatalog.find((s) => s.nativeId === 'sess-internal')!.id;

    // Pair via CLI `pier uplink add --access coordinator_inbox --allow-session ... --disallow-tool ...`
    const pairCode = await centralClient.createDevicePairCode({ origin: centralUrl });
    const cliOutputs: unknown[] = [];
    const cli = createCoreCliProgram({
      config: configuration({ state: localDir, baseUrl: localUrl }),
      client: () => localClient,
      output: (value) => cliOutputs.push(value),
    });
    await cli.parseAsync([
      'node',
      'pier',
      'uplink',
      'add',
      '--hub',
      centralUrl,
      '--pair',
      pairCode.code,
      '--name',
      'Team Hub Inbox',
      '--access',
      'coordinator_inbox',
      '--allow-session',
      inboxLocalId,
      '--disallow-tool',
      'Bash',
      '--allow-auto-update',
      '--allow-plugins',
    ]);
    const added = cliOutputs.at(-1) as { id: string; deviceId: string; policy: { access: string } };
    assert.equal(added.policy.access, 'coordinator_inbox');
    const uplinkId = added.id;
    const uplinkDeviceId = added.deviceId;

    await until(() => centralHub.online(uplinkDeviceId), 'uplink connected');
    await until(
      async () => (await centralClient.list()).sessions.length === 1,
      'central Hub sees only allowlisted session',
    );

    const centralSessions = (await centralClient.list()).sessions;
    assert.deepEqual(
      centralSessions.map((s) => s.id),
      [remoteSession(uplinkDeviceId, inboxLocalId)],
      'Only the allowlisted coordinator session may leave the device',
    );

    const remoteInboxId = remoteSession(uplinkDeviceId, inboxLocalId);
    const remoteInternalId = remoteSession(uplinkDeviceId, internalLocalId);

    // Allowed: read & send on allowlisted session with disallowedTools union
    const detail = await centralClient.read(remoteInboxId);
    assert.equal(detail.session.id, remoteInboxId);

    await centralClient.send(remoteInboxId, 'Cross-team question', randomUUID(), {
      settings: { disallowedTools: ['Write'] },
    });
    assert.equal(localAdapter.sentLog.length, 1);
    assert.equal(localAdapter.sentLog[0]!.nativeId, 'sess-inbox');
    assert.deepEqual(localAdapter.sentLog[0]!.settings?.disallowedTools, ['Write', 'Bash']);

    // Denied: read & send on non-allowlisted session -> 403 uplink_policy_denied
    await assert.rejects(
      () => centralClient.read(remoteInternalId),
      (e: unknown) =>
        e instanceof PierClientError && e.status === 403 && e.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralClient.send(remoteInternalId, 'Unauthorized', randomUUID()),
      (e: unknown) =>
        e instanceof PierClientError && e.status === 403 && e.code === 'uplink_policy_denied',
    );

    // Denied: fork, create, interrupt, resolve, plugin RPC, auto-update RPC -> 403 uplink_policy_denied
    await assert.rejects(
      () =>
        centralClient.fork(remoteInboxId, randomUUID(), {
          text: 'Try fork',
        }),
      (e: unknown) =>
        e instanceof PierClientError && e.status === 403 && e.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () =>
        centralClient.createWorkspaceSession({
          deviceId: uplinkDeviceId,
          agent: 'codex',
          cwd: wsDir,
          text: 'Try create',
          requestId: randomUUID(),
        }),
      (e: unknown) =>
        e instanceof PierClientError && e.status === 403 && e.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralClient.interrupt(remoteInboxId, 'turn-live-1', randomUUID()),
      (e: unknown) =>
        e instanceof PierClientError && e.status === 403 && e.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () =>
        centralHub.call(uplinkDeviceId, 'session.resolve', {
          agent: 'codex',
          nativeId: 'sess-inbox',
        }),
      (e: unknown) =>
        e instanceof PierError && e.status === 403 && e.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () =>
        centralHub.call(uplinkDeviceId, 'plugin.call', {
          pluginId: 'echo-inbox-probe',
          callerPluginId: 'echo-inbox-probe',
          method: 'ping',
        }),
      (e: unknown) =>
        e instanceof PierError && e.status === 403 && e.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralHub.call(uplinkDeviceId, 'autoUpdate.status', {}),
      (e: unknown) =>
        e instanceof PierError && e.status === 403 && e.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralHub.call(uplinkDeviceId, 'autoUpdate.check', {}),
      (e: unknown) =>
        e instanceof PierError && e.status === 403 && e.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralHub.call(uplinkDeviceId, 'autoUpdate.apply', { force: true }),
      (e: unknown) =>
        e instanceof PierError && e.status === 403 && e.code === 'uplink_policy_denied',
    );

    // One-click revoke via CLI alias `pier uplink policy <id> --clear-allowed-sessions`:
    // immediately blocks inbound AND pushes filtered catalog so central Hub removes the session.
    await cli.parseAsync([
      'node',
      'pier',
      'uplink',
      'policy',
      uplinkId,
      '--clear-allowed-sessions',
    ]);

    const afterRevoke = (await centralClient.list()).sessions;
    assert.equal(afterRevoke.length, 0, 'Revoked session must immediately vanish from central Hub');

    await assert.rejects(
      () => centralClient.read(remoteInboxId),
      (e: unknown) =>
        e instanceof PierClientError && e.status === 403 && e.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralClient.send(remoteInboxId, 'After revoke', randomUUID()),
      (e: unknown) =>
        e instanceof PierClientError && e.status === 403 && e.code === 'uplink_policy_denied',
    );

    // Re-allow with empty disallowedTools so runtimes without disallowedTools remain unaffected
    await localClient.updateUplink(uplinkId, {
      policy: {
        allowedSessionIds: [inboxLocalId],
        disallowedTools: [],
      },
    });
    await until(
      async () => (await centralClient.list()).sessions.length === 1,
      're-allowed session reappears',
    );
    await centralClient.send(remoteInboxId, 'No policy disallowedTools', randomUUID());
    assert.equal(localAdapter.sentLog.length, 2);
    assert.equal(localAdapter.sentLog[1]!.settings?.disallowedTools, undefined);
  },
);

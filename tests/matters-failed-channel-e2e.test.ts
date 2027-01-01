import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type {
  Adapter,
  NativeChange,
  NativeSession,
  ReplySettings,
  SessionTurnFailure,
} from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { createHubStorage, createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import {
  classifyFailureDisposal,
  formatCallbackActionLine,
  formatCallbackFailureAlerts,
  resolveActiveChildFailure,
} from '../plugins/matters/src/failure-format.ts';
import {
  formatMatterCallbackEnvelope,
  formatMatterEnvelope,
  type MatterCallbackEventItem,
} from '../plugins/matters/src/model.ts';
import { COORDINATOR_WORKFLOW } from '../plugins/matters/src/prompts.ts';
import { matterDispatchTool } from '../plugins/matters/src/tools-dispatch.ts';
import { formatMemberAnomalyBatchEnvelope } from '../plugins/matters/src/member-anomaly-format.ts';

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('timed out waiting for matters condition');
}

async function startMattersHub(
  dir: string,
  t: TestContext,
  opts?: {
    initialSessions?: Map<string, NativeSession>;
    initialFailures?: Map<string, SessionTurnFailure>;
    initialProviders?: Map<string, string>;
    initialModels?: Map<string, string>;
  },
) {
  const sessions =
    opts?.initialSessions ??
    new Map<string, NativeSession>([
      [
        'coord',
        {
          nativeId: 'coord',
          title: 'Lead Coordinator',
          cwd: dir,
          updatedAt: '2026-12-30T00:00:00.000Z',
          activity: { state: 'idle' },
        },
      ],
      [
        'child-removed',
        {
          nativeId: 'child-removed',
          title: 'Worker Removed Proxy',
          cwd: dir,
          updatedAt: '2026-12-30T00:00:01.000Z',
          activity: { state: 'running', since: '2026-12-30T00:00:01.000Z' },
        },
      ],
      [
        'child-incompat',
        {
          nativeId: 'child-incompat',
          title: 'Worker Model Incompatible',
          cwd: dir,
          updatedAt: '2026-12-30T00:00:02.000Z',
          activity: { state: 'running', since: '2026-12-30T00:00:02.000Z' },
        },
      ],
      [
        'child-healthy',
        {
          nativeId: 'child-healthy',
          title: 'Worker Healthy',
          cwd: dir,
          updatedAt: '2026-12-30T00:00:03.000Z',
          activity: { state: 'running', since: '2026-12-30T00:00:03.000Z' },
        },
      ],
    ]);
  const failures = opts?.initialFailures ?? new Map<string, SessionTurnFailure>();
  const providers = opts?.initialProviders ?? new Map<string, string>([['coord', 'proxy-a']]);
  const models = opts?.initialModels ?? new Map<string, string>([['coord', 'model-a']]);
  const writes: Array<{ target: string; text: string }> = [];
  const creates: Array<{ nativeId: string; text: string; settings?: ReplySettings }> = [];
  let notify: ((change: NativeChange) => void) | undefined;

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    sessionProvider: (id) => providers.get(id),
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      const s = sessions.get(id);
      if (!s) throw new Error(`missing session ${id}`);
      return s;
    },
    async read(id) {
      const s = sessions.get(id);
      if (!s) throw new Error(`missing session ${id}`);
      const fail = failures.get(id);
      const model = models.get(id);
      return {
        session: { ...s, ...(fail && { lastFailure: fail }) },
        access: { mode: 'reply' },
        messages: [
          {
            id: `msg-${id}`,
            role: 'assistant',
            text: fail ? 'turn failed' : 'completed cleanly',
          },
        ],
        ...(fail && { lastFailure: fail }),
        ...(model && { replySelection: { model } }),
      };
    },
    async create(cwd, text, _images, settings) {
      const nativeId = `dispatched-${creates.length + 1}`;
      creates.push({ nativeId, text, settings });
      sessions.set(nativeId, {
        nativeId,
        title: nativeId,
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'running', since: new Date().toISOString() },
      });
      if (settings?.provider) providers.set(nativeId, settings.provider);
      if (settings?.model) models.set(nativeId, settings.model);
      return { nativeId, turnId: `t-${nativeId}` };
    },
    async send(nativeId, text) {
      writes.push({ target: nativeId, text });
      return { nativeId, turnId: `w-${writes.length}` };
    },
    async observe(listener) {
      notify = listener;
      return () => {
        notify = undefined;
      };
    },
  };

  let woken = barrier();
  const matters = createMattersPlugin({ coalesceMs: 15 });
  const plugin: PierPlugin = {
    ...matters,
    server(host) {
      return matters.server!({
        ...host,
        log(level, name, fields) {
          if (name === 'pier.matters.supervisor_woken') {
            woken.resolve();
            woken = barrier();
          }
          host.log(level, name, fields);
        },
      });
    },
  };

  const storage = createHubStorage({ stateDir: dir, name: 'matters-failed-channel-test', env: {} });
  const hub = await createPierHub({
    stateDir: dir,
    name: 'matters-failed-channel-test',
    env: {},
    storage,
    bindings: [{ adapter, source: dir }],
    plugins: [plugin],
  });
  hub.providers.registerExtension('matters-e2e-providers', {
    providers: [
      {
        id: 'proxy-a',
        label: 'Proxy A',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19901/v1',
        listModels: async () => [{ id: 'model-a', name: 'Model A' }],
      },
    ],
  });
  t.after(() => hub.close());
  const baseUrl = await hub.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: hub.masterToken });
  const api = new MattersClient(client);
  const tool = (name: string, input: Record<string, unknown>) =>
    client.callPluginAgentTool(name, input, 'read-write');

  return {
    hub,
    client,
    api,
    tool,
    sessions,
    failures,
    providers,
    models,
    writes,
    creates,
    emit(change: NativeChange) {
      assert.ok(notify, 'observer should be registered');
      notify(change);
    },
    nextWake() {
      return woken.promise;
    },
  };
}

test('C01-C04 & C09: real SQLite Matters plugin wakes supervisor with channel-switch guidance, supports contextRefs handoff + healthy channel inheritance, and survives restart + recovery', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-failed-channel-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fx = await startMattersHub(dir, t);
  const listed = await fx.client.list();
  const byNative = (nativeId: string) => {
    const found = listed.sessions.find((s) => s.nativeId === nativeId);
    assert.ok(found, `session ${nativeId} should exist`);
    return found.id;
  };
  const coordId = byNative('coord');
  const removedId = byNative('child-removed');
  const incompatId = byNative('child-incompat');
  const healthyId = byNative('child-healthy');

  const matter = await fx.api.createMatter({ title: 'Channel Recovery Matter' });
  await fx.tool('matter_assign', { matterId: matter.id, sessionId: coordId, role: 'coordinator' });
  await fx.tool('matter_assign', { matterId: matter.id, sessionId: removedId, role: 'member' });
  await fx.tool('matter_assign', { matterId: matter.id, sessionId: incompatId, role: 'member' });
  await fx.tool('matter_assign', { matterId: matter.id, sessionId: healthyId, role: 'member' });

  // Record prior progress note on child-removed so contextRefs.sessionIds can carry it forward (C03)
  await fx.tool('matter_session_note', {
    sessionId: removedId,
    summary: 'Completed root cause analysis in step 1; remaining work is writing regression test.',
  });

  await fx.tool('matter_delegate', {
    matterId: matter.id,
    supervisorSessionId: coordId,
    childSessionId: removedId,
    goal: 'Fix issue via old proxy',
  });
  await fx.tool('matter_delegate', {
    matterId: matter.id,
    supervisorSessionId: coordId,
    childSessionId: incompatId,
    goal: 'Run check with incompatible model',
  });
  await fx.tool('matter_delegate', {
    matterId: matter.id,
    supervisorSessionId: coordId,
    childSessionId: healthyId,
    goal: 'Healthy verification task',
  });
  const initialDelegations = await fx.api.listDelegations({ matterId: matter.id });
  const dRemoved = initialDelegations.find((d) => d.childSessionId === removedId)!;
  assert.ok(dRemoved);

  // C01: Removed proxy channel failure
  const removedFailure: SessionTurnFailure = {
    kind: 'unknown',
    code: 'provider_not_found',
    detail: 'Provider proxy-old has been removed',
    retryable: false,
  };
  fx.failures.set('child-removed', removedFailure);
  fx.sessions.get('child-removed')!.activity = { state: 'failed' };
  fx.emit({
    scope: 'messages',
    nativeId: 'child-removed',
    transition: {
      type: 'turn.failed',
      turnId: 'turn-removed-fail',
    },
  });

  await waitFor(() => fx.writes.some((w) => w.target === 'coord' && w.text.includes(removedId)));
  const removedWake = fx.writes.find((w) => w.target === 'coord' && w.text.includes(removedId))!;
  assert.match(removedWake.text, /code=provider_not_found/);
  assert.match(removedWake.text, /通道\/额度失败勿续发 session_send/);
  assert.match(removedWake.text, /matter_dispatch/);
  assert.match(removedWake.text, /contextRefs\.sessionIds/);

  // C02: Model incompatible with native account
  const incompatFailure: SessionTurnFailure = {
    kind: 'unknown',
    code: 'model_not_supported',
    detail: "The 'model-old' model is not supported when using this account",
    retryable: false,
  };
  fx.failures.set('child-incompat', incompatFailure);
  fx.sessions.get('child-incompat')!.activity = { state: 'failed' };
  fx.emit({
    scope: 'messages',
    nativeId: 'child-incompat',
    transition: {
      type: 'turn.failed',
      turnId: 'turn-incompat-fail',
    },
  });

  await waitFor(() => fx.writes.some((w) => w.target === 'coord' && w.text.includes(incompatId)));
  const incompatWake = fx.writes.find((w) => w.target === 'coord' && w.text.includes(incompatId))!;
  assert.match(incompatWake.text, /code=model_not_supported/);
  assert.match(incompatWake.text, /通道\/额度失败勿续发 session_send/);
  assert.match(incompatWake.text, /contextRefs\.sessionIds/);

  // C03 & C04: Supervisor dispatches new child on healthy channel with explicit model + contextRefs.sessionIds
  const dispatchRes = (await fx.tool('matter_dispatch', {
    matterId: matter.id,
    supervisorSessionId: coordId,
    goal: 'Continue remaining work on healthy channel',
    text: 'Pick up from the previous progress and finish tests.',
    contextRefs: { sessionIds: [removedId] },
    settings: { provider: 'proxy-a', model: 'model-a' },
  })) as { delegation?: { childSessionId?: string } };
  assert.ok(dispatchRes.delegation?.childSessionId);
  assert.equal(fx.creates.length, 1);
  assert.equal(fx.creates[0].settings?.provider, 'proxy-a');
  assert.equal(fx.creates[0].settings?.model, 'model-a');
  assert.ok(
    fx.creates[0].text.includes('Completed root cause analysis in step 1'),
    'new child prompt should carry over failed session note via contextRefs.sessionIds',
  );

  // C09: Restart new hub instance against same SQLite DB -> failure fact persists;
  //      after child recovers to idle, resolveActiveChildFailure clears stale failure advice.
  const persistedBeforeRestart = await fx.api.listDelegations({ matterId: matter.id });
  const removedDelegationBefore = persistedBeforeRestart.find((d) => d.id === dRemoved.id);
  assert.ok(removedDelegationBefore);
  await fx.hub.close();

  const fx2 = await startMattersHub(dir, t, {
    initialSessions: new Map(fx.sessions),
    initialFailures: new Map(fx.failures),
    initialProviders: new Map(fx.providers),
    initialModels: new Map(fx.models),
  });
  const persistedAfterRestart = await fx2.api.listDelegations({ matterId: matter.id });
  const removedDelegationAfter = persistedAfterRestart.find((d) => d.id === dRemoved.id);
  assert.ok(removedDelegationAfter);
  assert.equal(removedDelegationAfter.lastChildActivity, 'failed');
  assert.ok(removedDelegationAfter.lastSummary?.includes('provider_not_found'));

  // Restored failure fact on cold restarted instance still classifies as switch_channel
  const restartedDetail = await fx2.client.read(removedId);
  const activeBeforeRecovery = resolveActiveChildFailure({
    lastChildActivity: removedDelegationAfter.lastChildActivity,
    detail: restartedDetail,
  });
  assert.equal(classifyFailureDisposal(activeBeforeRecovery), 'switch_channel');

  // Once child recovers to idle with no active failure, stale advice is cleared!
  fx2.failures.delete('child-removed');
  fx2.sessions.get('child-removed')!.activity = { state: 'idle' };
  const recoveredDetail = await fx2.client.read(removedId);
  const activeAfterRecovery = resolveActiveChildFailure({
    lastChildActivity: 'idle',
    detail: recoveredDetail,
  });
  assert.equal(activeAfterRecovery, undefined);
});

test('C05-C08 & C10: healthy reuse, rate-limit/interrupted/approval semantics, unknown inspect-first, mixed batch per-ID guidance, and 4-surface wording consistency', () => {
  const baseItem = (overrides: Partial<MatterCallbackEventItem>): MatterCallbackEventItem => ({
    delegationId: 'del-1',
    matterId: 'mat-1',
    matterTitle: 'Core Matter',
    childSessionId: 'codex.src.child-1',
    childTitle: 'Child 1',
    status: 'reviewing',
    goal: 'Do work',
    digest: 'Done',
    autoRounds: 1,
    maxAutoRounds: 3,
    ...overrides,
  });

  // C05: Healthy member callback keeps concise pull-first hint without channel-switch warning
  const healthyEnvelope = formatMatterCallbackEnvelope([
    baseItem({ childSessionId: 'codex.src.healthy', lastChildActivity: 'idle' }),
  ]);
  assert.match(healthyEnvelope, /详查用 session_read.*matter_delegate/);
  assert.ok(!healthyEnvelope.includes('勿续发 session_send'));

  // C06: Rate limit, manual interrupt, and waiting-approval keep their distinct semantics
  const specialEnvelope = formatMatterCallbackEnvelope([
    baseItem({
      childSessionId: 'codex.src.rl',
      lastChildActivity: 'failed',
      lastFailure: { kind: 'rate_limited', detail: '429 too many requests', retryable: true },
    }),
    baseItem({
      childSessionId: 'codex.src.int',
      lastChildActivity: 'interrupted',
    }),
    baseItem({
      childSessionId: 'codex.src.appr',
      status: 'waiting-approval',
      lastChildActivity: 'waiting-approval',
    }),
  ]);
  assert.match(specialEnvelope, /sessionId=codex\.src\.rl.*failureKind=rate_limited/);
  assert.match(specialEnvelope, /人工中断勿擅自重启/);
  assert.match(specialEnvelope, /waiting-approval 禁代批/);

  // C07: Unknown failure (even retryable: false) instructs session_read first, NOT channel switch!
  const unknownFailure: SessionTurnFailure = {
    kind: 'unknown',
    detail: 'Unexpected EOF in tool output',
    retryable: false,
  };
  assert.equal(classifyFailureDisposal(unknownFailure), 'inspect_first');
  const unknownAlerts = formatCallbackFailureAlerts([
    { childSessionId: 'codex.src.unk', lastFailure: unknownFailure, lastChildActivity: 'failed' },
  ]);
  assert.equal(unknownAlerts.length, 1);
  assert.match(unknownAlerts[0], /sessionId=codex\.src\.unk/);
  assert.match(unknownAlerts[0], /session_read/);
  assert.ok(!unknownAlerts[0].includes('停止向原会话续发'));

  // C08: Mixed batch gives per-sessionId precise guidance
  const mixedItems: MatterCallbackEventItem[] = [
    baseItem({
      delegationId: 'd-broken',
      childSessionId: 'codex.src.broken',
      lastChildActivity: 'failed',
      lastFailure: { kind: 'quota_exhausted', detail: 'quota exhausted', retryable: false },
    }),
    baseItem({
      delegationId: 'd-unknown',
      childSessionId: 'codex.src.unknown',
      lastChildActivity: 'failed',
      lastFailure: { kind: 'unknown', detail: 'script exited 1', retryable: false },
    }),
    baseItem({
      delegationId: 'd-ok',
      childSessionId: 'codex.src.ok',
      lastChildActivity: 'idle',
    }),
  ];
  const mixedEnvelope = formatMatterCallbackEnvelope(mixedItems);
  assert.match(mixedEnvelope, /sessionId=codex\.src\.broken.*failureKind=quota_exhausted/);
  assert.match(
    mixedEnvelope,
    /通道\/额度失败勿续发 session_send.*matter_dispatch.*contextRefs\.sessionIds/,
  );
  assert.match(mixedEnvelope, /sessionId=codex\.src\.unknown.*failureKind=unknown/);
  assert.match(mixedEnvelope, /session_read/);
  assert.ok(!mixedEnvelope.includes('sessionId=codex.src.ok：'));

  const actionLine = formatCallbackActionLine(mixedItems, false);
  assert.match(actionLine, /仅对健康且原通道可用的会话使用 session_send/);
  assert.match(actionLine, /contextRefs\.sessionIds/);

  // C10: 4-surface wording consistency
  const coordEnvelope = formatMatterEnvelope('Start', {
    matterId: 'mat-1',
    matterTitle: 'Core Matter',
    role: 'coordinator',
    hasMcp: true,
  });
  const memberAnomaly = formatMemberAnomalyBatchEnvelope([
    {
      eventKind: 'member_failed',
      matterId: 'mat-1',
      matterTitle: 'Core Matter',
      sessionId: 'codex.src.unmanaged-broken',
      sessionTitle: 'Unmanaged Broken',
      digest: 'failed',
      lastFailure: { kind: 'auth_required', detail: '401 unauthorized', retryable: false },
    },
    {
      eventKind: 'member_interrupted',
      matterId: 'mat-1',
      matterTitle: 'Core Matter',
      sessionId: 'codex.src.unmanaged-int',
      sessionTitle: 'Unmanaged Interrupted',
      digest: 'interrupted',
    },
  ]);

  const fourSurfaces = [
    { name: 'coordinator envelope (model.ts)', text: coordEnvelope },
    { name: 'COORDINATOR_WORKFLOW (prompts.ts)', text: COORDINATOR_WORKFLOW },
    {
      name: 'matter_dispatch description (tools-dispatch.ts)',
      text: matterDispatchTool.description,
    },
    { name: 'callback envelope (model.ts)', text: mixedEnvelope },
    { name: 'member anomaly envelope (member-anomaly-format.ts)', text: memberAnomaly },
  ];
  for (const surface of fourSurfaces) {
    assert.ok(surface.text.includes('session_send'), `${surface.name} should mention session_send`);
    assert.ok(
      surface.text.includes('matter_dispatch'),
      `${surface.name} should mention matter_dispatch`,
    );
    assert.ok(
      surface.text.includes('contextRefs.sessionIds'),
      `${surface.name} should mention contextRefs.sessionIds`,
    );
  }
  assert.match(memberAnomaly, /绝不自动重启该子会话/);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Adapter, Detail, QueuedMessage, ReplySettings } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import {
  compactReplySettings as coreCompact,
  effectiveStagedSettings as coreEffectiveStaged,
  projectComposerSettings,
  resolveReplySubmission,
  stripDeliveredSettings as coreStripDelivered,
} from '../packages/core/src/reply-settings-projection.ts';
import {
  compactReplySettings as reactCompact,
  effectiveReplySettings as reactEffectiveStaged,
  isEmbedActiveTurnInput,
  stripDeliveredReplySettings as reactStripDelivered,
} from '../packages/react/src/composer/headless.ts';
import {
  compactReplySettings as webCompact,
  effectiveStagedSettings as webEffectiveStaged,
  isActiveTurnInput as webIsActiveTurnInput,
  stripDeliveredSettings as webStripDelivered,
} from '../apps/web/src/reply-submission.ts';
import {
  createDraftStore,
  setDraftAccountScope,
  type Draft,
} from '../apps/web/src/draft-persistence.ts';
import { createMapStorage } from '../apps/web/src/draft-storage.ts';
import { reconcileCrossTabDraft } from '../apps/web/src/draft-conflict.ts';
import {
  bumpPermissionSwitchEpoch,
  clearDraftPermissionMode,
  getPermissionSwitchEpoch,
} from '../apps/web/src/useLivePermissionSwitch.ts';
import { writeComposerDraft } from '../apps/web/src/composer-draft.ts';
import { loadDraft } from '../apps/web/src/environment.ts';
import {
  applyQueueCountToSession,
  projectSessionQueue,
} from '../apps/daemon/src/server/queue-projection.ts';
import { projectQueueOntoDetail } from '../apps/daemon/src/session-queue-dispatch.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import {
  reconcileLocalPinnedMatterIds,
  scopedMatterPreferenceKey,
} from '../plugins/matters/src/web/matter-preferences.ts';

test('P0-07: cross-tab storage event never drops unpersisted dirty draft text', () => {
  const backing = new Map<string, string>();
  const storage = createMapStorage(backing);
  let nowMs = 1_000;
  const store = createDraftStore({
    storage,
    legacyStorage: null,
    getScope: () => '',
    getAccountScope: () => '',
    now: () => nowMs,
    deferPersistMs: 280,
  });

  // Tab A types text with deferPersist: true (stays in hot dirty cache).
  store.saveDraft('s-1', { text: 'Tab A unsaved paragraph' }, { deferPersist: true });
  assert.equal(backing.size, 0, 'deferred text edit has not flushed to storage yet');

  // Tab B persists another draft + staged settings to the same storage key.
  nowMs = 1_050;
  const key = store.storageKey('s-1');
  const remoteDraft: Draft = {
    text: 'Tab B older text',
    settings: { model: 'gpt-5.4', effort: 'high' },
    requestId: 'req-remote-1',
    requestDraftSignature: 'sig-remote',
    updatedAt: nowMs,
  };
  const remoteRaw = JSON.stringify(remoteDraft);
  backing.set(key, remoteRaw);

  // Tab A receives the browser storage event while its own edit is still dirty.
  store.reconcileStorageEvent(key, remoteRaw);
  const afterEvent = store.loadDraftSnapshot('s-1');
  assert.equal(
    afterEvent.text,
    'Tab A unsaved paragraph',
    'Tab A unpersisted text MUST NOT be overwritten by cross-tab storage event',
  );
  assert.deepEqual(
    afterEvent.settings,
    { model: 'gpt-5.4', effort: 'high' },
    'non-text remote settings update is merged cleanly',
  );
  assert.equal(
    afterEvent.requestId,
    'req-remote-1',
    'confirmed remote send envelope is preserved for settlement guard',
  );

  // Even a remote clear (null newValue) MUST NOT drop Tab A unpersisted text.
  store.reconcileStorageEvent(key, null);
  assert.equal(store.loadDraftSnapshot('s-1').text, 'Tab A unsaved paragraph');

  // Flush writes Tab A reconciled draft durably.
  store.flushPendingDrafts();
  const persisted = JSON.parse(backing.get(key)!) as Draft;
  assert.equal(persisted.text, 'Tab A unsaved paragraph');
});

test('P0-07: reconcileCrossTabDraft merges pendingReconciles without losing local text', () => {
  const merged = reconcileCrossTabDraft({
    localDirty: {
      text: 'still typing',
      pendingReconciles: [{ requestId: 'req-local', at: 100 }],
      updatedAt: 200,
    },
    remote: {
      text: '',
      pendingReconciles: [{ requestId: 'req-remote', at: 150 }],
      failedSend: { message: 'network blip', at: 160 },
      updatedAt: 180,
    },
    now: 250,
  });
  assert.equal(merged.text, 'still typing');
  assert.deepEqual(merged.pendingReconciles?.map((item) => item.requestId).sort(), [
    'req-local',
    'req-remote',
  ]);
  assert.equal(merged.failedSend?.message, 'network blip');
});

test('P0-08: clearDraftPermissionMode preserves requestId envelope and respects expectedMode + namespace', () => {
  setDraftAccountScope('');
  const sessionId = `perm-race-${randomUUID()}`;
  writeComposerDraft(sessionId, {
    text: 'send me',
    settings: { model: 'gpt-5.4', permissionMode: 'auto' },
    requestId: 'req-live-2',
    requestDraftSignature: 'sig-2',
    requestSettings: { model: 'gpt-5.4' },
    requestDelivery: { mode: 'queue' },
    requestSendNowIfBusy: false,
  });

  // Wrong expectedMode (user already edited to another permission mode) -> no-op.
  assert.equal(clearDraftPermissionMode(sessionId, { expectedMode: 'read-only' }), false);
  assert.equal(loadDraft(sessionId).settings?.permissionMode, 'auto');

  // Wrong expectedNamespace -> no-op.
  assert.equal(
    clearDraftPermissionMode(sessionId, { expectedMode: 'auto', expectedNamespace: 'other-ns' }),
    false,
  );
  assert.equal(loadDraft(sessionId).settings?.permissionMode, 'auto');

  // Matching expectedMode -> clears ONLY permissionMode, NEVER touches requestId or other settings.
  assert.equal(clearDraftPermissionMode(sessionId, { expectedMode: 'auto' }), true);
  const after = loadDraft(sessionId);
  assert.deepEqual(after.settings, { model: 'gpt-5.4' });
  assert.equal(after.requestId, 'req-live-2');
  assert.equal(after.requestDraftSignature, 'sig-2');
  assert.deepEqual(after.requestSettings, { model: 'gpt-5.4' });
  assert.deepEqual(after.requestDelivery, { mode: 'queue' });

  // Monotonic epoch guard advances per session.
  const e0 = getPermissionSwitchEpoch(sessionId);
  const e1 = bumpPermissionSwitchEpoch(sessionId);
  const e2 = bumpPermissionSwitchEpoch(sessionId);
  assert.equal(e1, e0 + 1);
  assert.equal(e2, e1 + 1);

  // Clean up.
  writeComposerDraft(sessionId, { text: '' });
});

test('P1-05: Web, React Embed, and Core share identical settings projection and serviceTier revocation semantics', () => {
  const staged: ReplySettings = {
    model: 'gpt-5.4',
    effort: 'high',
    serviceTier: 'fast',
    permissionMode: 'auto',
  };
  const applied: ReplySettings = {
    model: 'gpt-5.4',
    effort: 'high',
    serviceTier: 'fast',
    permissionMode: 'auto',
  };

  // Identical staged & applied -> zero override across Core, Web, and React Embed.
  assert.equal(coreEffectiveStaged(staged, applied), undefined);
  assert.equal(webEffectiveStaged(staged, applied), undefined);
  assert.equal(reactEffectiveStaged(staged, applied), undefined);

  const projectedSame = projectComposerSettings({
    rawDraftSettings: staged,
    appliedSettings: applied,
    canConfigureReply: true,
    activityState: 'running',
    steerableTurnId: 'turn-1',
  });
  assert.equal(projectedSame.hasStagedSettings, false);
  assert.equal(projectedSame.hasAnyOverride, false);
  assert.equal(projectedSame.settingsHeldForNextTurn, false);

  // Different model -> preserves explicit effort/serviceTier; held for next turn when steering.
  const nextModel: ReplySettings = { model: 'gpt-5.5', effort: 'medium' };
  assert.deepEqual(webCompact(nextModel), coreCompact(nextModel));
  assert.deepEqual(reactCompact(nextModel), coreCompact(nextModel));
  assert.deepEqual(
    webEffectiveStaged(nextModel, applied),
    reactEffectiveStaged(nextModel, applied),
  );

  const projectedDiff = projectComposerSettings({
    rawDraftSettings: nextModel,
    appliedSettings: applied,
    canConfigureReply: true,
    activityState: 'running',
    steerableTurnId: 'turn-1',
  });
  assert.equal(projectedDiff.hasStagedSettings, true);
  assert.equal(projectedDiff.hasAnyOverride, true);
  assert.equal(projectedDiff.settingsHeldForNextTurn, true);

  // Strip delivered preserves newer mid-flight edits across all 3 layers.
  const midFlight: ReplySettings = { model: 'gpt-5.5', effort: 'xhigh' };
  const delivered: ReplySettings = { model: 'gpt-5.5', effort: 'medium' };
  assert.deepEqual(coreStripDelivered(midFlight, delivered), { effort: 'xhigh' });
  assert.deepEqual(webStripDelivered(midFlight, delivered), { effort: 'xhigh' });
  assert.deepEqual(reactStripDelivered(midFlight, delivered), { effort: 'xhigh' });

  // Active turn input matches between Web and React Embed for daemon queue vs native steer.
  assert.equal(
    webIsActiveTurnInput({ canDaemonQueue: true, preferQueue: true, activityState: 'running' }),
    false,
  );
  assert.equal(
    isEmbedActiveTurnInput({ activeDelivery: { mode: 'queue' }, isRunning: true }),
    false,
  );
  assert.equal(
    isEmbedActiveTurnInput({
      activeDelivery: { mode: 'steer', turnId: 't1' },
      isRunning: true,
    }),
    true,
  );

  // Submission decision withholds staged settings on steer, attaches on daemon queue.
  const steerDecision = resolveReplySubmission({
    steerableTurnId: 't1',
    canDaemonQueue: true,
    preferQueue: false,
    activityState: 'running',
    canConfigureReply: true,
    stagedSettings: nextModel,
    newRequestId: 'r-steer',
  });
  assert.equal(steerDecision.settings, undefined);
  assert.deepEqual(steerDecision.heldSettings, nextModel);

  const queueDecision = resolveReplySubmission({
    steerableTurnId: 't1',
    canDaemonQueue: true,
    preferQueue: true,
    activityState: 'running',
    canConfigureReply: true,
    stagedSettings: nextModel,
    newRequestId: 'r-queue',
  });
  assert.deepEqual(queueDecision.delivery, { mode: 'queue' });
  assert.deepEqual(queueDecision.settings, nextModel);
});

test('P1-04: projectSessionQueue and projectQueueOntoDetail unify native + daemon queue count and list', async () => {
  const nativeItems: QueuedMessage[] = [
    { id: 'n-1', text: 'native 1', clientMessageId: 'cm-shared' },
    { id: 'n-2', text: 'native 2', clientMessageId: 'cm-native-2' },
  ];
  const daemonItems: QueuedMessage[] = [
    { id: 'd-dup', text: 'dup of native 1', clientMessageId: 'cm-shared', source: 'daemon' },
    { id: 'd-1', text: 'daemon 1', clientMessageId: 'cm-daemon-1', source: 'daemon' },
  ];

  const snapshot = projectSessionQueue({
    sessionId: 'codex.src.s1',
    nativeItems,
    daemonItems,
  });
  assert.equal(snapshot.nativeCount, 2);
  assert.equal(snapshot.daemonCount, 2);
  assert.equal(snapshot.totalCount, 3, 'deduplicates shared clientMessageId');
  assert.deepEqual(
    snapshot.items.map((item) => item.id),
    ['n-1', 'n-2', 'd-1'],
  );

  const baseDetail: Detail = {
    acceptsImages: false,
    access: { mode: 'reply' },
    messages: [],
    queuedMessages: nativeItems,
    session: {
      id: 'codex.src.s1',
      nativeId: 's1',
      agent: 'codex',
      title: 'Queue test',
      cwd: '/tmp/work',
      updatedAt: '2026-12-30T10:00:00.000Z',
      activity: { state: 'running', queuedCount: 1 },
    },
  };
  const fakeStore = {
    async listActive() {
      return [
        {
          id: 'd-dup',
          sessionId: 'codex.src.s1',
          requestId: 'cm-shared',
          status: 'queued' as const,
          createdAt: '2026-12-30T10:00:01.000Z',
          updatedAt: '2026-12-30T10:00:01.000Z',
          payload: { text: 'dup', identityText: 'dup', isHumanSend: true },
        },
        {
          id: 'd-1',
          sessionId: 'codex.src.s1',
          requestId: 'cm-daemon-1',
          status: 'queued' as const,
          createdAt: '2026-12-30T10:00:02.000Z',
          updatedAt: '2026-12-30T10:00:02.000Z',
          payload: { text: 'daemon 1', identityText: 'daemon 1', isHumanSend: true },
        },
      ];
    },
  } as unknown as Parameters<typeof projectQueueOntoDetail>[2];

  const projected = await projectQueueOntoDetail('codex.src.s1', baseDetail, fakeStore);
  assert.equal(projected.queuedMessages?.length, 3);
  assert.equal(
    projected.session.activity.queuedCount,
    3,
    'detail.session.activity.queuedCount MUST match deduplicated detail.queuedMessages.length',
  );

  // Clearing queue removes queuedCount cleanly.
  const clearedSession = applyQueueCountToSession(projected.session, 0);
  assert.equal(clearedSession.activity.queuedCount, undefined);
});

test('P1-05 (Daemon): enqueueing a message with new settings does NOT prematurely update applied session model', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-enqueue-sel-'));
  let running = true;
  let appliedModel = 'gpt-5.3-codex';
  const sentModels: Array<string | undefined> = [];

  const adapter: Adapter = {
    agent: 'codex',
    supportsImageInput: false,
    supportsPierMcp: false,
    async replyModels() {
      return {
        current: { model: appliedModel },
        models: [
          {
            id: 'gpt-5.3-codex',
            name: 'GPT-5.3 Codex',
            isDefault: true,
            efforts: [
              { id: 'medium', description: 'Medium' },
              { id: 'high', description: 'High' },
            ],
          },
          {
            id: 'gpt-5.4',
            name: 'GPT-5.4',
            efforts: [
              { id: 'medium', description: 'Medium' },
              { id: 'high', description: 'High' },
            ],
          },
        ],
      };
    },
    async list() {
      return [
        {
          nativeId: 's-q1',
          title: 'Queued Selection Session',
          cwd: root,
          updatedAt: '2026-12-30T10:00:00.000Z',
          activity: { state: running ? 'running' : 'idle' },
        },
      ];
    },
    async lookup(id) {
      return {
        nativeId: id,
        title: 'Queued Selection Session',
        cwd: root,
        updatedAt: '2026-12-30T10:00:00.000Z',
        activity: { state: running ? 'running' : 'idle' },
      };
    },
    async read(id) {
      return {
        session: {
          nativeId: id,
          title: 'Queued Selection Session',
          cwd: root,
          updatedAt: '2026-12-30T10:00:00.000Z',
          activity: { state: running ? 'running' : 'idle' },
        },
        access: { mode: 'reply' as const },
        canConfigureReply: true,
        replySelection: { model: appliedModel },
        messages: [],
      };
    },
    async send(_id, _text, _images, settings) {
      sentModels.push(settings?.model);
      if (settings?.model) appliedModel = settings.model;
      return { nativeId: 's-q1', turnId: `turn-${sentModels.length}` };
    },
  };

  const service = new PierService(
    [{ adapter, source: 'codex-src', identityNamespace: 'codex' }],
    ({ cwd }) => cwd === root,
  );
  const journal = new SendJournal(join(root, 'state'));
  const app = buildServer({ service, journal });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  const client = new PierClient({ baseUrl, token: journal.token });
  const { sessions } = await client.list();
  const sid = sessions[0]!.id;

  // Prime applied selection on current turn.
  const initialDetail = await client.read(sid);
  assert.equal(initialDetail.replySelection?.model, 'gpt-5.3-codex');

  // Enqueue a next-turn message with model: gpt-5.4 while session is still running.
  const receipt = await client.send(sid, 'queued with next model', randomUUID(), {
    delivery: { mode: 'queue' },
    settings: { model: 'gpt-5.4', effort: 'high' },
  });
  assert.equal(receipt.queued, true);

  // Catalog & detail MUST still report currently applied gpt-5.3-codex, NOT queued gpt-5.4!
  const listedWhileQueued = (await client.list()).sessions.find((s) => s.id === sid);
  assert.equal(
    listedWhileQueued?.model,
    'gpt-5.3-codex',
    'queued model MUST NOT become applied summary model before queued turn starts',
  );
  assert.equal(listedWhileQueued?.activity.queuedCount, 1);
  const detailWhileQueued = await client.read(sid);
  assert.equal(detailWhileQueued.replySelection?.model, 'gpt-5.3-codex');
  assert.equal(detailWhileQueued.queuedMessages?.length, 1);
  assert.equal(detailWhileQueued.session.activity.queuedCount, 1);

  // Cancel the queued message -> applied model remains gpt-5.3-codex.
  await client.cancelQueuedMessage(sid, receipt.queuedId!);
  const listedAfterCancel = (await client.list()).sessions.find((s) => s.id === sid);
  assert.equal(listedAfterCancel?.model, 'gpt-5.3-codex');
  assert.equal(listedAfterCancel?.activity.queuedCount, undefined);
  assert.equal(sentModels.length, 0);
});

test('P1-08: Matters local preference keys isolate by workspace + principal and reconcile without mutating server order', () => {
  assert.equal(scopedMatterPreferenceKey('pier.matters.pinned.v1'), 'pier.matters.pinned.v1');
  assert.equal(
    scopedMatterPreferenceKey('pier.matters.pinned.v1', { principalId: 'admin' }),
    'pier.matters.pinned.v1',
  );
  assert.equal(
    scopedMatterPreferenceKey('pier.matters.pinned.v1', {
      workspaceId: 'ws-a',
      principalId: 'alice',
    }),
    'pier.matters.pinned.v1::ws-a:alice',
  );
  assert.notEqual(
    scopedMatterPreferenceKey('pier.matters.pinned.v1', {
      workspaceId: 'ws-a',
      principalId: 'alice',
    }),
    scopedMatterPreferenceKey('pier.matters.pinned.v1', {
      workspaceId: 'ws-a',
      principalId: 'bob',
    }),
  );

  const reconciled = reconcileLocalPinnedMatterIds(
    ['m-2', 'm-archived', 'm-2', 'm-1'],
    new Set(['m-1', 'm-2', 'm-3']),
  );
  assert.deepEqual(reconciled, ['m-2', 'm-1']);
});

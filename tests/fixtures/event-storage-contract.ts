import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Detail, Session } from '../../packages/core/src/index.ts';
import type { EventStorage, PierHubStorage } from '../../packages/hub/src/index.ts';

function makeSession(
  id: string,
  state: Session['activity']['state'] = 'idle',
  overrides: Partial<Session> = {},
): Session {
  return {
    id,
    agent: 'codex',
    nativeId: id.replace(/^[^.]+\./, ''),
    title: `Title ${id}`,
    cwd: '/repo/demo',
    updatedAt: '2026-01-01T00:00:00.000Z',
    activity: { state },
    ...overrides,
  };
}

function makeDetail(
  session: Session,
  messageCount: number,
  turnState: 'running' | 'completed',
): Detail {
  const messages = Array.from({ length: messageCount }, (_, idx) => ({
    id: `m-${idx + 1}`,
    role: idx % 2 === 0 ? ('user' as const) : ('assistant' as const),
    text: `Message #${idx + 1}`,
    at: `2026-01-01T00:00:0${idx}.000Z`,
    turnId: 'turn-1',
    ...(idx === 2
      ? {
          presentation: {
            kind: 'tool' as const,
            name: 'shell',
            callId: 'call-1',
            status: turnState === 'running' ? ('running' as const) : ('completed' as const),
          },
        }
      : {}),
  }));
  return {
    session,
    access: { mode: 'reply' },
    acceptsImages: false,
    messages,
    turns: [
      {
        id: 'turn-1',
        status: turnState,
        startedAt: '2026-01-01T00:00:00.000Z',
        ...(turnState === 'completed' && { completedAt: '2026-01-01T00:02:00.000Z' }),
      },
    ],
  };
}

export async function runEventStorageContract(
  factory: () => Promise<{ storage: PierHubStorage; reopen: () => Promise<PierHubStorage> }>,
) {
  const { storage, reopen } = await factory();
  try {
    await storage.init();
    const events: EventStorage = storage.events;
    const epoch1 = events.epoch;
    assert.ok(epoch1.length >= 8);
    assert.equal(await events.ping(), true);

    const seenEvents: string[] = [];
    const stopSub = events.subscribe((row) =>
      seenEvents.push(`${row.event.cursor}:${row.event.type}:${row.event.sessionId}`),
    );
    const seenDirRevs: number[] = [];
    const stopDirSub = events.subscribeDirectoryChanges?.((rev) => seenDirRevs.push(rev));

    // 1. Catalog discovery + update + activity transition + no-op dedup
    const s1 = makeSession('codex.s1', 'idle');
    const req1 = await events.requestCatalog();
    assert.ok(req1 >= 1);
    assert.equal(await events.catalogNeedsScan(), true);
    await events.catalog({ sessions: [s1], issues: [] }, () => true, ['codex'], {
      mode: 'reconcile',
      request: req1,
    });
    assert.equal(await events.known('codex.s1'), true);
    const revAfter1 = await events.directoryRevision();
    assert.ok(revAfter1 >= 1);
    const r1 = await events.replay(0);
    assert.equal(
      r1.rows.some(
        (row) => row.event.type === 'session.discovered' && row.event.sessionId === 'codex.s1',
      ),
      true,
    );

    const cursorAfter1 = (await events.bounds()).last;
    // Repeating identical catalog emits 0 new events
    await events.catalog({ sessions: [s1], issues: [] }, () => true, ['codex']);
    assert.equal((await events.bounds()).last, cursorAfter1);

    // Activity transition + title update
    const s1Running = makeSession('codex.s1', 'running', {
      title: 'Title Updated',
      updatedAt: '2026-01-01T00:01:00.000Z',
    });
    await events.catalog({ sessions: [s1Running], issues: [] }, () => true, ['codex']);
    const afterUpdate = await events.replay(cursorAfter1);
    const updateTypes = afterUpdate.rows.map((r) => r.event.type);
    assert.ok(updateTypes.includes('session.activity'));
    assert.ok(updateTypes.includes('session.updated'));

    // 2. Detail observation: first call establishes baseline marks, subsequent calls emit diffs
    await events.detail(makeDetail(s1Running, 2, 'running'));
    const cursorAfterBaseline = (await events.bounds()).last;
    await events.detail(makeDetail(s1Running, 3, 'running'));
    const d1Rows = (await events.replay(cursorAfterBaseline)).rows;
    const d1Types = d1Rows.map((r) => r.event.type);
    assert.ok(d1Types.includes('tool.started'));

    // First detail observation that already carries pendingQuestions must emit session.capabilities
    const s2 = makeSession('codex.s2', 'running');
    await events.catalog({ sessions: [s1Running, s2], issues: [] }, () => true, ['codex']);
    const cursorBeforeFirstQ = (await events.bounds()).last;
    await events.detail({
      ...makeDetail(s2, 2, 'running'),
      pendingQuestions: [
        {
          key: 'q-first',
          turnId: 'turn-1',
          blocking: true,
          skip: 'decline',
          questions: [
            {
              id: 'choice',
              title: 'Pick one?',
              allowCustom: false,
              options: [{ label: 'Alpha', value: 'alpha', description: 'Option Alpha' }],
            },
          ],
        },
      ],
    });
    const firstQRows = (await events.replay(cursorBeforeFirstQ)).rows;
    assert.equal(
      firstQRows.some(
        (r) => r.event.sessionId === 'codex.s2' && r.event.type === 'session.capabilities',
      ),
      true,
      'first detail observation with pendingQuestions must emit session.capabilities across SQLite and PostgreSQL',
    );

    const cursorBeforeDone = (await events.bounds()).last;
    const s1Idle = makeSession('codex.s1', 'idle', { updatedAt: '2026-01-01T00:02:00.000Z' });
    await events.detail(makeDetail(s1Idle, 4, 'completed'));
    const d2Rows = (await events.replay(cursorBeforeDone)).rows;
    const d2Types = d2Rows.map((r) => r.event.type);
    assert.ok(d2Types.includes('tool.completed'));
    assert.ok(d2Types.includes('message.added'));

    // 2b. Indexed vs reconcile removal parity (SQLite & PostgreSQL)
    const sKeep = makeSession('codex.indexed-keep', 'idle');
    const sRevoke = makeSession('codex.indexed-revoke', 'idle');
    const base = [s1Running, s2];
    const hasRemoved = async (since: number, id: string) =>
      (await events.replay(since)).rows.some(
        (r) => r.event.type === 'session.removed' && r.event.sessionId === id,
      );
    await events.catalog(
      { sessions: [...base, sKeep, sRevoke], issues: [] },
      () => true,
      ['codex'],
      {
        mode: 'reconcile',
        request: req1 + 1,
      },
    );
    const beforeIdx = (await events.bounds()).last;
    await events.catalog({ sessions: base, issues: [] }, (id) => id !== sRevoke.id, ['codex'], {
      mode: 'indexed',
      request: req1 + 1,
    });
    assert.equal(await events.known(sKeep.id), true);
    assert.equal(await events.known(sRevoke.id), false);
    assert.equal(await hasRemoved(beforeIdx, sKeep.id), false);

    const beforeRec = (await events.bounds()).last;
    await events.catalog({ sessions: base, issues: [] }, () => true, ['codex'], {
      mode: 'reconcile',
      request: req1 + 2,
    });
    assert.equal(await events.known(sKeep.id), false);
    assert.equal(await hasRemoved(beforeRec, sKeep.id), true);

    // 3. Live stream + nativeText + readLive + read + overlay
    const scope = { id: 'codex.s1', agent: 'codex', cwd: '/repo/demo' };
    const liveReqId = randomUUID();
    await events.stream(scope, liveReqId, {
      type: 'start',
      messageId: 'live-1',
      text: 'Hello ',
    });
    await events.stream(scope, liveReqId, {
      type: 'delta',
      messageId: 'live-1',
      text: 'world!',
    });
    const liveSnap = await events.readLive('codex.s1');
    assert.ok(liveSnap.version.sequence > 0);
    assert.equal(liveSnap.messages.length, 1);
    assert.equal(liveSnap.messages[0].text, 'Hello world!');

    const overlaid = await events.overlay(makeDetail(s1Running, 2, 'running'));
    assert.ok(overlaid.liveVersion && overlaid.liveVersion.sequence > 0);

    // The observer that saw the input may publish a shorter prefix later.
    await events.nativeText(scope, {
      turnId: 'turn-live',
      itemId: 'item-live',
      observerId: 'obs-0',
      fromStart: true,
      text: 'Streaming native reply',
    });
    const cursorBeforeLink = (await events.bounds()).last;
    await events.nativeText(scope, {
      turnId: 'turn-live',
      itemId: 'item-live',
      inputId: 'input-live',
      observerId: 'obs-1',
      fromStart: true,
      text: 'Streaming',
    });
    const linked = (await events.replay(cursorBeforeLink)).rows.filter(
      (r) => r.event.inputId === 'input-live',
    );
    assert.equal(linked.length, 1);
    assert.equal(linked[0].event.type, 'message.delta');
    const liveAfterNative = await events.readLive('codex.s1');
    assert.equal(
      liveAfterNative.messages.find((m) => m.sourceMessageId === 'item-live')?.inputId,
      'input-live',
    );
    assert.equal(
      liveAfterNative.messages.some((m) => m.text === 'Streaming native reply'),
      true,
    );

    const readOverlay = await events.read('codex.s1', async () =>
      makeDetail(s1Running, 2, 'running'),
    );
    assert.ok(readOverlay.liveVersion);

    // Complete live stream item
    await events.stream(scope, liveReqId, {
      type: 'complete',
      messageId: 'live-1',
      sourceMessageId: 'm-3',
    });

    // 4. Native lifecycle dedup (queueNative + publishNative)
    const cursorBeforeNative = (await events.bounds()).last;
    await events.queueNative('codex.s1', { type: 'turn.started', turnId: 'native-turn-1' });
    await events.publishNative();
    await events.queueNative('codex.s1', { type: 'turn.started', turnId: 'native-turn-1' });
    await events.publishNative();
    const nativeEvents = (await events.replay(cursorBeforeNative)).rows.filter(
      (r) => r.event.type === 'turn.started' && r.event.turnId === 'native-turn-1',
    );
    assert.equal(nativeEvents.length, 1, 'Duplicate native lifecycle transition is deduplicated');

    // 5. Plugin event publishing
    const pluginEv = await events.publishPluginEvent('matters', {
      type: 'delegation.completed',
      resourceId: 'del-1',
      sessionId: 'codex.s1',
      ownerId: 'alice',
      payload: { summary: 'All green' },
    });
    assert.equal(pluginEv.type, 'plugin.matters.delegation.completed');
    assert.equal(pluginEv.ownerId, 'alice');
    assert.equal(pluginEv.pluginId, 'matters');

    // 6. Remote device events, deviceCatalog, removeDevice
    const remoteSession = makeSession('codex.r1', 'idle', {
      device: { id: 'dev-1', name: 'Laptop', online: true },
    });
    const appendedCount = await events.appendDeviceEvents('dev-1', 'remote-epoch-1', [
      {
        cwd: '/repo/demo',
        event: {
          cursor: 1,
          agent: 'codex',
          observedAt: '2026-01-01T00:05:00.000Z',
          source: 'snapshot',
          type: 'session.discovered',
          sessionId: remoteSession.id,
          activity: { state: 'idle' },
        },
      },
    ]);
    assert.equal(appendedCount, 1);
    const revBeforeDevCat = await events.directoryRevision();
    await events.deviceCatalog('dev-1', [], [remoteSession], { force: true });
    assert.ok((await events.directoryRevision()) > revBeforeDevCat);
    const devCatReplay = await events.replay(0);
    assert.equal(
      devCatReplay.rows.some(
        (r) =>
          r.event.type === 'session.discovered' && r.event.sessionId === 'device.dev-1.codex.r1',
      ),
      true,
    );

    // 7. Directory revision, catalogAfter, hints, trackedScope, alignSourceAgents, queueHistory
    const revBefore = await events.directoryRevision();
    const bumpedRev = await events.notifyDirectoryChange();
    assert.ok(bumpedRev > revBefore);
    assert.ok(seenDirRevs.includes(bumpedRev));

    const snap = await events.catalogAfter(0);
    assert.ok(snap && snap.list.sessions.length >= 1);

    const cursorBeforeHints = (await events.bounds()).last;
    await events.publishHints(new Map([['codex.s1', 'messages']]));
    const hintRows = (await events.replay(cursorBeforeHints)).rows;
    assert.equal(
      hintRows.some(
        (r) => r.event.type === 'transcript.changed' && r.event.sessionId === 'codex.s1',
      ),
      true,
    );

    const tracked = await events.trackedScope('codex.s1');
    assert.equal(tracked?.id, 'codex.s1');
    await events.alignSourceAgents([{ prefix: 'codex.', agent: 'codex' }]);
    await events.queueHistory('codex.s1', 'turn-1');
    const pendingList = await events.pending();
    assert.equal(pendingList.includes('codex.s1'), true);
    const hWork = await events.historyWork('codex.s1');
    assert.equal(hWork.changedTurns.includes('turn-1'), true);

    // 8. Bounds, replay, page, collector lock
    const b = await events.bounds();
    assert.ok(b.last >= 6);
    const replayed = await events.replay(0);
    assert.equal(replayed.reset, undefined);
    assert.ok(replayed.rows.length >= 6);
    const paged = await events.page(0, 'codex.s1');
    assert.ok(paged.length >= 3);

    const lockResult = await events.withCollectorLock(async () => 'locked-ok');
    assert.deepEqual(lockResult, { acquired: true, value: 'locked-ok' });

    // Remove remote device
    const cursorBeforeRemove = (await events.bounds()).last;
    await events.removeDevice('dev-1', [remoteSession]);
    const removedRows = (await events.replay(cursorBeforeRemove)).rows;
    assert.equal(
      removedRows.some(
        (r) => r.event.type === 'session.removed' && r.event.sessionId === 'device.dev-1.codex.r1',
      ),
      true,
    );

    stopSub();
    stopDirSub?.();
    assert.ok(seenEvents.length >= 5);

    const lateScope = { ...scope, id: 'codex.cold' };
    const late = {
      turnId: 'shared',
      itemId: 'old',
      observerId: 'one',
      fromStart: false,
      text: 'late fragment',
    };
    const history = makeDetail({ ...s1Running, id: lateScope.id }, 0, 'running');
    history.turns = [{ id: 'shared', status: 'running', liveInputs: [] }];
    function insertPrompt(id: string) {
      const user = {
        id,
        sourceMessageId: id,
        turnId: 'shared',
        role: 'user' as const,
        text: 'same',
      };
      history.messages.push(
        user,
        ...['left', 'right'].map((name) => ({
          ...user,
          id: id + name,
          presentation: { kind: 'attachment' as const, name, imageKey: id + name },
        })),
      );
    }
    insertPrompt('first');
    await events.nativeText(lateScope, late);
    const single = await events.overlay(history);
    assert.equal(single.messages.length, 3);
    assert.equal(single.pendingOutputs?.[0].text, late.text);
    const lastBeforeRestart = (await events.bounds()).last;
    const revBeforeRestart = await events.directoryRevision();
    await storage.close();

    // 9. Reopen & verify persistence across fresh instance
    const reopened = await reopen();
    try {
      await reopened.init();
      assert.equal(reopened.events.epoch, epoch1);
      assert.equal((await reopened.events.bounds()).last, lastBeforeRestart);
      assert.equal(await reopened.events.directoryRevision(), revBeforeRestart);
      const afterReplay = await reopened.events.replay(0);
      assert.ok(afterReplay.rows.length >= 6);
      assert.ok(
        afterReplay.rows.some((r) => r.event.type === 'plugin.matters.delegation.completed'),
      );
      assert.equal(await reopened.events.known('codex.s1'), true);
      const cold = reopened.events;
      // The new observer sees the second input. It has no start for the old item.
      await cold.nativeText(lateScope, {
        ...late,
        observerId: 'two',
        fromStart: true,
        itemId: 'new',
        inputId: 'second',
        text: 'new output',
      });
      await cold.nativeText(lateScope, {
        ...late,
        observerId: 'one',
        text: late.text + ' continued',
      });
      assert.equal((await cold.overlay(history)).pendingOutputs?.length, 2);
      insertPrompt('second');
      const partial = await cold.overlay(history);
      assert.equal(partial.pendingOutputs?.[0].text, 'late fragment continued');
      assert.equal(partial.messages.at(-1)?.text, 'new output');
      assert.equal(partial.messages.length, 7);
      history.turns[0].liveInputs = [
        { itemId: 'old', inputId: 'first' },
        { itemId: 'new', inputId: 'second' },
      ];
      const bound = await cold.overlay(history);
      assert.equal(bound.pendingOutputs, undefined);
      assert.deepEqual(
        bound.messages.map((m) => (m.provisional ? m.text : m.id)),
        [
          'first',
          'firstleft',
          'firstright',
          'late fragment continued',
          'second',
          'secondleft',
          'secondright',
          'new output',
        ],
      );
      history.messages.splice(3, 0, {
        id: 'confirmed',
        turnId: 'shared',
        role: 'assistant',
        text: 'confirmed',
        sourceMessageId: 'old',
      });
      const confirmed = await cold.overlay(history);
      assert.equal(confirmed.messages[3].id, 'confirmed');
      assert.equal(confirmed.messages.length, 8);
      assert.deepEqual(
        (await cold.readLive(lateScope.id)).messages.map((m) => m.sourceMessageId),
        ['new'],
      );
      await cold.nativeText(lateScope, { ...late, turnId: 'compacted', itemId: 'gone' });
      const priorLive = await cold.readLive(lateScope.id);
      const afterCompaction = new Date(
        Math.max(...priorLive.messages.map(({ at }) => Date.parse(at))) + 1,
      ).toISOString();
      const current: Detail = {
        ...history,
        messages: history.messages.filter((m) => m.sourceMessageId !== 'second'),
        turns: [{ id: 'shared', status: 'running', startedAt: afterCompaction, liveInputs: [] }],
      };
      const waiting = await cold.read(lateScope.id, async () => {
        await cold.nativeText(lateScope, {
          ...late,
          observerId: 'two',
          fromStart: true,
          itemId: 'new',
          text: 'new output continued',
        });
        return current;
      });
      assert.deepEqual(
        waiting.pendingOutputs?.map(({ sourceMessageId }) => sourceMessageId),
        ['new'],
      );
      const compacted = await cold.readLive(lateScope.id);
      assert.deepEqual(
        compacted.messages.map((m) => m.sourceMessageId),
        ['new'],
      );
      assert.equal(waiting.pendingOutputs?.[0].text, 'new output');
      assert.equal(waiting.liveVersion?.sequence, priorLive.version.sequence);
      assert.equal(compacted.version.sequence, priorLive.version.sequence + 2);
      assert.equal((await cold.overlay(history)).messages.at(-1)?.text, 'new output continued');
      const terminal = await cold.overlay({
        ...current,
        turns: [{ id: 'shared', status: 'interrupted' }],
      });
      assert.equal(terminal.pendingOutputs, undefined);
      assert.deepEqual((await cold.readLive(lateScope.id)).messages, []);

      // The collector also retires a finished item when no transcript is opened.
      await cold.nativeText(scope, { ...late, turnId: 'finished', itemId: 'collector' });
      await cold.detail({
        ...makeDetail(s1Running, 2, 'running'),
        turns: [{ id: 'finished', status: 'failed' }],
      });
      assert.equal(
        (await cold.readLive(scope.id)).messages.some(({ turnId }) => turnId === 'finished'),
        false,
      );
      const snapshot = await cold.readLive(scope.id);
      const sample = snapshot.messages.find((m) => m.sourceMessageId === 'item-live');
      assert.equal(sample?.inputId, 'input-live');
      const prior = makeDetail(s1Running, 2, 'running');
      prior.messages.push({
        id: 'prior',
        turnId: 'turn-live',
        sourceMessageId: 'prior',
        role: 'user',
        text: 'same',
      });
      assert.equal((await cold.overlay(prior)).messages.length, 3);
      prior.messages.push({
        id: 'input',
        turnId: 'turn-live',
        sourceMessageId: 'input-live',
        role: 'user',
        text: 'same',
      });
      assert.equal((await cold.overlay(prior)).messages.at(-1)?.id, sample.id);
      const update = {
        turnId: 'turn-live',
        itemId: 'item-live',
        observerId: 'obs-2',
        fromStart: true,
        text: 'Streaming native reply continued',
      };
      await cold.nativeText(scope, update);
      await cold.nativeText(scope, { ...update, text: 'Streaming' });
      const after = await cold.readLive(scope.id);
      assert.equal(after.version.sequence, snapshot.version.sequence + 1);
      assert.equal(after.messages.find((m) => m.id === sample.id)?.inputId, 'input-live');
      prior.messages.push({
        id: 'answer',
        turnId: 'turn-live',
        sourceMessageId: 'item-live',
        role: 'assistant',
        text: 'confirmed',
      });
      assert.equal((await cold.overlay(prior)).messages.at(-1)?.id, 'answer');
      assert.equal(
        (await cold.readLive(scope.id)).messages.some((m) => m.id === sample.id),
        false,
      );
      for (const terminal of [
        { type: 'interrupted' },
        { type: 'turnFailed', turnId: 'failed-turn' },
      ] as const) {
        const request = randomUUID();
        await cold.stream(scope, request, {
          type: 'start',
          messageId: 'partial',
          text: 'partial output',
        });
        const before = await cold.readLive(scope.id);
        await cold.stream(scope, request, terminal);
        const ended = await cold.readLive(scope.id);
        assert.equal(ended.version.sequence, before.version.sequence + 1);
        const partial = ended.messages.find((m) => m.turnId === request);
        assert.equal(partial?.streamInterrupted, true);
        assert.equal(partial?.text, 'partial output');
      }
    } finally {
      await reopened.close();
    }
  } finally {
    await storage.close();
  }
}

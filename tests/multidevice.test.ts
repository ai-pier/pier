import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { editorValue, waitForEditorValue } from './fixtures/editor.ts';
import type { Adapter, Message, NativeChange, NativeSession } from '../packages/core/src/index.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';

import { startFederatedDevice } from './fixtures/federated-device.ts';
import { until } from './fixtures/wait.ts';
import { verifyFederatedWorkspace } from './fixtures/federated-workspace.ts';
import { verifyRemoteSubmission } from './fixtures/remote-submission.ts';

test(
  'two devices pair, aggregate, route and retain the original node operation across hub restart',
  { timeout: 60000 },
  async (t) => {
    let delayedRequestId: string | undefined;
    const delayedInput = 'receipt before history';
    const delayedTurnId = 'remote-acknowledged-turn';
    const imageKey = 'c'.repeat(64);
    const photo = {
      name: 'remote-screenshot.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC',
        'base64',
      ),
    };
    let releaseThumbnail!: () => void;
    const holdThumbnail = new Promise<void>((resolve) => {
      releaseThumbnail = resolve;
    });
    const root = await mkdtemp(join(tmpdir(), 'pier-devices-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    // Codex can return an opaque native thread ID with non-standard version and variant bits.
    const nativeId = 'deadbeef-0000-b000-6000-000000000002';
    let sends = 0;
    let answered = 0;
    let toolReads = 0;
    const toolRef = { turnId: 'phase-1', itemId: 'first-tool', revision: 'a'.repeat(64) };
    const remoteMessages: Message[] = [];
    const hubMessages: Message[] = [];
    let streamStarted!: () => void;
    let finishStream!: () => void;
    const streaming = new Promise<void>((resolve) => {
      streamStarted = resolve;
    });
    const streamHeld = new Promise<void>((resolve) => {
      finishStream = resolve;
    });
    let heldStarted!: () => void;
    let releaseHeld!: () => void;
    const started = new Promise<void>((resolve) => {
      heldStarted = resolve;
    });
    const held = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    const changes = new Map<string, (hint: NativeChange) => void>();
    let remoteText = 'Laptop';
    let remoteListFails = false;
    let remoteListGate: Promise<void> | undefined;
    let releaseCatalog = () => {};
    function adapter(title: string): Adapter {
      const session: NativeSession = {
        nativeId,
        title,
        cwd: root,
        updatedAt: new Date().toISOString(),
      };
      return {
        agent: 'codex',
        supportsImageInput: true,
        supportsTurnDelivery: true,
        async list() {
          if (title === 'Laptop' && remoteListFails) throw new Error('source unavailable');
          if (title === 'Laptop') await remoteListGate;
          return [session];
        },
        async lookup(id) {
          assert.equal(id, nativeId);
          return session;
        },
        async permissionModes() {
          return [{ id: 'review', label: `${title} 审批`, description: '' }];
        },
        async read(id, options) {
          assert.equal(id, nativeId);
          const body =
            options?.toolBodies === 'on-demand'
              ? { bodyRef: toolRef }
              : { output: 'Laptop tool result' };
          return {
            session,
            access: { mode: 'reply' },
            canConfigureReply: true,
            messages: [
              { id: 'm1', role: 'assistant', text: title === 'Laptop' ? remoteText : title },
              ...(title === 'Laptop'
                ? [
                    {
                      id: 'm0',
                      turnId: 'phase-1',
                      role: 'tool' as const,
                      text: '设备工具',
                      presentation: {
                        kind: 'tool' as const,
                        name: '设备工具',
                        status: 'completed' as const,
                        ...body,
                      },
                    },
                  ]
                : []),
              ...structuredClone(title === 'Laptop' ? remoteMessages : hubMessages),
            ],
          };
        },
        async readToolBody(id, ref) {
          assert.equal(title, 'Laptop');
          assert.equal(id, nativeId);
          assert.deepEqual(ref, toolRef);
          toolReads++;
          return { source: session, body: { output: 'Laptop tool result' } };
        },
        async answerQuestion(id, response) {
          assert.equal(title, 'Laptop');
          assert.equal(id, nativeId);
          assert.deepEqual(response, {
            key: 'remote-question',
            action: 'submit',
            answers: { choice: ['1'] },
          });
          answered++;
        },
        async send(id, text, _images, _settings, context) {
          assert.equal(id, nativeId);
          if (text === 'next turn') {
            assert.deepEqual(context?.delivery, { mode: 'queue', turnId: 'original' });
            return { nativeId, queuedId: 'pending' };
          }
          if (text === 'from Laptop to Hub' || text === 'from Hub to Laptop') {
            assert.equal(title, text === 'from Laptop to Hub' ? 'Hub' : 'Laptop');
            const received = title === 'Laptop' ? remoteMessages : hubMessages;
            received.push({
              id: context!.requestId,
              sourceMessageId: context!.requestId,
              role: 'user',
              text,
            });
            return { nativeId };
          }
          assert.ok(
            text === 'hello remote' ||
              text === 'held remote' ||
              text === 'stream remote' ||
              text === delayedInput,
          );
          sends++;
          if (text === delayedInput) {
            assert.equal(_images?.length, 1);
            assert.ok(context?.requestId);
            assert.equal(context.delivery, undefined);
            delayedRequestId = context.requestId;
            return { nativeId, turnId: delayedTurnId };
          }
          if (text === 'held remote') {
            heldStarted();
            await held;
          }
          if (text === 'stream remote') {
            assert.ok(context?.requestId && context.onStream);
            remoteMessages.push({
              id: context.requestId + ':0',
              sourceMessageId: context.requestId,
              role: 'user',
              text,
            });
            context.onStream({ type: 'start', messageId: 'remote-provider:0' });
            context.onStream({
              type: 'delta',
              messageId: 'remote-provider:0',
              text: 'partial remote',
            });
            streamStarted();
            await streamHeld;
            const sourceMessageId = randomUUID();
            remoteMessages.push({
              id: sourceMessageId + ':0',
              sourceMessageId,
              role: 'assistant',
              text: 'partial remote',
            });
            context.onStream({ type: 'complete', messageId: 'remote-provider:0', sourceMessageId });
          }
          return { nativeId };
        },
        async readImage(_id, key) {
          assert.equal(key, imageKey);
          await holdThumbnail;
          return photo.buffer;
        },
        async readHtml() {
          return '<p>remote</p>';
        },
        async replyModels() {
          return { models: [] };
        },
        async observe(publish) {
          changes.set(title, publish);
          return () => {};
        },
      };
    }
    let center = await startFederatedDevice(
      adapter('Hub'),
      join(root, 'hub'),
      'Hub',
      'local-profile',
    );
    const remote = await startFederatedDevice(
      adapter('Laptop'),
      join(root, 'node'),
      'Laptop',
      'remote-profile',
    );
    let centerClosed = false;
    let allowReconnect = () => {};
    t.after(async () => {
      allowReconnect();
      releaseHeld();
      finishStream();
      releaseCatalog();
      releaseThumbnail();
      if (!centerClosed) await center.server.close();
      await remote.server.close();
    });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(() => browser.close());
    const hubPage = await browser.newPage();
    const nodePage = await browser.newPage();
    hubPage.setDefaultTimeout(10000);
    nodePage.setDefaultTimeout(10000);
    await hubPage.goto(center.url + '/?open=1#invite=' + center.journal.issueAccessLink());
    await nodePage.goto(remote.url + '/?open=1#invite=' + remote.journal.issueAccessLink());
    await hubPage.getByRole('button', { name: '设备', exact: true }).click();
    await hubPage.getByRole('button', { name: '生成设备配对链接' }).click();
    const linkInput = hubPage.getByLabel('设备配对链接', { exact: true });
    await linkInput.waitFor();
    const invitation = await linkInput.inputValue();
    await nodePage.getByRole('button', { name: '设备', exact: true }).click();
    await nodePage.getByLabel('输入设备配对链接').fill(invitation);
    await nodePage.getByRole('button', { name: '加入工作区' }).click();
    await nodePage.getByText('已加入工作区：', { exact: false }).waitFor();
    await hubPage.getByRole('button', { name: '关闭' }).click();
    await until(() => center.hub.online(remote.store.id), 'node connected');
    const catalog = await center.client.list();
    assert.equal(catalog.sessions.length, 2);
    const foreign = catalog.sessions.find((s) => s.device?.id === remote.store.id)!;
    assert.ok(foreign);
    assert.equal(foreign.device?.name, 'Laptop');
    assert.notEqual(foreign.id, catalog.sessions.find((s) => !s.device)?.id);
    assert.equal((await center.client.read(foreign.id)).messages[0].text, 'Laptop');
    const answerId = randomUUID();
    for (let i = 0; i < 2; i++) {
      await center.client.answerQuestion(
        foreign.id,
        {
          key: 'remote-question',
          action: 'submit',
          answers: { choice: ['1'] },
        },
        answerId,
      );
    }
    assert.equal(answered, 1);
    assert.equal((await center.client.operation(answerId)).sessionId, foreign.id);
    const remoteAnswer = await remote.client.operation(answerId);
    assert.equal(remoteAnswer.kind, 'question');
    await hubPage.getByTestId('session-row').filter({ hasText: 'Laptop' }).click();
    await hubPage.getByRole('main').getByText('Laptop', { exact: true }).first().waitFor();
    const remoteWork = hubPage.getByRole('main').getByTestId('work-group').first();
    await remoteWork.getByRole('button', { name: '工作过程' }).click();
    assert.equal(toolReads, 0);
    await remoteWork.getByTestId('tool-step').locator('summary').click();
    await remoteWork.getByText('Laptop tool result', { exact: true }).waitFor();
    assert.equal(toolReads, 1);
    await hubPage.getByTestId('composer-exec-trigger').click();
    await hubPage.getByRole('menuitemradio', { name: 'Laptop 审批' }).waitFor();
    await hubPage.keyboard.press('Escape');
    await hubPage.getByTestId('reply-input').fill('hello remote');
    await hubPage.getByTestId('reply-input').press('Control+Enter');
    await until(() => sends === 1, 'browser sent on source device');
    let lastCursor = 0;
    let notifyReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      notifyReady = resolve;
    });
    const received: string[] = [];
    const stop = center.client.subscribe(
      (event) => {
        lastCursor = event.cursor;
        received.push(event.type);
      },
      { session: foreign.id, onReady: () => notifyReady() },
    );
    t.after(stop);
    await ready;
    await until(() => changes.has('Laptop'), 'remote source observer');
    remoteText = 'Laptop updated';
    changes.get('Laptop')!({ nativeId, scope: 'messages' });
    await until(
      () =>
        received.some(
          (type) =>
            type === 'message.updated' || type === 'message.added' || type === 'transcript.changed',
        ),
      'remote event reaches center',
    );
    assert.equal((await center.client.read(foreign.id)).messages[0].text, 'Laptop updated');
    // An explicit delivery targets an existing turn even when both devices remember its permissions.
    center.journal.rememberSessionPermissionMode(foreign.id, 'review');
    remote.journal.rememberSessionPermissionMode(remoteAnswer.sessionId, 'review');
    const queued = await center.client.send(foreign.id, 'next turn', randomUUID(), {
      delivery: { mode: 'queue', turnId: 'original' },
    });
    assert.equal(queued.queuedId, 'pending');
    const op = randomUUID();
    assert.equal((await center.client.send(foreign.id, 'hello remote', op)).nativeId, nativeId);
    assert.equal((await center.client.send(foreign.id, 'hello remote', op)).nativeId, nativeId);
    assert.equal(sends, 2);
    assert.equal((await center.client.operation(op)).sessionId, foreign.id);
    await assert.rejects(center.client.send(foreign.id, 'different', op), {
      code: 'request_conflict',
    });
    const readOrigin = remote.service.read.bind(remote.service);
    let unwindowedReads = 0;
    remote.service.read = (id, options) => {
      if (options?.recentTurns === undefined) unwindowedReads++;
      return readOrigin(id, options);
    };
    const attach = center.hub.attach.bind(center.hub);
    const holdReconnect = new Promise<void>((resolve) => {
      allowReconnect = resolve;
    });
    center.hub.attach = async (...args) => {
      await holdReconnect;
      return attach(...args);
    };
    const heldRequest = hubPage.waitForRequest(
      (request) => request.method() === 'POST' && request.url().endsWith('/messages'),
    );
    const heldResponse = hubPage.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().endsWith('/messages'),
    );
    const replyInput = hubPage.getByTestId('reply-input');
    await replyInput.fill('held remote');
    await hubPage.getByTestId('send').click();
    const { requestId: heldId } = (await heldRequest).postDataJSON() as { requestId: string };
    await started;
    assert.equal(
      unwindowedReads,
      0,
      'sending does not materialize the original transcript before dispatch',
    );
    center.hub.disconnect(remote.store.id);
    assert.equal((await (await heldResponse).json()).error.code, 'delivery_unknown');
    const notSent = randomUUID();
    await assert.rejects(center.client.send(foreign.id, 'not submitted while offline', notSent), {
      code: 'device_offline',
    });
    assert.equal(
      center.store.operationRoute(notSent),
      undefined,
      'the hub did not register an operation before dispatch',
    );
    await hubPage.getByText('原设备已离线，当前显示已读取的会话记录。', { exact: true }).waitFor();
    await hubPage.getByTestId('transcript').getByText('Laptop updated', { exact: true }).waitFor();
    await waitForEditorValue(hubPage, '[data-testid="reply-input"]', 'held remote');
    assert.equal(await editorValue(replyInput), 'held remote');
    assert.equal(await hubPage.getByTestId('send').isDisabled(), true);
    const reconciliation = hubPage.waitForResponse(
      async (response) =>
        response.url().endsWith('/operations/' + heldId) &&
        response.ok() &&
        (await response.json()).state === 'submitted',
    );
    allowReconnect();
    await reconciliation;
    releaseHeld();
    let nodeFinished = false;
    for (let i = 0; i < 100 && !nodeFinished; i++) {
      const operation = await remote.client.operation(heldId);
      nodeFinished = operation.state === 'completed';
      if (!nodeFinished) await delay(50);
    }
    assert.equal(nodeFinished, true);
    await waitForEditorValue(hubPage, '[data-testid="reply-input"]', '');
    await hubPage.getByText('等待确认送达', { exact: true }).waitFor({ state: 'detached' });
    assert.equal(sends, 3, 'receipt reconciliation never resends the original message');
    await until(() => center.hub.online(remote.store.id), 'reconnected after uncertain send');
    assert.equal((await center.client.operation(heldId)).state, 'completed');
    assert.equal((await center.client.send(foreign.id, 'held remote', heldId)).nativeId, nativeId);
    assert.equal(sends, 3, 'lost hub response did not send a second time');
    remoteListGate = new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });
    const beforeUpdate = received.length;
    changes.get('Laptop')!({ nativeId, scope: 'session' });
    await until(
      () => received.slice(beforeUpdate).includes('session.updated'),
      'session update does not wait for a new native catalog scan',
    );
    const beforeStream = received.length;
    const streamingSend = hubPage.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().endsWith('/messages'),
    );
    await hubPage.getByTestId('reply-input').fill('stream remote');
    await hubPage.getByTestId('send').click();
    await streaming;
    await until(
      () => received.slice(beforeStream).includes('message.delta'),
      'remote incremental event reaches center',
    );
    const partial = await center.client.read(foreign.id);
    assert.equal(partial.messages.at(-1)?.text, 'partial remote');
    assert.equal(partial.messages.at(-1)?.provisional, true);
    await hubPage.getByTestId('transcript').getByText('partial remote', { exact: true }).waitFor();
    finishStream();
    assert.equal((await streamingSend).status(), 200);
    remoteListGate = undefined;
    releaseCatalog();
    const completed = await center.client.read(foreign.id);
    assert.equal(completed.messages.filter((m) => m.text === 'partial remote').length, 1);
    assert.equal(completed.messages.at(-1)?.provisional, undefined);
    const transcript = hubPage.getByTestId('transcript');
    await transcript.getByText('Laptop updated', { exact: true }).waitFor();
    // Model a producer that fills the replay window before the device link can publish it.
    // The original transcript advances without any change to the published session metadata.
    const originDir = join(root, 'node');
    const originEvents = new EventStore(originDir);
    const originRows = new DatabaseSync(join(originDir, 'events.sqlite'));
    const sourceCatalog = originEvents.catalogAfter(0)!;
    const local = sourceCatalog.list.sessions[0];
    const beforeGap = received.length;
    remoteText = 'Laptop after expired replay';
    originRows
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<20001)
      INSERT INTO events(session,agent,cwd,at,payload) SELECT ?,?,?,?,? FROM n`,
      )
      .run(
        local.id,
        local.agent,
        root,
        local.updatedAt,
        JSON.stringify({ type: 'transcript.changed', source: 'native' }),
      );
    originEvents.catalog(sourceCatalog.list, () => true, ['codex']);
    assert.equal(originEvents.catalogAfter(0)?.revision, sourceCatalog.revision);
    const baseline = originEvents.bounds().last;
    const epoch = originEvents.epoch;
    originRows.close();
    originEvents.close();
    await transcript.getByText('Laptop after expired replay', { exact: true }).waitFor();
    await until(
      () => received.slice(beforeGap).includes('session.updated'),
      'gap invalidates a scoped subscription',
    );
    assert.equal(center.hub.online(remote.store.id), true);
    const hubRows = new DatabaseSync(join(root, 'hub', 'events.sqlite'));
    try {
      assert.equal(
        hubRows
          .prepare('SELECT cursor FROM remote_cursors WHERE device=? AND epoch=?')
          .get(remote.store.id, epoch)?.cursor,
        baseline,
      );
    } finally {
      hubRows.close();
    }
    const beforeResume = received.length;
    remoteText = 'Laptop replay resumed';
    changes.get('Laptop')!({ nativeId, scope: 'messages' });
    await transcript.getByText('Laptop replay resumed', { exact: true }).waitFor();
    await until(
      () => received.slice(beforeResume).includes('message.updated'),
      'incremental replay resumed after catalog baseline',
    );
    const rows = hubPage.getByTestId('session-row');
    const remoteRow = rows.and(hubPage.locator(`[data-session-id="${foreign.id}"]`));
    await hubPage.getByTestId('sidebar-filter-toggle').click();
    const deviceFilter = hubPage.getByRole('combobox', { name: '筛选设备' });
    await remoteRow.getByTestId('session-device').getByText('Laptop', { exact: true }).waitFor();
    assert.equal(
      await rows.getByTestId('session-device').getByText('中心设备', { exact: true }).count(),
      0,
      'Local center rows must omit redundant 中心设备 badge in sidebar',
    );
    await deviceFilter.click();
    await hubPage.locator(`[role="option"][data-value="${remote.store.id}"]`).click();
    assert.equal(await rows.count(), 1);
    await hubPage.getByRole('button', { name: '设备', exact: true }).click();
    await hubPage.getByRole('button', { name: '重命名', exact: true }).click();
    await hubPage.getByRole('textbox', { name: '设备名称', exact: true }).fill('Mac Laptop');
    await hubPage.getByRole('button', { name: '保存', exact: true }).click();
    await hubPage.getByText('Mac Laptop · 在线', { exact: true }).waitFor();
    await hubPage.getByRole('button', { name: '关闭' }).click();
    await remoteRow
      .getByTestId('session-device')
      .getByText('Mac Laptop', { exact: true })
      .waitFor();
    await hubPage
      .getByRole('main')
      .getByTestId('session-device')
      .getByText('Mac Laptop', { exact: true })
      .waitFor();
    assert.equal(await deviceFilter.getAttribute('data-value'), remote.store.id);
    await deviceFilter.click();
    await hubPage.locator('[role="option"][data-value="center"]').click();
    await remoteRow.waitFor({ state: 'hidden' });
    assert.equal(await rows.count(), 1);
    await deviceFilter.click();
    await hubPage.locator('[role="option"][data-value="all"]').click();
    const replayFrom = lastCursor;
    stop();
    const centerId = center.store.id;
    const remoteId = remote.store.id;
    const centerPort = Number(new URL(center.url).port);
    await center.server.close();
    centerClosed = true;
    remoteText = 'Laptop changed offline';
    changes.get('Laptop')!({ nativeId, scope: 'messages' });
    await delay(1000);
    // A fresh center has no list warm-up and recovers the device identity and operation route from disk.
    center = await startFederatedDevice(
      adapter('Hub'),
      join(root, 'hub'),
      'Hub',
      'local-profile',
      centerPort,
    );
    centerClosed = false;
    assert.equal(center.store.id, centerId);
    await until(() => center.hub.online(remoteId), 'node reconnected');
    assert.equal(
      (await center.client.devices()).devices.find((d) => d.id === remoteId)?.name,
      'Mac Laptop',
    );
    await transcript.getByText('Laptop changed offline', { exact: true }).waitFor();
    assert.equal((await center.client.read(foreign.id)).messages[0].text, 'Laptop changed offline');
    const replayed: string[] = [];
    const stopReplay = center.client.subscribe((event) => replayed.push(event.type), {
      session: foreign.id,
      after: replayFrom,
    });
    t.after(stopReplay);
    await until(() => replayed.includes('message.updated'), 'offline event replayed');
    assert.equal((await center.client.operation(op)).state, 'completed');
    assert.ok(changes.has('Laptop'));
    await verifyRemoteSubmission({
      hubPage,
      transcript,
      client: center.client,
      sessionId: foreign.id,
      photo,
      delayedInput,
      delayedTurnId,
      imageKey,
      getRequestId: () => delayedRequestId,
      publishHistory: () => changes.get('Laptop')!({ nativeId, scope: 'messages' }),
      remoteMessages,
      releaseThumbnail,
    });
    await verifyFederatedWorkspace({
      t,
      center,
      remote,
      nativeId,
      foreignId: foreign.id,
      hubSessionId: catalog.sessions.find((session) => !session.device)!.id,
      hubMessages,
      remoteMessages,
      setRemoteListFails: (fails) => {
        remoteListFails = fails;
      },
    });
  },
);

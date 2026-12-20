import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { editorValue, waitForEditorValue } from './fixtures/editor.ts';
import { PierClient, pierMcpServers } from '../packages/sdk/src/index.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Adapter, Message, NativeChange, NativeSession } from '../packages/core/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { DeviceHub, remoteSession } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';

async function until(check: () => boolean, label: string) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (check()) return;
    await delay(50);
  }
  throw new Error('Timeout: ' + label);
}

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
    async function setup(directory: string, title: string, source: string, port = 0) {
      const journal = new SendJournal(directory);
      const store = new DevicesStore(directory, title);
      const hub = new DeviceHub(store);
      const service = new FederatedService(
        [{ adapter: adapter(title), source }],
        () => true,
        hub,
        journal,
      );
      const node = new DeviceNode(store, service, journal);
      const server = buildServer({
        service,
        journal,
        hub,
        node,
        webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
      });
      const url = await server.listen({ host: '127.0.0.1', port });
      await node.start();
      return {
        journal,
        store,
        hub,
        service,
        node,
        server,
        url,
        client: new PierClient({ baseUrl: url, token: journal.token }),
      };
    }
    let center = await setup(join(root, 'hub'), 'Hub', 'local-profile');
    const remote = await setup(join(root, 'node'), 'Laptop', 'remote-profile');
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
    center = await setup(join(root, 'hub'), 'Hub', 'local-profile', centerPort);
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
    // A legacy node may acknowledge before the native input has been written.
    const acknowledgedSend = hubPage.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/messages'),
    );
    const copies = transcript.getByTestId('unlinked-copies');
    await copies.getByText('2 条已发送记录缺少消息标识，查看本地副本').waitFor();
    await copies.locator('summary').click();
    await copies.locator('p').nth(1).waitFor();
    assert.deepEqual(
      await copies
        .locator('p')
        .allTextContents()
        .then((texts) => texts.sort()),
      ['held remote', 'hello remote'],
    );
    await copies.getByRole('button', { name: '移除本地副本' }).first().click();
    await copies.getByText('1 条已发送记录缺少消息标识，查看本地副本').waitFor();
    await copies.locator('summary').click();
    const preview = transcript.getByTestId('submission-preview');
    await hubPage.getByTestId('reply-input').fill(delayedInput);
    await hubPage.getByLabel('选择回复图片').setInputFiles(photo);
    const draftPhoto = hubPage.locator('.composer').getByAltText(photo.name, { exact: true });
    await draftPhoto.waitFor();
    await draftPhoto.evaluate((image: HTMLImageElement) => image.decode());
    const localSrc = await draftPhoto.getAttribute('src');
    assert.ok(localSrc?.startsWith('data:image/png;'));
    await hubPage.evaluate((filename) => {
      const probe = { frames: 0, blank: 0, stopped: false };
      Object.assign(window, { thumbnailHandoff: probe });
      function sample() {
        if (probe.stopped) return;
        probe.frames++;
        if (
          ![...document.images].some(
            (image) =>
              image.alt === filename &&
              image.complete &&
              image.naturalWidth > 0 &&
              image.getClientRects().length,
          )
        )
          probe.blank++;
        requestAnimationFrame(sample);
      }
      document
        .querySelector('[data-testid="send"]')
        ?.addEventListener('click', () => requestAnimationFrame(sample), {
          capture: true,
          once: true,
        });
    }, photo.name);
    await hubPage.getByTestId('send').click();
    assert.equal((await (await acknowledgedSend).json()).turnId, delayedTurnId);
    await preview.getByText('已发送，回执未能关联原生消息').waitFor();
    assert.equal(await transcript.getByText(delayedInput, { exact: true }).count(), 1);
    assert.equal(await preview.getByAltText(photo.name).getAttribute('src'), localSrc);
    assert.ok(
      !(await center.client.read(foreign.id)).messages.some(
        (message) => message.turnId === delayedTurnId,
      ),
    );
    // A cold cache had not seen this turn. Its opening input predates the implicit steer.
    remoteMessages.push(
      {
        id: 'earlier',
        sourceMessageId: 'unrelated',
        role: 'user',
        turnId: delayedTurnId,
        text: 'earlier prompt',
      },
      {
        id: 'earlier-image',
        sourceMessageId: 'unrelated',
        role: 'user',
        turnId: delayedTurnId,
        text: 'old.png',
        presentation: { kind: 'attachment', imageSource: 'input', name: 'old.png' },
      },
    );
    changes.get('Laptop')!({ nativeId, scope: 'messages' });
    const earlier = transcript.locator('[data-message-id="earlier"]');
    await earlier.waitFor();
    assert.equal(await earlier.locator('img[data-image-source="local"]').count(), 0);
    assert.equal(await preview.count(), 1);
    assert.equal(await preview.getByAltText(photo.name).getAttribute('src'), localSrc);
    assert.ok(delayedRequestId);
    assert.notEqual(delayedRequestId, 'unrelated');
    const thumbnailRequest = hubPage.waitForRequest((r) => r.url().includes('/images/' + imageKey));
    remoteMessages.push(
      {
        id: 'native-input',
        sourceMessageId: delayedRequestId,
        role: 'user',
        turnId: delayedTurnId,
        text: delayedInput,
      },
      {
        id: 'native-input-photo',
        sourceMessageId: delayedRequestId,
        role: 'user',
        turnId: delayedTurnId,
        text: photo.name,
        presentation: { kind: 'attachment', imageKey, imageSource: 'input', name: photo.name },
      },
    );
    changes.get('Laptop')!({ nativeId, scope: 'messages' });
    await preview.waitFor({ state: 'detached' });
    const prompt = transcript.locator('[data-message-id="native-input"]');
    const thumbnail = prompt.getByTestId('turn-images').getByAltText(photo.name);
    await thumbnailRequest;
    await thumbnail.waitFor();
    assert.equal(await thumbnail.getAttribute('data-image-source'), 'local');
    assert.equal(await thumbnail.getAttribute('src'), localSrc);
    releaseThumbnail();
    await prompt.locator('img[data-image-source="native"]').waitFor();
    assert.equal(
      await thumbnail.evaluate(
        (image: HTMLImageElement) => image.complete && image.naturalWidth > 0,
      ),
      true,
    );
    const sampled = await hubPage.evaluate(() => {
      const probe = (
        window as Window & {
          thumbnailHandoff?: { frames: number; blank: number; stopped: boolean };
        }
      ).thumbnailHandoff;
      if (!probe) throw new Error('Thumbnail handoff probe was not installed');
      probe.stopped = true;
      return probe;
    });
    assert.ok(sampled.frames > 0);
    assert.equal(sampled.blank, 0);
    assert.equal(await transcript.getByText(delayedInput, { exact: true }).count(), 1);
    // An MCP launched on the paired node follows the same center route as one on the hub.
    const hubSession = catalog.sessions.find((s) => !s.device)!;
    async function connectMcp(host: typeof center, access: 'read' | 'read-write') {
      const servers = pierMcpServers({
        access,
        command: process.execPath,
        args: [fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url))],
        env: { PIER_STATE_DIR: host.journal.directory, PIER_PORT: new URL(host.url).port },
      });
      const client = new Client({ name: 'workspace-test', version: '1' });
      t.after(() => client.close());
      await client.connect(new StdioClientTransport({ ...servers.pier_sessions, stderr: 'pipe' }));
      return client;
    }
    const readOnly = await connectMcp(remote, 'read');
    assert.deepEqual((await readOnly.listTools()).tools.map((tool) => tool.name).sort(), [
      'provider_models',
      'providers_list',
      'session_read',
      'session_shares_list',
      'session_wait',
      'sessions_find',
      'workspace_devices',
    ]);
    const inventory = await remote.client.workspaceDevices();
    assert.ok(inventory.changed);
    assert.equal(inventory.workspaceId, center.store.id);
    assert.deepEqual(
      inventory.devices.map(({ id, role, online, sessionCount }) => ({
        id,
        role,
        online,
        sessionCount,
      })),
      [
        { id: center.store.id, role: 'center', online: true, sessionCount: 1 },
        { id: remoteId, role: 'node', online: true, sessionCount: 1 },
      ],
    );
    assert.deepEqual(
      (
        await readOnly.callTool({
          name: 'workspace_devices',
          arguments: { ifRevision: inventory.revision },
        })
      ).structuredContent,
      { changed: false, revision: inventory.revision },
    );
    assert.deepEqual(
      (await remote.client.find('Hub')).sessions,
      [],
      'local SDK find stays scoped to the local catalog',
    );
    const centerMatches = await remote.client.findWorkspaceSessions('Hub', {
      deviceId: center.store.id,
    });
    assert.ok(centerMatches.changed);
    assert.deepEqual(
      centerMatches.sessions.map(({ id }) => id),
      [hubSession.id],
    );
    const nodeMatches = await remote.client.findWorkspaceSessions('Laptop', { deviceId: remoteId });
    assert.ok(nodeMatches.changed);
    assert.deepEqual(
      nodeMatches.sessions.map(({ id }) => id),
      [foreign.id],
    );
    const published = center.store.get(remoteId)!;
    center.store.snapshot(remoteId, published.sessions, published.issues);
    assert.deepEqual(
      await remote.client.findWorkspaceSessions('Laptop', {
        deviceId: remoteId,
        ifRevision: nodeMatches.revision,
      }),
      { changed: false, revision: nodeMatches.revision },
      'publishing identical catalog data keeps the revision',
    );
    const firstPage = await remote.client.findWorkspaceSessions(nativeId, { limit: 1 });
    assert.ok(firstPage.changed && firstPage.nextCursor);
    const secondPage = await remote.client.findWorkspaceSessions(nativeId, {
      limit: 1,
      cursor: firstPage.nextCursor,
    });
    assert.ok(secondPage.changed);
    assert.equal(secondPage.nextCursor, undefined);
    assert.deepEqual(
      new Set([...firstPage.sessions, ...secondPage.sessions].map(({ id }) => id)),
      new Set([hubSession.id, foreign.id]),
    );
    await assert.rejects(
      remote.client.findWorkspaceSessions(nativeId, {
        deviceId: remoteId,
        cursor: firstPage.nextCursor,
      }),
      { code: 'invalid_search_cursor' },
    );
    const centerRead = await remote.client.readWorkspaceConversation(hubSession.id);
    assert.ok(centerRead.changed);
    assert.equal(centerRead.conversation.session.id, hubSession.id);
    const foundThroughNode = await readOnly.callTool({
      name: 'sessions_find',
      arguments: { query: nativeId },
    });
    assert.match(JSON.stringify(foundThroughNode.structuredContent), new RegExp(hubSession.id));
    assert.match(JSON.stringify(foundThroughNode.structuredContent), new RegExp(foreign.id));
    await readOnly.close();
    const nodeMcp = await connectMcp(remote, 'read-write');
    const hubMcp = await connectMcp(center, 'read-write');
    const sentRequestId = randomUUID();
    const upward = await nodeMcp.callTool({
      name: 'session_send',
      arguments: {
        sessionId: hubSession.id,
        text: 'from Laptop to Hub',
        requestId: sentRequestId,
      },
    });
    assert.equal(upward.isError, undefined);
    assert.equal(hubMessages.at(-1)?.text, 'from Laptop to Hub');
    const operation = await nodeMcp.callTool({
      name: 'operation_get',
      arguments: { requestId: sentRequestId },
    });
    assert.equal(
      (operation.structuredContent as { state?: string } | undefined)?.state,
      'completed',
    );
    const downward = await hubMcp.callTool({
      name: 'session_send',
      arguments: {
        sessionId: foreign.id,
        text: 'from Hub to Laptop',
        requestId: randomUUID(),
      },
    });
    assert.equal(downward.isError, undefined);
    assert.equal(remoteMessages.at(-1)?.text, 'from Hub to Laptop');
    const readThroughNode = await nodeMcp.callTool({
      name: 'session_read',
      arguments: { sessionId: foreign.id },
    });
    assert.match(JSON.stringify(readThroughNode.structuredContent), /from Hub to Laptop/);
    await nodeMcp.close();
    await hubMcp.close();
    remoteListFails = true;
    // Reconnect exchanges the last published catalog, including its observed source health.
    await remote.client.refreshCatalog();
    center.hub.disconnect(remoteId);
    await until(() => !center.hub.online(remoteId), 'source test disconnect');
    await until(() => center.hub.online(remoteId), 'source test reconnect');
    const partialCatalog = await center.client.list();
    assert.ok(
      partialCatalog.sessions.some((session) => session.id === foreign.id),
      'a failed source must not erase its last complete catalog',
    );
    assert.ok(
      partialCatalog.issues.some(
        (issue) => issue.agent === 'codex' && issue.message.includes('Laptop'),
      ),
    );
    assert.deepEqual(
      await center.client.findWorkspaceSessions('Hub', {
        deviceId: center.store.id,
        ifRevision: centerMatches.revision,
      }),
      { changed: false, revision: centerMatches.revision },
      'another device failing does not affect this device page',
    );
    const stale = await center.client.findWorkspaceSessions('Laptop', {
      deviceId: remoteId,
      ifRevision: nodeMatches.revision,
    });
    assert.ok(stale.changed);
    assert.equal(stale.issues[0]?.deviceId, remoteId);
    assert.equal(stale.sessions[0]?.device?.sourceUnavailable, true);
    remoteListFails = false;
    await center.client.revokeDevice(remoteId);
    await until(() => !center.hub.online(remoteId), 'device revoked');
    await assert.rejects(center.client.read(foreign.id), { code: 'session_not_found' });
    const remaining = await center.client.workspaceDevices({ ifRevision: inventory.revision });
    assert.ok(remaining.changed);
    assert.deepEqual(
      remaining.devices.map(({ id }) => id),
      [center.store.id],
    );
    const removed = await center.client.findWorkspaceSessions('Laptop', {
      deviceId: remoteId,
      ifRevision: stale.revision,
    });
    assert.ok(removed.changed);
    assert.deepEqual(removed.sessions, []);
  },
);

test(
  'pinned HTTPS pairing authenticates the hub before sending credentials and connects over WSS',
  { timeout: 30000 },
  async (t) => {
    const { execFileSync } = await import('node:child_process');
    const { readFile } = await import('node:fs/promises');
    const { createServer } = await import('node:https');
    const { certificatePin, pairRequest } = await import('../apps/daemon/src/device-tls.ts');
    const { joinHub } = await import('../apps/daemon/src/device-pairing.ts');
    const root = await mkdtemp(join(tmpdir(), 'pier-device-tls-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(root, 'key.pem'),
        '-out',
        join(root, 'cert.pem'),
        '-subj',
        '/CN=localhost',
        '-days',
        '1',
      ],
      { stdio: 'ignore' },
    );
    const key = await readFile(join(root, 'key.pem'));
    const cert = await readFile(join(root, 'cert.pem'));
    let delivered = 0;
    const impostor = createServer({ key, cert }, (_req, res) => {
      delivered++;
      res.end('{}');
    });
    await new Promise<void>((resolve) => impostor.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => impostor.close(() => resolve())));
    const address = impostor.address();
    assert.ok(address && typeof address !== 'string');
    await assert.rejects(
      pairRequest(
        `https://127.0.0.1:${address.port}`,
        { secret: 'must-not-arrive' },
        'A'.repeat(43),
      ),
    );
    assert.equal(delivered, 0);
    async function setup(dir: string, center: boolean) {
      const journal = new SendJournal(dir);
      const store = new DevicesStore(dir, center ? 'Hub' : 'Node');
      const hub = new DeviceHub(store, center ? certificatePin(cert) : undefined);
      const adapter: Adapter = {
        agent: 'codex',
        async list() {
          return [];
        },
        async lookup() {
          throw new Error('unexpected lookup');
        },
        async read() {
          throw new Error('unexpected read');
        },
        async send() {
          throw new Error('unexpected send');
        },
      };
      const service = new FederatedService([{ adapter, source: dir }], () => true, hub, journal);
      const node = new DeviceNode(store, service, journal);
      const server = buildServer({
        service,
        journal,
        hub,
        node,
        ...(center && { tls: { key, cert } }),
      });
      const url = await server.listen({ host: '127.0.0.1', port: 0 });
      await node.start();
      return { journal, store, hub, node, server, url };
    }
    const hub = await setup(join(root, 'hub'), true);
    const node = await setup(join(root, 'node'), false);
    t.after(async () => {
      await hub.server.close();
      await node.server.close();
    });
    // Issue through the same API as the UI, without disabling TLS verification globally.
    const invite = await hub.server.inject({
      method: 'POST',
      url: '/api/devices/invitation',
      headers: { authorization: `Bearer ${hub.journal.token}` },
      payload: { origin: hub.url },
    });
    assert.equal(invite.statusCode, 200);
    const link = invite.json().link as string;
    assert.equal(new URL(link).searchParams.get('pin'), certificatePin(cert));
    await joinHub(node.store, link);
    await node.node.start();
    await until(() => hub.hub.online(node.store.id), 'pinned WSS connection');
    assert.equal(node.node.status(), 'connected');
    await hub.hub.revoke(node.store.id);
    await until(() => node.node.status() === 'revoked', 'revoked node acknowledges status');
    await node.node.leaveRevoked();
    assert.equal(node.store.joined(), undefined);
  },
);

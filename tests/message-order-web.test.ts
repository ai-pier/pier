import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Adapter, Message, NativeChange, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { checkSyncCard } from './fixtures/sync-card.ts';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC',
  'base64',
);

test(
  'two-image steer stays before its delta over SSE, reload and history handoff in each theme',
  { timeout: 60000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-steer-'));
    const nativeId = 'steer',
      turnId = 'turn';
    const start = Date.now() - 124000;
    const time = (seconds: number) => new Date(start + seconds * 1000).toISOString();
    const session: NativeSession = {
      nativeId,
      title: '插话顺序',
      cwd: state,
      updatedAt: time(0),
      activity: { state: 'running', since: time(0) },
    };
    const text = '相同内容的插话需要独立的消息标识。'.repeat(5);
    function tool(id: string, from: number, to: number): Message {
      return {
        id,
        turnId,
        role: 'tool',
        text: '',
        at: time(from),
        completedAt: time(to),
        presentation: { kind: 'tool', name: id, status: 'completed' },
      };
    }
    const messages: Message[] = [
      { id: 'original', sourceMessageId: 'original', turnId, role: 'user', text, at: time(0) },
      tool('one', 1, 60),
      {
        id: 'comment',
        turnId,
        role: 'assistant',
        text: '第一条进度',
        phase: 'commentary',
        at: time(61),
      },
      tool('two', 62, 70),
    ];
    let publish!: (change: NativeChange) => void;
    const requests: string[] = [];
    const liveInputs: { itemId: string; inputId: string }[] = [];
    const adapter: Adapter = {
      agent: 'codex',
      supportsImageInput: true,
      supportsTurnDelivery: true,
      async observe(notify) {
        publish = notify;
        return () => {};
      },
      async list() {
        return [session];
      },
      async lookup() {
        return session;
      },
      async read() {
        return {
          session,
          messages: messages.slice(),
          steerableTurnId: turnId,
          turns: [
            { id: turnId, status: 'running', startedAt: time(0), liveInputs: liveInputs.slice() },
          ],
          access: { mode: 'reply' },
        };
      },
      async readImage() {
        return png;
      },
      async send(id, body, images, _settings, context) {
        assert.equal(id, nativeId);
        assert.equal(body, text);
        assert.equal(images?.length, 2);
        assert.ok(context);
        assert.deepEqual(context.delivery, { mode: 'steer', turnId });
        assert.ok(context.requestId);
        requests.push(context.requestId);
        return requests.length === 1
          ? { nativeId, turnId, clientMessageId: context.requestId }
          : { nativeId, turnId };
      },
    };
    const journal = new SendJournal(state);
    const server = buildServer({
      service: new PierService([{ adapter, source: 'sample' }], () => true),
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    t.after(async () => {
      await server.close();
      await rm(state, { recursive: true, force: true });
    });
    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    page.setDefaultTimeout(7000);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(url + '/#token=' + journal.token);
    await page.getByTestId('session-row').filter({ hasText: session.title }).click();
    const thread = page.getByTestId('transcript');
    await thread.getByText('第一条进度').waitFor();
    async function sendPhotos() {
      await page.getByTestId('reply-input').fill(text);
      await page
        .getByLabel('选择图片或文件')
        .setInputFiles(
          ['one.png', 'two.png'].map((name) => ({ name, mimeType: 'image/png', buffer: png })),
        );
      await page.getByAltText('two.png').waitFor();
      await page.getByTestId('send').click();
    }
    await sendPhotos();
    await thread.getByText('已发送，同步中…').waitFor();
    const [inputId] = requests;
    assert.ok(inputId);
    assert.equal(journal.operation(inputId).state, 'completed');
    const delta = {
      turnId,
      inputId,
      itemId: 'a',
      observerId: 'first',
      fromStart: true,
      text: [
        '## 整体进度',
        '',
        '**新的回答** 已收到。',
        '',
        '| 能力 | 当前状态 |',
        '| --- | --- |',
        '| 记录同步 | 进行中 |',
        '',
        '- 检查消息顺序',
        '',
        '```text',
        'status: syncing',
        '```',
      ].join('\n'),
    };
    const live = page.waitForResponse(
      (r) =>
        r.url().includes('/live') &&
        r.request().method() === 'GET' &&
        r.ok() &&
        r
          .json()
          .then((data) => data.messages.some((m: { inputId?: string }) => m.inputId === inputId)),
    );
    publish({ nativeId, scope: 'messages', liveText: delta });
    await live;
    await page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
    assert.equal(await thread.getByText('新的回答').count(), 0);
    const pending = thread.getByTestId('unlinked-outputs');
    const preview = thread.getByTestId('submission-preview');
    await pending.getByText('有 1 条新回复正在同步').waitFor();
    await pending.locator('.flow-sync-toggle').click();
    await pending.getByText('新的回答').waitFor();
    assert.equal(await thread.locator('.flow-exchange').getByText('新的回答').count(), 0);
    await pending.locator('.flow-sync-toggle').click();
    async function refreshSentDraftTimestamp() {
      await page.evaluate(() => {
        for (const key of Object.keys(localStorage)) {
          if (!key.startsWith('ai-pier.draft.sent:')) continue;
          const raw = localStorage.getItem(key);
          if (!raw) continue;
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          parsed.submittedAt = Date.now();
          localStorage.setItem(key, JSON.stringify(parsed));
        }
      });
    }
    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => localStorage.setItem('ai-pier.theme', value), theme);
      // Keep the 15s sync grace window fresh across reloads so slow CI runners do not race wall time.
      await refreshSentDraftTimestamp();
      await page.reload();
      await page.locator('html[data-theme="' + theme + '"]').waitFor();
      for (const width of [360, 390, 1440]) {
        await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
        await preview.getByText('已发送，同步中…').waitFor();
        await pending.waitFor();
        await preview.getByAltText('two.png').waitFor();
        const photos = preview.locator('img');
        assert.equal(await photos.count(), 2);
        await photos.evaluateAll((nodes) =>
          Promise.all(nodes.map((node) => (node as HTMLImageElement).decode())),
        );
        assert.equal(await thread.getByText('新的回答').count(), 0);
        await checkSyncCard(page, pending, 'unlinked-outputs', async () => {
          await pending.getByRole('heading', { name: '整体进度' }).waitFor();
          await pending.getByRole('table').getByText('记录同步').waitFor();
          assert.equal(await pending.locator('strong').textContent(), '新的回答');
          assert.equal(await pending.getByRole('listitem').textContent(), '检查消息顺序');
          assert.equal(
            (await pending.locator('pre code').textContent())?.trim(),
            'status: syncing',
          );
        });
      }
    }
    await refreshSentDraftTimestamp();
    const input: Message = {
      id: 'second',
      sourceMessageId: inputId,
      turnId,
      role: 'user',
      text,
      at: time(100),
    };
    messages.push(input);
    publish({ nativeId, scope: 'messages', changedTurn: turnId });
    const partial = thread.getByTestId('submission-attachments');
    await partial.getByAltText('two.png').waitFor();
    await partial.getByText('图片已发送，同步中…').waitFor();
    assert.equal(await partial.locator('img').count(), 2);
    assert.equal(await preview.count(), 0);
    await refreshSentDraftTimestamp();
    await page.reload();
    await partial.getByAltText('one.png').waitFor();
    assert.equal(await partial.locator('img').count(), 2);
    for (const key of ['a', 'b'])
      messages.push({
        ...input,
        id: 'attachment-' + key,
        text: '图',
        presentation: {
          kind: 'attachment',
          imageSource: 'input',
          name: key,
          imageKey: key.repeat(64),
        },
      });
    publish({ nativeId, scope: 'messages', changedTurn: turnId });
    const group = thread.locator('[data-exchange="second"]');
    await group.getByText('正在同步记录…').waitFor();
    await partial.waitFor({ state: 'detached' });
    await pending.waitFor({ state: 'detached' });
    await thread.getByTestId('submission-preview').waitFor({ state: 'detached' });
    assert.equal(await group.locator('.flow-user img').count(), 2);
    await page.reload();
    await group.getByText('新的回答').waitFor();
    messages.push({
      id: 'answer',
      turnId,
      sourceMessageId: 'a',
      role: 'assistant',
      text: '新的回答',
      phase: 'commentary',
      at: time(110),
    });
    publish({ nativeId, scope: 'messages', changedTurn: turnId });
    await group.locator('[data-message-id="answer"]').waitFor();
    await group.getByText('正在同步记录…').waitFor({ state: 'detached' });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => localStorage.setItem('ai-pier.theme', value), theme);
      await page.reload();
      await page.locator('html[data-theme="' + theme + '"]').waitFor();
      for (const width of [360, 390, 1440]) {
        await page.setViewportSize({ width, height: 850 });
        await group.locator('img[data-image-source="native"]').nth(1).waitFor();
        assert.equal(await thread.getByText('新的回答').count(), 1);
        assert.deepEqual(
          await group
            .locator('[data-testid="message"]')
            .evaluateAll((nodes) => nodes.map((el) => el.getAttribute('data-message-id'))),
          ['second', 'answer'],
        );
        const old = thread.locator('[data-message-id="original"]');
        await old.hover();
        for (const bubble of [old, group.locator('.flow-user')]) {
          const stamp = bubble.locator('time');
          assert.match(await stamp.innerText(), /^\d\d:\d\d$/);
          const bounds = await stamp.evaluate((el) => {
            const r = el.getBoundingClientRect(),
              parent = el.closest('.flow-exchange')!.getBoundingClientRect();
            return {
              left: r.left,
              right: r.right,
              start: parent.left,
              end: parent.right,
              opacity: getComputedStyle(el).opacity,
            };
          });
          t.diagnostic(JSON.stringify({ theme, width, ...bounds }));
          assert.ok(
            bounds.left >= bounds.start && bounds.right <= bounds.end && bounds.right <= width,
          );
          assert.equal(bounds.opacity, '1');
        }
        assert.equal(await thread.locator('.flow-work-clock').count(), 0);
        assert.equal(await page.locator('.flow-running-clock').count(), 1);
        assert.equal(await thread.getByText('本段用时 59s').count(), 1);
        assert.equal(await page.locator('[data-running-bar]').getByText('本轮用时').count(), 1);
        assert.equal(await thread.getByTestId('submission-preview').count(), 0);
        assert.equal(
          await page.evaluate(
            () =>
              Object.keys(localStorage).filter((k) => k.startsWith('ai-pier.draft.sent:')).length +
              Object.keys(sessionStorage).filter((k) => k.startsWith('ai-pier.draft.sent:')).length,
          ),
          0,
        );
        await thread.evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }));
        const bubble = await group.locator('.flow-user').boundingBox();
        assert.ok(bubble);
        await page.mouse.move(bubble.x + bubble.width / 2, bubble.y + bubble.height / 2);
        const inView = await group.getByText('新的回答').evaluate((el) => {
          const frame = el.closest('[data-testid="transcript"]')!.getBoundingClientRect(),
            answer = el.getBoundingClientRect();
          return answer.top >= frame.top && answer.bottom <= frame.bottom;
        });
        assert.equal(inView, true);
      }
    }
    // A later observer only saw a fragment from the earlier exchange.
    const earlier = thread.locator('[data-exchange="original"]');
    const oldOutput = '迟到的首段输出';
    publish({
      nativeId,
      scope: 'messages',
      liveText: { turnId, itemId: 'old', observerId: 'late', fromStart: false, text: oldOutput },
    });
    await pending.waitFor();
    assert.equal(await group.getByText(oldOutput).count(), 0);
    await page.reload();
    await pending.waitFor();
    await group.getByText('新的回答').waitFor();
    assert.equal(await group.getByText(oldOutput).count(), 0);
    liveInputs.push({ itemId: 'old', inputId: 'original' });
    publish({ nativeId, scope: 'messages', changedTurn: turnId });
    await earlier.getByText(oldOutput).waitFor();
    assert.equal(await group.getByText(oldOutput).count(), 0);
    assert.equal(await pending.count(), 0);
    messages.splice(messages.indexOf(input), 0, {
      id: 'old-answer',
      sourceMessageId: 'old',
      turnId,
      role: 'assistant',
      text: oldOutput,
      phase: 'commentary',
    });
    publish({ nativeId, scope: 'messages', changedTurn: turnId });
    await earlier.locator('[data-message-id="old-answer"]').waitFor();
    assert.equal(await thread.getByText(oldOutput).count(), 1);
    assert.equal(requests.length, 1);
    // An old device acknowledges an explicit steer only by its existing turn.
    // Even identical text and file count cannot take ownership of these photos.
    // While the target turn is still active, the submission stays in awaiting-record instead of prematurely downgrading to unlinked.
    await sendPhotos();
    await preview.waitFor();
    await thread
      .getByTestId('submission-phase-awaiting-record')
      .getByText('已插入当前轮，等待会话记录')
      .waitFor();
    const nextId = requests[1];
    assert.ok(nextId && nextId !== inputId);
    assert.equal(journal.operation(nextId).state, 'completed');
    await page.reload();
    await preview.waitFor();
    await thread
      .getByTestId('submission-phase-awaiting-record')
      .getByText('已插入当前轮，等待会话记录')
      .waitFor();
    await preview.getByAltText('two.png').waitFor();
    assert.equal(await preview.locator('img').count(), 2);
    assert.equal(await group.locator('img[data-image-source="local"]').count(), 0);
    const nextInput = { ...input, id: 'third', sourceMessageId: nextId };
    messages.push(nextInput);
    for (const key of ['c', 'd'])
      messages.push({
        ...nextInput,
        id: 'photo-' + key,
        text: key,
        presentation: {
          kind: 'attachment',
          imageSource: 'input',
          name: key,
          imageKey: key.repeat(64),
        },
      });
    publish({ nativeId, scope: 'messages', changedTurn: turnId });
    const third = thread.locator('[data-exchange="third"]');
    await third.locator('img[data-image-source="native"]').nth(1).waitFor();
    await preview.waitFor({ state: 'detached' });
    await page.reload();
    await third.locator('img[data-image-source="native"]').nth(1).waitFor();
    assert.equal(await preview.count(), 0);
    assert.equal(await thread.getByText('新的回答').count(), 1);
    assert.equal(await group.getByText('新的回答').count(), 1);
    assert.equal(await third.getByText('新的回答').count(), 0);
    assert.equal(requests.length, 2);
    assert.deepEqual(errors, []);
  },
);

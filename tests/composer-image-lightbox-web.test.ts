import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { chromium } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  type Adapter,
  type Message,
  type NativeChange,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, Buffer.from(data)]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBytes, Buffer.from(data), crc]);
}

function createSolidPng(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
  accent: readonly [number, number, number],
): Buffer {
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowOffset + 1 + x * 4;
      const inCard =
        x >= width * 0.14 && x <= width * 0.86 && y >= height * 0.2 && y <= height * 0.8;
      const c = inCard ? accent : rgb;
      raw[px] = c[0];
      raw[px + 1] = c[1];
      raw[px + 2] = c[2];
      raw[px + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

function createFixtureHarness() {
  const now = new Date().toISOString();
  const mainId = '33333333-3333-4333-8333-333333333333';
  const messages: Message[] = [
    { id: 'm1', role: 'user', text: '请帮我核对页面样式与截图细节。', at: now },
    { id: 'm2', role: 'assistant', text: '好的，请把最新截图贴到输入框里。', at: now },
  ];
  const mainSession: NativeSession = {
    nativeId: mainId,
    title: '输入框图片灯箱回归会话',
    cwd: '/tmp/pier-lightbox-project',
    updatedAt: now,
    activity: { state: 'idle' },
  };

  let publish: ((change: NativeChange) => void) | undefined;
  let holdSend = false;
  let releaseSend: (() => void) | undefined;

  const adapter: Adapter = {
    agent: 'codex',
    supportsImageInput: true,
    async list() {
      return [mainSession];
    },
    async lookup(nativeId) {
      if (nativeId === mainId) return mainSession;
      throw new Error('not found: ' + nativeId);
    },
    async read(nativeId) {
      if (nativeId !== mainId) throw new Error('not found: ' + nativeId);
      return {
        session: mainSession,
        messages: [...messages],
        access: { mode: 'reply' },
      };
    },
    async create(cwd, text) {
      return { nativeId: mainId, cwd, text } as unknown as { nativeId: string };
    },
    async send(nativeId, text, _images, _settings, context) {
      if (holdSend) {
        await new Promise<void>((resolveSend) => {
          releaseSend = resolveSend;
        });
      }
      messages.push({
        id: `u-${messages.length + 1}`,
        role: 'user',
        text,
        at: new Date().toISOString(),
        sourceMessageId: context?.requestId,
      });
      publish?.({ nativeId, scope: 'messages' });
      return { nativeId };
    },
    async observe(listener) {
      publish = listener;
      return () => {
        publish = undefined;
      };
    },
  };

  return {
    adapter,
    mainSession,
    setHoldSend(value: boolean) {
      holdSend = value;
    },
    flushHeldSend() {
      releaseSend?.();
      releaseSend = undefined;
      holdSend = false;
    },
  };
}

test(
  'composer, pending submission, and new-session draft thumbnails open shared lightbox cleanly',
  { timeout: 60_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-composer-lightbox-'));
    t.after(() => rm(state, { recursive: true, force: true }));
    const fixture = createFixtureHarness();
    const service = new PierService(
      [{ adapter: fixture.adapter, source: 'lightbox-fixture' }],
      () => true,
    );
    const listed = (await service.list()).sessions;
    const mainPublicId = listed.find((s) => s.nativeId === fixture.mainSession.nativeId)!.id;
    const journal = new SendJournal(state);
    const server = buildServer({
      journal,
      service,
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => server.close());
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1280, height: 860 },
    });
    page.setDefaultTimeout(8000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const shotOne = createSolidPng(360, 220, [24, 34, 54], [59, 130, 246]);
    const shotTwo = createSolidPng(280, 240, [20, 44, 38], [16, 185, 129]);

    await page.goto(
      `${base}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(mainPublicId)}`,
    );
    await page.getByTestId('reply-input').waitFor();

    // 1. Reply Composer: attach two images and open lightbox gallery
    await page.locator('.composer input[type="file"]').setInputFiles([
      { name: 'layout-before.png', mimeType: 'image/png', buffer: shotOne },
      { name: 'layout-after.png', mimeType: 'image/png', buffer: shotTwo },
    ]);

    const draftImgs = page.locator('.draft-photos .draft-photo-preview img');
    await draftImgs.nth(1).waitFor();
    assert.equal(await draftImgs.count(), 2);

    const previewCursor = await page
      .locator('.draft-photos .draft-photo-preview')
      .first()
      .evaluate((el) => getComputedStyle(el).cursor);
    assert.equal(previewCursor, 'zoom-in');

    await page.getByRole('button', { name: '查看 layout-before.png' }).click();
    const dialog = page.getByRole('dialog', { name: '图片预览' });
    await dialog.waitFor();
    assert.ok(
      await dialog.evaluate((el) => el.matches(':modal') && !!el.closest('[data-pier-ui]')),
      'lightbox dialog must be modal and scoped inside [data-pier-ui]',
    );
    await dialog.locator('.turn-image-bar').getByText('1 / 2').waitFor();
    const firstImg = dialog.getByRole('img', { name: 'layout-before.png' });
    await firstImg.waitFor();
    assert.ok(
      await firstImg.evaluate((el) => (el as HTMLImageElement).naturalWidth === 360),
      'first image must decode at full resolution',
    );

    // ArrowRight switches to second image; Previous button returns to first
    await page.keyboard.press('ArrowRight');
    await dialog.locator('.turn-image-bar').getByText('2 / 2').waitFor();
    await dialog.getByRole('img', { name: 'layout-after.png' }).waitFor();

    await dialog.getByRole('button', { name: '上一张' }).click();
    await dialog.locator('.turn-image-bar').getByText('1 / 2').waitFor();

    // Double-click zooms in and resets back to 1x
    const viewport = dialog.locator('.turn-image-viewport');
    assert.equal(await viewport.getAttribute('data-zoom'), '1');
    await firstImg.dblclick();
    await page.waitForFunction(
      () =>
        Number(document.querySelector('.turn-image-viewport')?.getAttribute('data-zoom') ?? '1') >
        1,
    );
    await firstImg.dblclick();
    await page.waitForFunction(
      () =>
        Number(document.querySelector('.turn-image-viewport')?.getAttribute('data-zoom') ?? '0') ===
        1,
    );

    // Escape closes the lightbox
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });

    // Clicking second thumbnail opens directly at 2 / 2; clicking backdrop closes
    await page.getByRole('button', { name: '查看 layout-after.png' }).click();
    await dialog.locator('.turn-image-bar').getByText('2 / 2').waitFor();
    await viewport.click({ position: { x: 8, y: 8 } });
    await dialog.waitFor({ state: 'detached' });

    // Clicking × removes first image WITHOUT opening the lightbox
    await page.getByRole('button', { name: '移除 layout-before.png' }).click();
    assert.equal(await dialog.count(), 0);
    assert.equal(await page.locator('.draft-photos .draft-photo').count(), 1);
    await page.getByRole('button', { name: '查看 layout-after.png' }).waitFor();

    // 2. Disabled / in-flight submission: thumbnail remains clickable to zoom!
    fixture.setHoldSend(true);
    await page.getByTestId('reply-input').click();
    await page.getByTestId('reply-input').fill('发送中查看图片细节');
    await page.getByTestId('send').click();

    const submissionPreviewBtn = page
      .locator('.submission-photos')
      .getByRole('button', { name: '查看 layout-after.png' });
    await submissionPreviewBtn.waitFor();
    assert.equal(await submissionPreviewBtn.isDisabled(), false);
    await submissionPreviewBtn.click();
    await dialog.waitFor();
    await dialog.getByRole('img', { name: 'layout-after.png' }).waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });

    fixture.flushHeldSend();
    await page.getByText('发送中查看图片细节').first().waitFor();

    // 3. NewSession home composer: thumbnails render with preview lightbox & independent remove
    await page.getByTestId('sidebar-new-chat').click();
    const home = page.getByTestId('home-composer');
    await home.waitFor();

    await home.locator('input[type="file"]').setInputFiles([
      { name: 'home-one.png', mimeType: 'image/png', buffer: shotOne },
      { name: 'home-two.png', mimeType: 'image/png', buffer: shotTwo },
    ]);

    const homePhotos = home.locator('.new-session-photos');
    await homePhotos.getByText('home-one.png').waitFor();
    await homePhotos.getByText('home-two.png').waitFor();
    assert.equal(await homePhotos.locator('img').count(), 2);

    await homePhotos.getByRole('button', { name: '查看 home-one.png' }).click();
    await dialog.waitFor();
    await dialog.locator('.turn-image-bar').getByText('1 / 2').waitFor();
    await page.keyboard.press('ArrowRight');
    await dialog.locator('.turn-image-bar').getByText('2 / 2').waitFor();
    await dialog.getByRole('img', { name: 'home-two.png' }).waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });

    // Removing in NewSession does not trigger lightbox
    await homePhotos.getByRole('button', { name: '移除 home-one.png' }).click();
    assert.equal(await dialog.count(), 0);
    assert.equal(await homePhotos.locator('li').count(), 1);
    await homePhotos.getByText('home-two.png').waitFor();

    assert.deepEqual(pageErrors, [], 'zero uncaught page errors');
  },
);

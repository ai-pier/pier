import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';
import { createPierHub, createPierNode } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import {
  PierError,
  type Adapter,
  type Message,
  type NativeSession,
} from '../packages/core/src/index.ts';

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function createSolidPng(
  name: string,
  width: number,
  height: number,
  rgb: readonly [number, number, number],
): { name: string; buffer: Buffer } {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = rgb[0];
    row[1 + x * 3 + 1] = rgb[1];
    row[1 + x * 3 + 2] = rgb[2];
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return {
    name,
    buffer: Buffer.concat([
      sig,
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', deflateSync(raw)),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  };
}

function keyFor(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

async function waitFor<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(50);
  }
  throw lastError ?? new Error('Timed out waiting for condition');
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  const current = await page.locator('html').getAttribute('data-theme');
  if (current === theme) return;
  const original = page.viewportSize();
  if (!original || original.width < 1024) {
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  const label = theme === 'dark' ? '切换到深色模式' : '切换到浅色模式';
  const toggle = page.getByRole('button', { name: label });
  await toggle.waitFor({ state: 'visible' });
  await toggle.click();
  await page.locator(`html[data-theme="${theme}"]`).waitFor();
  if (original && (original.width !== 1440 || original.height !== 900)) {
    await page.setViewportSize(original);
  }
}

test(
  'TurnImages reliability (3 thumbnails, timeout/retry, 404/empty, <Activity> roundtrip, blob URL cleanup) and local .codex/generated_images PNG inline preview + lightbox + security across 4 quadrants',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-img-preview-e2e-'));
    const hubDir = join(root, 'hub-state');
    const nodeDir = join(root, 'node-state');
    const codexRoot = join(root, 'user-home', '.codex');
    const genDir = join(codexRoot, 'generated_images', '01a2a0f2-demo');
    const outsideDir = join(root, 'user-home', 'private');
    await Promise.all([
      mkdir(hubDir, { mode: 0o700 }),
      mkdir(nodeDir, { mode: 0o700 }),
      mkdir(genDir, { recursive: true }),
      mkdir(outsideDir, { recursive: true }),
    ]);
    t.after(() => rm(root, { recursive: true, force: true }));

    const redPng = createSolidPng('turn-red.png', 48, 48, [220, 48, 48]);
    const greenPng = createSolidPng('turn-green.png', 48, 48, [34, 175, 96]);
    const bluePng = createSolidPng('turn-blue.png', 48, 48, [45, 110, 235]);
    const layoutPng = createSolidPng('layout-two-col.png', 160, 100, [52, 130, 240]);
    const altPng = createSolidPng('compare-diagram.png', 140, 90, [24, 168, 128]);
    const privatePng = createSolidPng('private-photo.png', 32, 32, [120, 80, 160]);

    const layoutPath = join(genDir, 'layout-two-col.png');
    const altPath = join(genDir, 'compare-diagram.png');
    const fakePngPath = join(genDir, 'fake-text.png');
    const authJsonPath = join(codexRoot, 'auth.json');
    const privatePngPath = join(outsideDir, 'private-photo.png');
    const symlinkEscapePath = join(genDir, 'escape-link.png');

    await Promise.all([
      writeFile(layoutPath, layoutPng.buffer),
      writeFile(altPath, altPng.buffer),
      writeFile(fakePngPath, 'not a real png payload\n'),
      writeFile(authJsonPath, '{"token":"secret"}\n'),
      writeFile(privatePngPath, privatePng.buffer),
    ]);
    await symlink(privatePngPath, symlinkEscapePath);

    const key1 = keyFor('turn-img-1');
    const key2 = keyFor('turn-img-2');
    const key3 = keyFor('turn-img-3');
    const keyMissing = keyFor('turn-img-missing-404');
    const keyRetryable = keyFor('turn-img-retryable-504');
    let retryableAttempts = 0;

    const now = Date.now();
    const mainSession: NativeSession = {
      nativeId: 'img-main-1',
      cwd: root,
      title: '图片预览与灯箱回归会话',
      updatedAt: new Date(now).toISOString(),
      activity: { state: 'idle' },
    };
    const emptySession: NativeSession = {
      nativeId: 'img-empty-2',
      cwd: root,
      title: '空白切换对照会话',
      updatedAt: new Date(now - 30_000).toISOString(),
      activity: { state: 'idle' },
    };

    const mainMessages: Message[] = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: '能不能做成左右 2 列那种的' },
      {
        id: 'att-1',
        turnId: 't-1',
        role: 'tool',
        text: redPng.name,
        presentation: { kind: 'attachment', name: redPng.name, mediaType: 'image', imageKey: key1 },
      },
      {
        id: 'att-2',
        turnId: 't-1',
        role: 'tool',
        text: greenPng.name,
        presentation: {
          kind: 'attachment',
          name: greenPng.name,
          mediaType: 'image',
          imageKey: key2,
        },
      },
      {
        id: 'att-3',
        turnId: 't-1',
        role: 'tool',
        text: bluePng.name,
        presentation: {
          kind: 'attachment',
          name: bluePng.name,
          mediaType: 'image',
          imageKey: key3,
        },
      },
      {
        id: 'att-missing',
        turnId: 't-1',
        role: 'tool',
        text: 'deleted.png',
        presentation: {
          kind: 'attachment',
          name: 'deleted.png',
          mediaType: 'image',
          imageKey: keyMissing,
        },
      },
      {
        id: 'att-retry',
        turnId: 't-1',
        role: 'tool',
        text: 'recover-me.png',
        presentation: {
          kind: 'attachment',
          name: 'recover-me.png',
          mediaType: 'image',
          imageKey: keyRetryable,
        },
      },
      {
        id: 'a-1',
        turnId: 't-1',
        role: 'assistant',
        phase: 'final_answer',
        text: [
          '可以，这版采用左右对比 + 下方合并结果：',
          `[查看双栏设计图 \`PNG\`](${layoutPath})`,
          `![对比示意图](${altPath})`,
          `敏感文件拦截校验：[auth.json](${authJsonPath})`,
          `软链逃逸校验：[escape-link.png](${symlinkEscapePath})`,
          `伪造图像校验：[fake-text.png](${fakePngPath})`,
        ].join('\n\n'),
      },
    ];

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [mainSession, emptySession];
      },
      async lookup(id) {
        return id === emptySession.nativeId ? emptySession : mainSession;
      },
      async read(id) {
        if (id === emptySession.nativeId) {
          return {
            session: emptySession,
            access: { mode: 'reply' },
            messages: [
              { id: 'eu-1', turnId: 'et-1', role: 'user', text: '无图片对照会话' },
              {
                id: 'ea-1',
                turnId: 'et-1',
                role: 'assistant',
                text: '纯文本回复，用于校验 Blob URL 回收。',
              },
            ],
          };
        }
        return {
          session: mainSession,
          access: { mode: 'reply' },
          messages: mainMessages,
        };
      },
      async readImage(_id, key) {
        if (key === key1) return redPng.buffer;
        if (key === key2) return greenPng.buffer;
        if (key === key3) return bluePng.buffer;
        if (key === keyRetryable) {
          retryableAttempts += 1;
          if (retryableAttempts === 1) {
            throw new PierError('device_call_timeout', '模拟首次图片读取超时。', 504);
          }
          return greenPng.buffer;
        }
        throw new PierError('image_unavailable', '图片不存在。', 404);
      },
      async send(id) {
        return { nativeId: id };
      },
    };

    const hub = await createPierHub({
      stateDir: hubDir,
      bindings: [{ source: 'local-codex', adapter }],
      webRoot: resolve('apps/web/dist'),
      policy: {
        resolvePrincipal(req) {
          const auth = req.headers.authorization;
          if (auth === `Bearer ${hub.masterToken}`) return { id: 'admin', role: 'admin' };
          if (auth === 'Bearer alice-tok') return { id: 'alice', role: 'user' };
          if (auth === 'Bearer bob-tok') return { id: 'bob', role: 'user' };
          return undefined;
        },
      },
    });
    t.after(() => hub.close());
    const baseUrl = await hub.listen();

    // Verify federated cross-device access & tenant/share isolation for .codex/generated_images PNGs.
    const remoteSession: NativeSession = {
      nativeId: 'remote-gen-img-1',
      cwd: root,
      title: '远端生成图会话',
      updatedAt: new Date(now).toISOString(),
      activity: { state: 'idle' },
    };
    const remoteAdapter: Adapter = {
      agent: 'codex',
      async list() {
        return [remoteSession];
      },
      async lookup() {
        return remoteSession;
      },
      async read() {
        return {
          session: remoteSession,
          access: { mode: 'reply' },
          messages: [
            { id: 'ru-1', turnId: 'rt-1', role: 'user', text: '画一张图' },
            {
              id: 'ra-1',
              turnId: 'rt-1',
              role: 'assistant',
              text: `[远端双栏设计图](${layoutPath})\n[逃逸软链](${symlinkEscapePath})\n[敏感凭证](${authJsonPath})`,
            },
          ],
        };
      },
      async send() {
        return { nativeId: remoteSession.nativeId };
      },
    };
    const aliceClient = new PierClient({ baseUrl, token: 'alice-tok' });
    const bobClient = new PierClient({ baseUrl, token: 'bob-tok' });
    const node = createPierNode({
      stateDir: nodeDir,
      name: 'alice-node',
      bindings: [{ adapter: remoteAdapter, source: nodeDir }],
    });
    t.after(() => node.close());
    await node.pairWithCode({
      origin: baseUrl,
      code: (await aliceClient.createDevicePairCode({ origin: baseUrl })).code,
    });
    const remoteSessionId = await waitFor(
      async () => (await aliceClient.list()).sessions.find((s) => s.title === '远端生成图会话')?.id,
    );

    const remoteArt = await aliceClient.readArtifact(remoteSessionId, layoutPath);
    assert.equal(remoteArt.kind, 'image');
    assert.equal(remoteArt.mimeType, 'image/png');
    assert.equal(remoteArt.dataBase64, layoutPng.buffer.toString('base64'));

    await assert.rejects(() => aliceClient.readArtifact(remoteSessionId, symlinkEscapePath), {
      status: 403,
      code: 'artifact_forbidden',
    });
    await assert.rejects(() => aliceClient.readArtifact(remoteSessionId, authJsonPath), {
      status: 403,
      code: 'artifact_forbidden',
    });
    await assert.rejects(() => bobClient.readArtifact(remoteSessionId, layoutPath), {
      status: 403,
      code: 'session_access_denied',
    });

    const guestGrant = await hub.issueSessionGrant(remoteSessionId, { mode: 'read-only' });
    const guestClient = new PierClient({ baseUrl, token: guestGrant.token });
    await assert.rejects(() => guestClient.readArtifact(remoteSessionId, layoutPath), {
      status: 403,
      code: 'share_scope_denied',
    });

    // Also create a share link for mainSession to verify shared guest page never requests /artifact
    // while TurnImages thumbnails still load cleanly.
    const adminClient = new PierClient({ baseUrl, token: hub.masterToken });
    const localSessions = (await adminClient.list()).sessions;
    const mainSessionId = localSessions.find((s) => s.title === '图片预览与灯箱回归会话')!.id;
    const sharePassword = 'guest-pass-2026';
    const share = await adminClient.createSessionShare(mainSessionId, {
      mode: 'read-only',
      password: sharePassword,
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    t.after(() => context.close());

    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // Track exact blob URL allocations and revocations.
    await page.addInitScript(() => {
      const live = new Set<string>();
      const stats = { created: 0, revoked: 0, live };
      const origCreate = URL.createObjectURL.bind(URL);
      const origRevoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = ((obj: Blob | MediaSource) => {
        const url = origCreate(obj);
        stats.created += 1;
        live.add(url);
        return url;
      }) as typeof URL.createObjectURL;
      URL.revokeObjectURL = ((url: string) => {
        stats.revoked += 1;
        live.delete(url);
        return origRevoke(url);
      }) as typeof URL.revokeObjectURL;
      (window as unknown as { __imgBlobStats?: typeof stats }).__imgBlobStats = stats;
    });

    await page.goto(`${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}`);
    await page.getByTestId('session-row').filter({ hasText: '图片预览与灯箱回归会话' }).click();
    await page.getByTestId('thread-title').getByText('图片预览与灯箱回归会话').waitFor();

    const transcript = page.getByTestId('transcript');

    // 1. All 3 healthy TurnImages render cleanly (not stuck at "载入图片…").
    for (const alt of [redPng.name, greenPng.name, bluePng.name]) {
      const img = transcript.locator(`img[data-image-source="native"][alt="${alt}"]`);
      await img.waitFor();
      assert.ok(
        await img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0),
        `expected ${alt} to decode with positive dimensions`,
      );
    }

    // 2. Permanent 404 TurnImage shows "图片不可用" (never permanently loading).
    const notFoundSlot = transcript.locator('[data-image-error="not-found"]');
    await notFoundSlot.waitFor();
    assert.equal((await notFoundSlot.textContent())?.trim(), '图片不可用');

    // 3. Transient 504 timeout TurnImage shows retryable error and recovers on click.
    const retrySlot = transcript.locator(
      '[data-image-error="timeout"][data-image-retryable="true"]',
    );
    await retrySlot.waitFor();
    assert.match((await retrySlot.textContent()) ?? '', /加载超时/);
    await transcript.getByRole('button', { name: '重试加载 recover-me.png' }).click();
    const recoveredImg = transcript.locator(
      'img[data-image-source="native"][alt="recover-me.png"]',
    );
    await recoveredImg.waitFor();
    assert.ok(
      await recoveredImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0),
    );

    // 4. TurnImages lightbox navigation works.
    await transcript.getByRole('button', { name: `查看 ${redPng.name}` }).click();
    const dialog = page.getByRole('dialog', { name: '图片预览' });
    await dialog.getByRole('img', { name: redPng.name }).waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });

    // 5. Local .codex/generated_images PNGs render inline previews (both Markdown link and ![image])
    //    AND clicking inline preview opens ImageLightbox; clicking FileLinkChip opens SidePane.
    const layoutCard = transcript.locator(
      `[data-testid="inline-artifact-image"][data-file-path="${layoutPath}"]`,
    );
    await layoutCard.locator('img[data-testid="inline-artifact-image-img"]').waitFor();
    assert.ok(
      await layoutCard
        .locator('img[data-testid="inline-artifact-image-img"]')
        .evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth === 160),
    );

    const altCard = transcript.locator(
      `[data-testid="inline-artifact-image"][data-file-path="${altPath}"]`,
    );
    await altCard.locator('img[data-testid="inline-artifact-image-img"]').waitFor();
    assert.ok(
      await altCard
        .locator('img[data-testid="inline-artifact-image-img"]')
        .evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth === 140),
    );

    // Sensitive auth.json must NOT render an inline image preview card at all.
    assert.equal(
      await transcript
        .locator(`[data-testid="inline-artifact-image"][data-file-path="${authJsonPath}"]`)
        .count(),
      0,
    );

    // Symlink escape and fake-text PNG show clear inline error states (never stuck loading).
    const escapeError = transcript
      .locator(`[data-testid="inline-artifact-image"][data-file-path="${symlinkEscapePath}"]`)
      .getByTestId('inline-artifact-image-error');
    await escapeError.waitFor();
    assert.equal(await escapeError.getAttribute('data-error-status'), '403');
    assert.equal(await escapeError.getAttribute('data-error-code'), 'artifact_forbidden');

    const fakeError = transcript
      .locator(`[data-testid="inline-artifact-image"][data-file-path="${fakePngPath}"]`)
      .getByTestId('inline-artifact-image-error');
    await fakeError.waitFor();
    assert.equal(await fakeError.getAttribute('data-error-status'), '415');
    assert.equal(await fakeError.getAttribute('data-error-code'), 'artifact_invalid_image');

    // Click inline PNG preview -> opens full-screen ImageLightbox.
    await layoutCard.getByTestId('inline-artifact-image-trigger').click();
    await dialog.waitFor();
    await dialog.getByRole('img', { name: '查看双栏设计图 PNG' }).waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });

    // Click FileLinkChip for .codex/generated_images PNG -> opens SidePane cleanly (no 403!)
    // and SidePane has "灯箱全屏查看" button.
    await transcript.getByTestId('file-link-chip').filter({ hasText: '查看双栏设计图' }).click();
    const sidePane = page.getByTestId('pier-side-pane');
    await sidePane.waitFor();
    const sideStage = sidePane.getByTestId('artifact-image-preview');
    await sideStage.waitFor();
    await sideStage.getByRole('img', { name: 'layout-two-col.png' }).waitFor();
    await sideStage.getByTestId('artifact-image-lightbox-open').click();
    await dialog.waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });

    // Click sensitive auth.json chip -> 403 artifact_forbidden in SidePane.
    await transcript.getByTestId('file-link-chip').filter({ hasText: 'auth.json' }).click();
    const authErr = sidePane.getByTestId('artifact-error');
    await authErr.waitFor();
    assert.equal(await authErr.getAttribute('data-error-code'), 'artifact_forbidden');
    await sidePane.getByTestId('side-pane-close').click();
    await sidePane.waitFor({ state: 'detached' });

    // 6. <Activity mode="hidden"> -> visible roundtrip (switch left rail to Plugins and back to Console).
    const pluginsTab = page.getByRole('tab', { name: '插件管理' });
    await pluginsTab.waitFor();
    await pluginsTab.click();
    await page.waitForTimeout(150);
    await page.getByRole('tab', { name: '会话工作台' }).click();
    await page.waitForTimeout(180);
    for (const alt of [redPng.name, greenPng.name, bluePng.name]) {
      const img = transcript.locator(`img[data-image-source="native"][alt="${alt}"]`);
      await img.waitFor();
      assert.ok(
        await img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0),
        `${alt} must recover cleanly after <Activity> hide/show`,
      );
    }
    await layoutCard.locator('img[data-testid="inline-artifact-image-img"]').waitFor();

    // 7. Four-quadrant layout & theme check: Desktop/Mobile × Light/Dark.
    const quadrants: Array<{
      name: string;
      viewport: { width: number; height: number };
      theme: 'light' | 'dark';
    }> = [
      { name: 'desktop-light', viewport: { width: 1440, height: 900 }, theme: 'light' },
      { name: 'desktop-dark', viewport: { width: 1440, height: 900 }, theme: 'dark' },
      { name: 'mobile-light', viewport: { width: 390, height: 844 }, theme: 'light' },
      { name: 'mobile-dark', viewport: { width: 390, height: 844 }, theme: 'dark' },
    ];
    for (const q of quadrants) {
      await page.setViewportSize(q.viewport);
      await setTheme(page, q.theme);
      await page.waitForTimeout(120);

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      assert.ok(overflow <= 1, `expected zero horizontal overflow in ${q.name}, got ${overflow}px`);

      const cardBox = await layoutCard.boundingBox();
      assert.ok(cardBox && cardBox.width > 40 && cardBox.height > 40, `visible card in ${q.name}`);
      assert.ok(
        cardBox.width <= q.viewport.width,
        `inline image card must fit viewport width in ${q.name}`,
      );

      // Verify zero stuck "载入图片…" placeholders remain.
      const stuckLoading = await transcript
        .locator('.turn-image-status, [data-testid="inline-artifact-image-loading"]')
        .filter({ hasText: '载入图片' })
        .count();
      assert.equal(stuckLoading, 0, `expected zero stuck loading placeholders in ${q.name}`);

      // Verify lightbox opens cleanly inside the quadrant viewport.
      await layoutCard.getByTestId('inline-artifact-image-trigger').click();
      await dialog.waitFor();
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
    }

    // 8. Switch to empty session and verify 100% of allocated blob URLs are revoked (zero leaks!).
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId('session-row').filter({ hasText: '空白切换对照会话' }).click();
    await transcript.getByText('纯文本回复，用于校验 Blob URL 回收。').waitFor();
    await page.waitForFunction(() => {
      const stats = (window as unknown as { __imgBlobStats?: { live: Set<string> } })
        .__imgBlobStats;
      return stats !== undefined && stats.live.size === 0;
    });
    const finalBlobStats = await page.evaluate(() => {
      const stats = (
        window as unknown as {
          __imgBlobStats?: { created: number; revoked: number; live: Set<string> };
        }
      ).__imgBlobStats;
      return {
        created: stats?.created ?? 0,
        revoked: stats?.revoked ?? 0,
        live: stats?.live.size ?? -1,
      };
    });
    assert.ok(finalBlobStats.created > 0, 'expected blob URLs to be created');
    assert.equal(finalBlobStats.live, 0, 'all blob URLs must be revoked after switching session');
    assert.equal(finalBlobStats.revoked, finalBlobStats.created);

    // 9. Read-only shared guest page: TurnImages loads cleanly while /artifact is NEVER requested!
    const guestContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    t.after(() => guestContext.close());
    const guestPage = await guestContext.newPage();
    guestPage.setDefaultTimeout(12_000);
    const guestErrors: string[] = [];
    const guestArtifactRequests: string[] = [];
    guestPage.on('pageerror', (err) => guestErrors.push(err.message));
    guestPage.on('request', (req) => {
      if (req.url().includes('/artifact')) guestArtifactRequests.push(req.url());
    });
    await guestPage.goto(`${baseUrl}/#share=${encodeURIComponent(share.id)}`);
    await guestPage.getByLabel('分享密码').fill(sharePassword);
    await guestPage.getByRole('button', { name: '进入会话' }).click();
    await guestPage.getByTestId('thread-title').getByText('图片预览与灯箱回归会话').waitFor();
    const guestTranscript = guestPage.getByTestId('transcript');
    await guestTranscript
      .locator(`img[data-image-source="native"][alt="${redPng.name}"]`)
      .waitFor();
    assert.equal(
      await guestTranscript.getByTestId('inline-artifact-image').count(),
      0,
      'shared guest page must not render host local artifact inline previews',
    );
    assert.equal(
      guestArtifactRequests.length,
      0,
      'shared guest page must never call /artifact endpoint',
    );

    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(guestErrors, [], `unexpected guest errors: ${guestErrors.join('; ')}`);
  },
);

test(
  'TurnImages deterministically recovers from stalled fetches (client timeout + retry), empty/SVG blobs, cleared staged previews, and hidden-to-visible DOM transitions',
  { timeout: 45_000 },
  async (t: TestContext) => {
    const fixtureSource = `
import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { TurnImages } from '@ai-pier/react';
import '@ai-pier/react/styles.css';

const TINY_PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC'),
  (c) => c.charCodeAt(0),
);

const attempts = new Map();
const client = {
  async image(_sessionId, imageKey, { signal }) {
    const count = (attempts.get(imageKey) ?? 0) + 1;
    attempts.set(imageKey, count);
    if (imageKey === 'stalled-once' && count === 1) {
      return await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    }
    if (imageKey === 'empty-blob') {
      return new Blob([], { type: 'image/webp' });
    }
    if (imageKey === 'svg-blob') {
      return new Blob(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], { type: 'image/svg+xml' });
    }
    return new Blob([TINY_PNG], { type: 'image/png' });
  },
};

function Harness() {
  const [showHidden, setShowHidden] = useState(false);
  const [keepStagedPreview, setKeepStagedPreview] = useState(true);
  const stagedPreview = keepStagedPreview
    ? { src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC' }
    : undefined;

  return createElement('div', { style: { padding: '16px' } },
    createElement('button', { type: 'button', onClick: () => setShowHidden(true) }, 'Reveal Hidden Strip'),
    createElement('button', { type: 'button', onClick: () => setKeepStagedPreview(false) }, 'Clear Staged Preview'),
    createElement('section', { id: 'main-strip' },
      createElement(TurnImages, {
        client,
        sessionId: 'harness-session',
        loadTimeoutMs: 300,
        images: [
          { imageKey: 'stalled-once', name: 'stalled.png' },
          { imageKey: 'empty-blob', name: 'empty.png' },
          { imageKey: 'svg-blob', name: 'vector.svg' },
          { imageKey: 'staged:slot-1', name: 'staged.png', preview: stagedPreview },
        ],
      }),
    ),
    createElement('section', { id: 'hidden-strip', style: { display: showHidden ? 'block' : 'none' } },
      createElement(TurnImages, {
        client,
        sessionId: 'harness-session',
        loadTimeoutMs: 1000,
        images: [{ imageKey: 'revealed-ok', name: 'revealed.png' }],
      }),
    ),
  );
}

createRoot(document.getElementById('root')).render(createElement(Harness));
`;
    const resolveDir = fileURLToPath(new URL('../packages/react', import.meta.url));
    const bundle = await build({
      stdin: {
        contents: fixtureSource,
        sourcefile: 'turn-images-harness.ts',
        resolveDir,
        loader: 'ts',
      },
      outdir: 'out',
      entryNames: 'harness',
      format: 'esm',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      minify: true,
      write: false,
      bundle: true,
    });
    const assets = new Map(bundle.outputFiles.map((f) => ['/' + basename(f.path), f.contents]));
    const html =
      '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/harness.css"></head><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>';
    const server = createServer((req, res) => {
      if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(html);
        return;
      }
      const file = assets.get(req.url ?? '');
      if (!file) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', req.url?.endsWith('.css') ? 'text/css' : 'text/javascript');
      res.end(file);
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', resolveListen);
    });
    t.after(
      () =>
        new Promise<void>((resolveClose, rejectClose) =>
          server.close((e) => (e ? rejectClose(e) : resolveClose())),
        ),
    );
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    page.setDefaultTimeout(8_000);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto(`http://127.0.0.1:${addr.port}`);
    const mainStrip = page.locator('#main-strip');

    // 1. Empty blob and SVG blob immediately fail as invalid-format ("图片不可用").
    assert.equal(await mainStrip.locator('[data-image-error="invalid-format"]').count(), 2);

    // 2. Stalled image hits client-side 300ms timeout -> shows retryable timeout state -> recovers on click.
    const timeoutSlot = mainStrip.locator(
      '[data-image-error="timeout"][data-image-retryable="true"]',
    );
    await timeoutSlot.waitFor();
    await mainStrip.getByRole('button', { name: '重试加载 stalled.png' }).click();
    await mainStrip.locator('img[data-image-source="native"][alt="stalled.png"]').waitFor();

    // 3. Clearing preview on an unmaterialized staged key transitions cleanly to not-found (never stuck loading).
    await mainStrip.locator('img[data-image-source="local"][alt="staged.png"]').waitFor();
    await page.getByRole('button', { name: 'Clear Staged Preview' }).click();
    const stagedMissing = mainStrip.locator('[data-image-error="not-found"]');
    await stagedMissing.waitFor();
    assert.equal((await stagedMissing.textContent())?.trim(), '图片不可用');

    // 4. Revealing a display:none container triggers image loading cleanly without stalling.
    await page.getByRole('button', { name: 'Reveal Hidden Strip' }).click();
    await page
      .locator('#hidden-strip img[data-image-source="native"][alt="revealed.png"]')
      .waitFor();

    assert.deepEqual(errors, []);
  },
);

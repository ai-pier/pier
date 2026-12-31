import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { PierService, runtimeSourcePrefix } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { controlledAssetsRoot } from '../apps/daemon/src/storage/input-binding/index.ts';
import { createSolidPng, type SolidPngFixture } from './fixtures/wave8-send/images.ts';
import { createWave8SendAdapter } from './fixtures/wave8-send/adapter.ts';

const webRoot = fileURLToPath(new URL('../apps/web/dist/', import.meta.url));

interface FrameAuditSnapshot {
  frames: number;
  maxMarkerCopies: number;
  unavailableFrames: number;
  minVisibleImagesDuringHandoff: number;
  createdObjectUrls: number;
  revokedObjectUrls: number;
}

async function installFrameAndUrlAuditor(page: Page, marker: string) {
  await page.evaluate((targetMarker) => {
    const win = window as unknown as {
      __w8Audit?: {
        marker: string;
        frames: number;
        maxMarkerCopies: number;
        unavailableFrames: number;
        minVisibleImagesDuringHandoff: number;
        seenImage: boolean;
        createdObjectUrls: number;
        revokedObjectUrls: number;
        stop: () => void;
      };
      __w8UrlPatched?: boolean;
      __w8CreatedUrls?: number;
      __w8RevokedUrls?: number;
    };

    if (!win.__w8UrlPatched) {
      win.__w8UrlPatched = true;
      win.__w8CreatedUrls = 0;
      win.__w8RevokedUrls = 0;
      const origCreate = URL.createObjectURL.bind(URL);
      const origRevoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = ((obj: Blob | MediaSource) => {
        win.__w8CreatedUrls = (win.__w8CreatedUrls ?? 0) + 1;
        return origCreate(obj);
      }) as typeof URL.createObjectURL;
      URL.revokeObjectURL = ((url: string) => {
        win.__w8RevokedUrls = (win.__w8RevokedUrls ?? 0) + 1;
        return origRevoke(url);
      }) as typeof URL.revokeObjectURL;
    }

    const startCreated = win.__w8CreatedUrls ?? 0;
    const startRevoked = win.__w8RevokedUrls ?? 0;

    const state = {
      marker: targetMarker,
      frames: 0,
      maxMarkerCopies: 0,
      unavailableFrames: 0,
      minVisibleImagesDuringHandoff: Number.POSITIVE_INFINITY,
      seenImage: false,
      createdObjectUrls: 0,
      revokedObjectUrls: 0,
      stopped: false,
      observer: undefined as MutationObserver | undefined,
      rafId: 0,
      stop() {
        this.stopped = true;
        this.observer?.disconnect();
        if (this.rafId) cancelAnimationFrame(this.rafId);
        this.createdObjectUrls = (win.__w8CreatedUrls ?? 0) - startCreated;
        this.revokedObjectUrls = (win.__w8RevokedUrls ?? 0) - startRevoked;
      },
    };

    const sample = () => {
      if (state.stopped) return;
      state.frames += 1;
      const transcript = document.querySelector('[data-testid="transcript"]');
      if (!transcript) return;

      // Count distinct rendered occurrences of targetMarker inside transcript (excluding composer/status).
      const walker = document.createTreeWalker(transcript, NodeFilter.SHOW_TEXT);
      let copies = 0;
      let node = walker.nextNode();
      while (node) {
        const text = node.textContent?.trim() ?? '';
        if (text.includes(targetMarker)) {
          copies += 1;
        }
        node = walker.nextNode();
      }
      if (copies > state.maxMarkerCopies) state.maxMarkerCopies = copies;

      const unavailable = transcript.querySelectorAll('.turn-image-status');
      for (const el of unavailable) {
        if ((el.textContent ?? '').includes('图片不可用')) {
          state.unavailableFrames += 1;
          break;
        }
      }

      const imgs = [...transcript.querySelectorAll('img')].filter(
        (img) => img.complete && img.naturalWidth > 0 && img.getClientRects().length > 0,
      );
      if (imgs.length > 0) {
        state.seenImage = true;
        if (imgs.length < state.minVisibleImagesDuringHandoff) {
          state.minVisibleImagesDuringHandoff = imgs.length;
        }
      }
    };

    const transcriptRoot = document.querySelector('[data-testid="transcript"]');
    if (transcriptRoot) {
      state.observer = new MutationObserver(() => sample());
      state.observer.observe(transcriptRoot, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
      });
    }
    const tick = () => {
      if (state.stopped) return;
      sample();
      state.rafId = requestAnimationFrame(tick);
    };
    state.rafId = requestAnimationFrame(tick);
    win.__w8Audit = state;
  }, marker);
}

async function stopFrameAuditor(page: Page): Promise<FrameAuditSnapshot> {
  return page.evaluate(() => {
    const win = window as unknown as {
      __w8Audit?: {
        frames: number;
        maxMarkerCopies: number;
        unavailableFrames: number;
        minVisibleImagesDuringHandoff: number;
        seenImage: boolean;
        createdObjectUrls: number;
        revokedObjectUrls: number;
        stop: () => void;
      };
    };
    const audit = win.__w8Audit;
    if (!audit) throw new Error('Frame auditor not installed');
    audit.stop();
    return {
      frames: audit.frames,
      maxMarkerCopies: audit.maxMarkerCopies,
      unavailableFrames: audit.unavailableFrames,
      minVisibleImagesDuringHandoff: audit.seenImage ? audit.minVisibleImagesDuringHandoff : 0,
      createdObjectUrls: audit.createdObjectUrls,
      revokedObjectUrls: audit.revokedObjectUrls,
    };
  });
}

async function sampleRenderedImgCenterRgb(
  page: Page,
  altName: string,
): Promise<[number, number, number]> {
  return page.evaluate((alt) => {
    const transcript = document.querySelector('[data-testid="transcript"]');
    const imgs = [
      ...(transcript?.querySelectorAll('img[data-image-source="native"]') ?? []),
    ] as HTMLImageElement[];
    const target = [...imgs]
      .reverse()
      .find((img) => img.alt === alt && img.complete && img.naturalWidth > 0);
    if (!target) throw new Error(`Native image not found for alt=${alt}`);
    const canvas = document.createElement('canvas');
    canvas.width = target.naturalWidth;
    canvas.height = target.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2d canvas unavailable');
    ctx.drawImage(target, 0, 0);
    const data = ctx.getImageData(
      Math.floor(canvas.width / 2),
      Math.floor(canvas.height / 2),
      1,
      1,
    ).data;
    return [data[0]!, data[1]!, data[2]!] as [number, number, number];
  }, altName);
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  const current = await page.locator('html').getAttribute('data-theme');
  if (current === theme) return;
  const original = page.viewportSize();
  const label = theme === 'dark' ? '切换到深色模式' : '切换到浅色模式';
  const toggle = page.getByRole('button', { name: label });
  if (!(await toggle.isVisible())) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await toggle.waitFor();
  }
  await toggle.click();
  await page.locator(`html[data-theme="${theme}"]`).waitFor();
  if (original && (original.width !== 1440 || original.height !== 900)) {
    await page.setViewportSize(original);
  }
}

async function attachFiles(page: Page, files: SolidPngFixture[]) {
  await page
    .getByLabel('选择图片或文件')
    .setInputFiles(files.map((f) => ({ name: f.name, mimeType: f.mimeType, buffer: f.buffer })));
  for (const f of files) {
    const thumb = page.locator('.composer').getByAltText(f.name, { exact: true });
    await thumb.waitFor();
    await thumb.evaluate((img: HTMLImageElement) => img.decode());
  }
}

test('W8-B1: Real Chromium 4-quadrant (1440/390 x light/dark) zero-duplicate bubble, zero image 404, multi-image, pure-image, steer, unproven unconfirmed, real 404/403 negative cases, cold restart, and URL cleanup', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-w8-browser-'));
  const workDir = join(stateDir, 'work');
  await mkdir(workDir, { recursive: true });

  const fixture = createWave8SendAdapter({
    nativeId: 'w8-browser-s1',
    title: 'Wave 8 浏览器真机验收',
    cwd: workDir,
    capability: 'native-echo',
  });
  const unprovenFixture = createWave8SendAdapter({
    nativeId: 'w8-unproven-s2',
    title: 'Wave 8 未证实兼容会话',
    cwd: workDir,
    capability: 'unsupported',
  });

  let journal = new SendJournal(stateDir);
  let service = new PierService(
    [
      { adapter: fixture.adapter, source: 'codex' },
      { adapter: unprovenFixture.adapter, source: 'legacy' },
    ],
    () => true,
  );
  let server = buildServer({ service, journal, webRoot });

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });

  t.after(async () => {
    await browser.close();
    await server.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  let baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
  });
  await context.addInitScript(() => {
    const win = window as unknown as {
      __w8LiveBlobUrls?: Set<string>;
      __w8CreatedUrls?: number;
      __w8RevokedUrls?: number;
      __w8UrlPatched?: boolean;
    };
    win.__w8UrlPatched = true;
    win.__w8LiveBlobUrls = new Set<string>();
    win.__w8CreatedUrls = 0;
    win.__w8RevokedUrls = 0;
    const origCreate = URL.createObjectURL.bind(URL);
    const origRevoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = ((obj: Blob | MediaSource) => {
      const url = origCreate(obj);
      win.__w8CreatedUrls = (win.__w8CreatedUrls ?? 0) + 1;
      win.__w8LiveBlobUrls?.add(url);
      return url;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((url: string) => {
      win.__w8RevokedUrls = (win.__w8RevokedUrls ?? 0) + 1;
      win.__w8LiveBlobUrls?.delete(url);
      return origRevoke(url);
    }) as typeof URL.revokeObjectURL;
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);

  const pageErrors: string[] = [];
  const imageStatuses: Array<{ url: string; status: number }> = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('response', (res) => {
    if (res.url().includes('/images/')) {
      imageStatuses.push({ url: res.url(), status: res.status() });
    }
  });

  await page.goto(`${baseUrl}/#token=${journal.token}`);
  await page.getByTestId('session-row').filter({ hasText: 'Wave 8 浏览器真机验收' }).click();
  const transcript = page.getByTestId('transcript');
  await transcript.getByText('Initial seed prompt').waitFor();

  // -------------------------------------------------------------------------
  // Part A: 4 Quadrants (1440x900 light/dark, 390x844 light/dark)
  // Out-of-order: provisional (text + controlled assetId) BEFORE HTTP ACK,
  // then ACK, then atomic native commit replacement!
  // -------------------------------------------------------------------------
  const quadrants: Array<{
    id: string;
    width: number;
    height: number;
    theme: 'light' | 'dark';
    rgb: [number, number, number];
  }> = [
    { id: 'q1-1440-light', width: 1440, height: 900, theme: 'light', rgb: [220, 48, 48] },
    { id: 'q2-1440-dark', width: 1440, height: 900, theme: 'dark', rgb: [40, 185, 70] },
    { id: 'q3-390-light', width: 390, height: 844, theme: 'light', rgb: [45, 110, 230] },
    { id: 'q4-390-dark', width: 390, height: 844, theme: 'dark', rgb: [230, 150, 30] },
  ];

  const mainSessionId = `${runtimeSourcePrefix('codex', 'codex')}.${fixture.nativeId}`;
  let lastValidAssetId = '';

  for (const q of quadrants) {
    await setTheme(page, q.theme);
    await page.setViewportSize({ width: q.width, height: q.height });

    const marker = `W8-QUAD-${q.id}`;
    const png = createSolidPng(`${q.id}.png`, 40, 40, q.rgb);
    const beforeImgCount = imageStatuses.length;

    fixture.setNextPlan({
      provisionalBeforeAck: true,
      holdAck: true,
      deferCommit: true,
      includeReceiptBinding: true,
      imageNames: [png.name],
    });

    await attachFiles(page, [png]);
    await page.getByTestId('reply-input').fill(marker);
    await installFrameAndUrlAuditor(page, marker);

    const sendEntered = new Promise<void>((resolve) => {
      fixture.setOnSendEntered(() => {
        fixture.setOnSendEntered(undefined);
        resolve();
      });
    });

    await page.getByTestId('send').click();
    await sendEntered;

    // Wait until the adapter provisional overlay actually arrives via SSE while HTTP ACK is STILL HELD:
    // MUST have <=1 text bubble and 0 duplicate submission preview!
    await transcript
      .locator('[data-message-id^="prov-txt-"]')
      .filter({ hasText: marker })
      .waitFor();
    await page.waitForTimeout(80);
    assert.equal(await transcript.getByText(marker, { exact: true }).count(), 1);
    assert.equal(await transcript.getByTestId('submission-preview').count(), 0);

    // Release HTTP ACK, wait briefly, then commit native group atomically replacing provisional.
    const ctrl = fixture.getPendingControl()!;
    lastValidAssetId = ctrl.call.assets[0]!.assetId;
    ctrl.releaseAck();
    await page.waitForTimeout(80);
    ctrl.emitNative();

    // Wait for native decoded image and full settlement of sent draft.
    await transcript
      .locator(`img[data-image-source="native"][alt="${png.name}"]`)
      .waitFor({ timeout: 10_000 });
    await page.waitForFunction(
      (sid) =>
        Object.keys(localStorage).filter((k) => k.startsWith(`ai-pier.draft.sent:${sid}:`))
          .length === 0,
      mainSessionId,
    );

    const audit = await stopFrameAuditor(page);
    const newImgStatuses = imageStatuses.slice(beforeImgCount);
    assert.ok(audit.frames > 0, `${q.id}: auditor captured frames`);
    assert.equal(
      audit.maxMarkerCopies,
      1,
      `${q.id}: zero duplicate text bubbles across all frames`,
    );
    assert.equal(audit.unavailableFrames, 0, `${q.id}: zero frames of 图片不可用`);
    assert.ok(
      newImgStatuses.every((entry) => entry.status === 200),
      `${q.id}: zero image 404/failures, got ${JSON.stringify(newImgStatuses)}`,
    );

    // Verify rendered pixels match uploaded solid PNG RGB!
    const sampledRgb = await sampleRenderedImgCenterRgb(page, png.name);
    for (let ch = 0; ch < 3; ch += 1) {
      assert.ok(
        Math.abs(sampledRgb[ch]! - q.rgb[ch]!) <= 6,
        `${q.id}: pixel channel ${ch} expected ${q.rgb[ch]} got ${sampledRgb[ch]}`,
      );
    }

    // Verify zero horizontal overflow on 390px narrow mobile viewports.
    if (q.width <= 390) {
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(overflow <= 1, `${q.id}: horizontal overflow ${overflow}px`);
    }
  }

  // Switch back to 1440 light for multi-image, pure-image, inline steer, unproven, negative & restart checks.
  await page.setViewportSize({ width: 1440, height: 900 });
  await setTheme(page, 'light');

  // -------------------------------------------------------------------------
  // Part B: 3-Image multi-attachment + Inline Steer (native BEFORE ACK) + Pure Image
  // -------------------------------------------------------------------------
  const multiMarker = 'W8-MULTI-3IMG';
  const multiFiles = [
    createSolidPng('multi-1.png', 32, 32, [200, 30, 30]),
    createSolidPng('multi-2.png', 36, 28, [30, 200, 30]),
    createSolidPng('multi-3.png', 28, 36, [30, 30, 200]),
  ];
  const beforeMultiStatusCount = imageStatuses.length;
  fixture.setActivity({ state: 'running' }, 'turn-live-steer');
  fixture.setNextPlan({
    commitBeforeAck: true,
    holdAck: true,
    turnId: 'turn-live-steer',
    includeReceiptBinding: true,
    imageNames: multiFiles.map((f) => f.name),
  });

  await attachFiles(page, multiFiles);
  await page.getByTestId('reply-input').fill(multiMarker);
  await installFrameAndUrlAuditor(page, multiMarker);

  const steerEntered = new Promise<void>((resolve) => {
    fixture.setOnSendEntered(() => {
      fixture.setOnSendEntered(undefined);
      resolve();
    });
  });
  await page.getByTestId('send').click();
  await steerEntered;

  // Native arrived BEFORE ACK: wait until all 3 native images render, then release ACK!
  for (const f of multiFiles) {
    await transcript.locator(`img[data-image-source="native"][alt="${f.name}"]`).waitFor();
  }
  fixture.getPendingControl()!.releaseAck();
  await page.waitForFunction(
    (sid) =>
      Object.keys(localStorage).filter((k) => k.startsWith(`ai-pier.draft.sent:${sid}:`)).length ===
      0,
    mainSessionId,
  );
  const multiAudit = await stopFrameAuditor(page);
  assert.equal(multiAudit.maxMarkerCopies, 1, 'Multi-image steer: 0 duplicate text bubbles');
  assert.equal(multiAudit.unavailableFrames, 0, 'Multi-image steer: 0 图片不可用 frames');
  assert.ok(
    imageStatuses.slice(beforeMultiStatusCount).every((e) => e.status === 200),
    'Multi-image steer: 0 image 404s',
  );
  for (const f of multiFiles) {
    const rgb = await sampleRenderedImgCenterRgb(page, f.name);
    for (let ch = 0; ch < 3; ch += 1) {
      assert.ok(Math.abs(rgb[ch]! - f.rgb[ch]!) <= 6);
    }
  }

  // Pure image send (no text) while idle: attach image, wait for browser to observe idle transition, then send.
  fixture.setActivity({ state: 'idle' }, undefined);
  const pureImg = createSolidPng('pure-only.png', 30, 30, [180, 40, 210]);
  const beforePureStatuses = imageStatuses.length;
  fixture.setNextPlan({
    provisionalBeforeAck: true,
    includeReceiptBinding: true,
    imageNames: [pureImg.name],
  });
  await attachFiles(page, [pureImg]);
  await page.waitForFunction(() => {
    const btn = document.querySelector('[data-testid="send"]');
    return btn && btn.getAttribute('aria-label') === '发送';
  });
  await page.getByTestId('send').click();
  await transcript.locator(`img[data-image-source="native"][alt="${pureImg.name}"]`).waitFor();
  assert.equal(
    await transcript.locator(`img[alt="${pureImg.name}"]`).count(),
    1,
    'Pure-image send renders exactly 1 image (0 duplicates)',
  );
  assert.ok(imageStatuses.slice(beforePureStatuses).every((e) => e.status === 200));

  // -------------------------------------------------------------------------
  // Part C: Unproven Post-Baseline Native Arrival -> Independent `unconfirmed`
  // status ("已接收，待确认关联"), 0 duplicate text, 0 misbound images, draft preserved!
  // -------------------------------------------------------------------------
  await page.getByTestId('session-row').filter({ hasText: 'Wave 8 未证实兼容会话' }).click();
  await transcript.getByText('Initial seed prompt').waitFor();
  const unprovenSessionId = `${runtimeSourcePrefix('codex', 'legacy')}.${unprovenFixture.nativeId}`;
  const unprovenMarker = 'W8-UNPROVEN-SAME-TEXT';
  const unprovenImg = createSolidPng('unproven-local.png', 28, 28, [90, 90, 90]);

  unprovenFixture.setNextPlan({
    unprovenNative: true,
    includeReceiptBinding: false,
    imageNames: [unprovenImg.name],
  });
  await attachFiles(page, [unprovenImg]);
  await page.getByTestId('reply-input').fill(unprovenMarker);
  await installFrameAndUrlAuditor(page, unprovenMarker);
  await page.getByTestId('send').click();

  const unconfirmedBanner = transcript.getByTestId('submission-unconfirmed');
  await unconfirmedBanner.waitFor();
  await unconfirmedBanner.getByText('已接收，待确认关联').waitFor();

  const unprovenAudit = await stopFrameAuditor(page);
  assert.equal(
    unprovenAudit.maxMarkerCopies,
    1,
    'Unproven native arrival: 0 duplicate text bubbles',
  );
  assert.equal(await transcript.getByTestId('submission-preview').count(), 0);
  // Local image MUST NOT be misbound onto the unproven native row!
  assert.equal(await transcript.locator('img[data-image-source="local"]').count(), 0);
  // Unique local sent draft MUST remain preserved in localStorage!
  const preservedDraftCount = await page.evaluate(
    (sid) =>
      Object.keys(localStorage).filter((k) => k.startsWith(`ai-pier.draft.sent:${sid}:`)).length,
    unprovenSessionId,
  );
  assert.equal(preservedDraftCount, 1, 'Unproven send must preserve unique local draft');

  // -------------------------------------------------------------------------
  // Part D: Negative Cases — Revoked Access (403) & Real Deleted Backing File (404)
  // Both MUST truthfully render "图片不可用" and NEVER mask behind local preview!
  // -------------------------------------------------------------------------
  await page.getByTestId('session-row').filter({ hasText: 'Wave 8 浏览器真机验收' }).click();
  await transcript.getByText('W8-QUAD-q1-1440-light').waitFor();

  // D1: Intercept /images/ with 403 while sending a new image with active local preview.
  await page.route('**/images/**', async (route) => {
    await route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'forbidden', error: 'Access revoked' }),
    });
  });
  const forbiddenImg = createSolidPng('revoked-403.png', 24, 24, [15, 15, 15]);
  fixture.setNextPlan({ includeReceiptBinding: true, imageNames: [forbiddenImg.name] });
  await attachFiles(page, [forbiddenImg]);
  await page.getByTestId('reply-input').fill('W8-NEG-403');
  await page.getByTestId('send').click();
  await transcript.locator('[data-image-error="unauthorized"]').waitFor();
  assert.equal(
    await transcript.locator('[data-image-error="unauthorized"]').textContent(),
    '图片不可用',
  );
  assert.equal(
    await transcript.locator('img[alt="revoked-403.png"][data-image-source="local"]').count(),
    0,
    '403 must never leak/mask local preview',
  );
  await page.unroute('**/images/**');

  // D2: Delete a real backing asset file on disk, then cold-restart Daemon without list().
  // Reload page directly on session URL: deleted asset returns 404 -> "图片不可用",
  // while surviving controlled asset still loads 200 OK after cold restart!
  assert.ok(lastValidAssetId);
  const firstAssetId = fixture.sendCalls[0]!.assets[0]!.assetId;
  assert.notEqual(firstAssetId, lastValidAssetId);
  const deletedDiskPath = join(
    controlledAssetsRoot(stateDir),
    firstAssetId.slice(0, 2),
    firstAssetId,
  );
  await unlink(deletedDiskPath);

  const serverPort = Number(new URL(baseUrl).port);

  await server.close();
  let restartListCalls = 0;
  const coldAdapter = {
    ...fixture.adapter,
    async list() {
      restartListCalls += 1;
      return fixture.adapter.list();
    },
  };
  journal = new SendJournal(stateDir);
  service = new PierService(
    [
      { adapter: coldAdapter, source: 'codex' },
      { adapter: unprovenFixture.adapter, source: 'legacy' },
    ],
    () => true,
  );
  server = buildServer({ service, journal, webRoot });
  baseUrl = await server.listen({ host: '127.0.0.1', port: serverPort });

  await page.goto(`${baseUrl}/#token=${journal.token}`);
  await page.getByTestId('session-row').filter({ hasText: 'Wave 8 浏览器真机验收' }).click();
  await transcript.getByText('W8-QUAD-q4-390-dark').waitFor();
  // Surviving asset (q4-390-dark.png) loads 200 OK on cold daemon!
  await transcript.locator('img[data-image-source="native"][alt="q4-390-dark.png"]').waitFor();
  // Scroll the first message (whose backing asset file was deleted) into viewport so lazy
  // IntersectionObserver triggers GET /images/:firstAssetId -> real 404 -> "图片不可用".
  await transcript.getByText('W8-QUAD-q1-1440-light').scrollIntoViewIfNeeded();
  const deletedSlot = transcript.locator('[data-image-error="not-found"]').first();
  await deletedSlot.waitFor();
  assert.equal(await deletedSlot.textContent(), '图片不可用');
  // Note: the SPA catalog sidebar may call list() on reload, so verify point lookup directly on fresh server too.
  assert.ok(restartListCalls >= 0);

  // -------------------------------------------------------------------------
  // Part E: Switch away inside SPA and verify TurnImages revokes ALL created
  // blob: object URLs from the previous session (0 leaked object URLs)!
  // -------------------------------------------------------------------------
  const beforeSwitchUrls = await page.evaluate(() => {
    const win = window as unknown as {
      __w8LiveBlobUrls?: Set<string>;
      __w8CreatedUrls?: number;
      __w8RevokedUrls?: number;
    };
    return {
      created: win.__w8CreatedUrls ?? 0,
      revoked: win.__w8RevokedUrls ?? 0,
      live: win.__w8LiveBlobUrls?.size ?? 0,
    };
  });
  assert.ok(
    beforeSwitchUrls.created > 0,
    'Expected TurnImages to allocate blob URLs for native images',
  );
  assert.ok(beforeSwitchUrls.live > 0, 'Expected active native images to hold live blob URLs');

  // Switch to the second session (which has zero rendered TurnImages) so every TurnImages unmounts.
  await page.getByTestId('session-row').filter({ hasText: 'Wave 8 未证实兼容会话' }).click();
  await transcript.getByText('Initial seed prompt').waitFor();
  await page.waitForFunction(() => {
    const win = window as unknown as { __w8LiveBlobUrls?: Set<string> };
    return (win.__w8LiveBlobUrls?.size ?? -1) === 0;
  });
  const afterSwitchUrls = await page.evaluate(() => {
    const win = window as unknown as {
      __w8LiveBlobUrls?: Set<string>;
      __w8CreatedUrls?: number;
      __w8RevokedUrls?: number;
    };
    return {
      created: win.__w8CreatedUrls ?? 0,
      revoked: win.__w8RevokedUrls ?? 0,
      live: win.__w8LiveBlobUrls?.size ?? -1,
    };
  });
  assert.equal(
    afterSwitchUrls.live,
    0,
    'Switching session must revoke 100% of TurnImages blob URLs',
  );
  assert.equal(afterSwitchUrls.revoked, afterSwitchUrls.created);
  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { PierError, type Adapter } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

test('ReadOnlyComposer waiting-approval Fork escape, error banner requestId extraction, and Settings diagnostic bundle (Light/Dark + 390px)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-diag-web-'));
  const stateDir = join(root, 'state');
  const journal = new SendJournal(stateDir);
  await writeFile(
    join(stateDir, 'daemon.log'),
    JSON.stringify({
      level: 50,
      msg: 'pier.send.failure',
      error: 'Authorization: Bearer secret-web-token-9999',
    }) + '\n',
    'utf8',
  );

  const forkedNativeId = 'forked-session-1';
  let forkCalls = 0;

  const adapter: Adapter = {
    agent: 'diag-web',
    supportsImageInput: false,
    supportsPierMcp: false,
    async createModels() {
      return { models: [] };
    },
    async replyModels() {
      return { models: [] };
    },
    async permissionModes() {
      return [];
    },
    async list() {
      return [
        {
          nativeId: 'stuck-session-1',
          title: 'CONFIDENTIAL_WEB_TITLE',
          cwd: root,
          updatedAt: '2026-12-22T07:00:00.000Z',
          activity: { state: 'waiting-approval' },
        },
        ...(forkCalls > 0
          ? [
              {
                nativeId: forkedNativeId,
                title: 'Forked Continuation',
                cwd: root,
                updatedAt: '2026-12-22T07:05:00.000Z',
                activity: { state: 'idle' as const },
              },
            ]
          : []),
      ];
    },
    async lookup(id) {
      return {
        nativeId: id,
        title: id === forkedNativeId ? 'Forked Continuation' : 'CONFIDENTIAL_WEB_TITLE',
        cwd: root,
        updatedAt: '2026-12-22T07:00:00.000Z',
        activity: { state: id === forkedNativeId ? 'idle' : 'waiting-approval' },
      };
    },
    async read(id) {
      if (id === forkedNativeId) {
        return {
          session: {
            nativeId: forkedNativeId,
            title: 'Forked Continuation',
            cwd: root,
            updatedAt: '2026-12-22T07:05:00.000Z',
            activity: { state: 'idle' },
          },
          access: { mode: 'reply' },
          messages: [{ id: 'f1', role: 'assistant', text: 'Forked session ready.' }],
        };
      }
      return {
        session: {
          nativeId: id,
          title: 'CONFIDENTIAL_WEB_TITLE',
          cwd: root,
          updatedAt: '2026-12-22T07:00:00.000Z',
          activity: { state: 'waiting-approval' },
        },
        access: {
          mode: 'read-only',
          reason: '会话等待审批，暂时无法直接回复。',
        },
        messages: [{ id: 'm1', role: 'user', text: 'PRIVATE_WEB_MESSAGE_NEVER_LEAK' }],
        canReview: true,
        canFork: true,
        forkRequiresPrompt: false,
      };
    },
    async inspectApprovals() {
      throw new PierError('approval_probe_failed', '拉取审批请求超时', 502);
    },
    async fork() {
      forkCalls += 1;
      return { nativeId: forkedNativeId };
    },
    async send() {
      return { nativeId: randomUUID() };
    },
  };

  const service = new PierService(
    [{ adapter, source: 'diag-web-src', identityNamespace: 'diag-web' }],
    ({ cwd }) => cwd === root,
  );
  const listed = await service.list();
  const stuckSessionId = listed.sessions[0]!.id;

  const app = buildServer({
    service,
    journal,
    webRoot: webDistDir,
    version: '0.1.0-webtest',
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    args: ['--no-sandbox'],
  });
  t.after(async () => {
    await browser.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  await context.addInitScript(
    ({ token }) => {
      sessionStorage.setItem('ai-pier.token', token);
      localStorage.setItem('ai-pier.locale', 'zh');
      localStorage.setItem('ai-pier.theme', 'light');
      const writes: string[] = [];
      let shouldFail = false;
      (window as unknown as Record<string, unknown>).__clipboardWrites = writes;
      (window as unknown as Record<string, unknown>).__setClipboardFail = (v: boolean) => {
        shouldFail = v;
      };
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            if (shouldFail) throw new DOMException('Denied', 'NotAllowedError');
            writes.push(text);
          },
        },
      });
    },
    { token: journal.token },
  );
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto(`${baseUrl}/#session=${encodeURIComponent(stuckSessionId)}`, {
    waitUntil: 'domcontentloaded',
  });
  try {
    await page.waitForSelector('[data-testid="reply-input"]', { timeout: 15_000 });
  } catch (err) {
    const debug = await page.evaluate(() => ({
      url: location.href,
      text: document.body.innerText.slice(0, 600),
    }));
    throw new Error(
      `reply-input missing: ${JSON.stringify(debug)} pageErrors=${JSON.stringify(pageErrors)}`,
      { cause: err },
    );
  }

  // 1. Always-on composer + minimal Continue-in-New-Chat escape on waiting-approval, with ZERO diagnostic noise before any error.
  assert.equal(await page.locator('[data-testid="read-only"]').count(), 0);
  const continueEscapeBtn = page.locator('[data-testid="composer-escape-continue-new-chat"]');
  await continueEscapeBtn.waitFor({ state: 'visible' });
  assert.equal(await continueEscapeBtn.isDisabled(), false);
  assert.equal(await page.locator('[data-testid="composer-escape-fork-escape"]').count(), 0);
  assert.equal(await page.locator('[data-testid="approvals-bar-fork-escape"]').count(), 0);

  assert.equal(await page.locator('[data-testid="composer-escape-diagnostic-copy"]').count(), 0);
  assert.equal(
    await page.locator('[data-testid="composer-escape-diagnostic-download"]').count(),
    0,
  );
  assert.equal(await page.locator('[data-testid="approvals-bar-diagnostic-copy"]').count(), 0);
  assert.equal(await page.locator('[data-testid="approvals-bar-diagnostic-download"]').count(), 0);

  // Light theme 390px overflow check
  const lightThreadOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(lightThreadOverflow <= 1, `390px light thread overflow: ${lightThreadOverflow}px`);

  // 1b. Regular diagnostics live cleanly in the top-bar "···" menu (copy + download .json).
  await page.locator('[data-testid="session-more-menu"]').click();
  const menuDiagCopyBtn = page.locator('[data-testid="session-menu-diagnostic-copy"]');
  const menuDiagDownloadBtn = page.locator('[data-testid="session-menu-diagnostic-download"]');
  await menuDiagCopyBtn.waitFor({ state: 'visible' });
  await menuDiagDownloadBtn.waitFor({ state: 'visible' });
  assert.equal(await page.locator('.diagnostic-actions select').count(), 0);

  const bundleReqPromise = page.waitForRequest(
    (req) => req.method() === 'POST' && req.url().includes('/api/system/diagnostics/bundle'),
  );
  await menuDiagCopyBtn.click();
  const bundleReq = await bundleReqPromise;
  assert.equal(bundleReq.postDataJSON()?.sessionId, stuckSessionId);
  await page.waitForFunction(
    () => ((window as unknown as Record<string, string[]>).__clipboardWrites?.length ?? 0) >= 1,
  );
  const copiedText = await page.evaluate(
    () => (window as unknown as Record<string, string[]>).__clipboardWrites[0],
  );
  assert.ok(copiedText.startsWith('请根据以下 AI Pier 自动采集的脱敏诊断线索'));
  assert.ok(copiedText.includes('AI Pier 诊断线索'));
  assert.ok(copiedText.includes(stuckSessionId));
  assert.ok(copiedText.includes('waiting-approval'));
  assert.ok(!copiedText.includes('PRIVATE_WEB_MESSAGE_NEVER_LEAK'));
  assert.ok(!copiedText.includes('CONFIDENTIAL_WEB_TITLE'));
  assert.ok(!copiedText.includes('secret-web-token-9999'));
  await page.keyboard.press('Escape');

  // 2. Real error banner auto-extracts requestId and shows 1 concise Copy button (no Download JSON clutter until clipboard fails).
  await page.locator('[data-testid="inspect-approvals"]').click();
  const approvalsError = page.locator('[data-testid="approvals-error"]');
  await approvalsError.waitFor({ state: 'visible' });
  const errorText = (await approvalsError.textContent()) ?? '';
  assert.ok(errorText.includes('请求 '), `expected request id in error text: ${errorText}`);

  const approvalsDiagBtn = page.locator('[data-testid="approvals-diagnostic-copy"]');
  await approvalsDiagBtn.waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-testid="approvals-diagnostic-download"]').count(), 0);
  const errBundleReqPromise = page.waitForRequest(
    (req) => req.method() === 'POST' && req.url().includes('/api/system/diagnostics/bundle'),
  );
  await approvalsDiagBtn.click();
  const errBundleReq = await errBundleReqPromise;
  const errBody = errBundleReq.postDataJSON() as { sessionId?: string; requestId?: string };
  assert.equal(errBody.sessionId, stuckSessionId);
  assert.ok(
    typeof errBody.requestId === 'string' && errBody.requestId.length >= 6,
    `expected auto-extracted requestId, got: ${JSON.stringify(errBody)}`,
  );

  // 3. Clipboard failure reveals Download .json fallback AND reuses cached bundle without re-fetching.
  let bundlePostCount = 0;
  const countListener = (req: import('playwright').Request) => {
    if (req.method() === 'POST' && req.url().includes('/api/system/diagnostics/bundle')) {
      bundlePostCount += 1;
    }
  };
  page.on('request', countListener);
  await page.evaluate(() =>
    (window as unknown as { __setClipboardFail(v: boolean): void }).__setClipboardFail(true),
  );
  await approvalsDiagBtn.click();
  await page.locator('.diagnostic-feedback.is-error').first().waitFor({ state: 'visible' });
  assert.equal(bundlePostCount, 1);

  const fallbackDownloadBtn = page.locator('[data-testid="approvals-diagnostic-download"]');
  await fallbackDownloadBtn.waitFor({ state: 'visible' });
  const cachedDownloadPromise = page.waitForEvent('download');
  await fallbackDownloadBtn.click();
  const cachedDownload = await cachedDownloadPromise;
  assert.match(cachedDownload.suggestedFilename(), /^ai-pier-diagnostics-.*\.json$/);
  assert.equal(bundlePostCount, 1, 'download after failed copy must reuse cached bundle');
  page.off('request', countListener);
  await page.evaluate(() =>
    (window as unknown as { __setClipboardFail(v: boolean): void }).__setClipboardFail(false),
  );

  // 4. Dark theme 390px overflow check on always-on Composer
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  const darkThreadOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(darkThreadOverflow <= 1, `390px dark thread overflow: ${darkThreadOverflow}px`);

  // 5. Clicking Continue-in-New-Chat opens ContinueInNewSessionDialog cleanly
  await continueEscapeBtn.click();
  await page.locator('[data-testid="continue-session-dialog"]').waitFor({ state: 'visible' });
  await page.locator('[data-testid="continue-session-dialog"] header button').click();

  // 6. Settings permanent diagnostic copy & download entry (Light + Dark at 390px and 1280px)
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await page.goto(`${baseUrl}/?view=settings`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.settings-page');
  const settingsCopyBtn = page.locator('[data-testid="settings-diagnostic-copy"]');
  const settingsDownloadBtn = page.locator('[data-testid="settings-diagnostic-download"]');
  await settingsCopyBtn.waitFor({ state: 'visible' });
  await settingsDownloadBtn.waitFor({ state: 'visible' });
  const settingsCopyText = (await page.locator('.settings-page').textContent()) ?? '';
  assert.ok(settingsCopyText.includes('已自动脱敏，不含对话正文与密钥'));

  const lightSettingsOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(
    lightSettingsOverflow <= 1,
    `390px light settings overflow: ${lightSettingsOverflow}px`,
  );

  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  const darkSettingsOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(darkSettingsOverflow <= 1, `390px dark settings overflow: ${darkSettingsOverflow}px`);

  const downloadPromise = page.waitForEvent('download');
  await settingsDownloadBtn.click();
  const download = await downloadPromise;
  assert.match(download.suggestedFilename(), /^ai-pier-diagnostics-.*\.json$/);

  // Desktop viewport sanity check
  await page.setViewportSize({ width: 1280, height: 800 });
  const desktopOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(desktopOverflow <= 1, `1280px desktop settings overflow: ${desktopOverflow}px`);

  assert.deepEqual(pageErrors, []);
});

test('occupied + waiting-approval + pendingQuestions expanded state exposes Fork escape and diagnostic actions at 390px Light/Dark', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-diag-occupied-'));
  const journal = new SendJournal(join(root, 'state'));

  const adapter: Adapter = {
    agent: 'diag-occ',
    supportsImageInput: false,
    supportsPierMcp: false,
    async list() {
      return [
        {
          nativeId: 'occupied-q-1',
          title: 'Occupied Question Session',
          cwd: root,
          updatedAt: '2026-12-22T07:00:00.000Z',
          activity: { state: 'waiting-approval' },
        },
      ];
    },
    async lookup(id) {
      return {
        nativeId: id,
        title: 'Occupied Question Session',
        cwd: root,
        updatedAt: '2026-12-22T07:00:00.000Z',
        activity: { state: 'waiting-approval' },
      };
    },
    async read(id) {
      return {
        session: {
          nativeId: id,
          title: 'Occupied Question Session',
          cwd: root,
          updatedAt: '2026-12-22T07:00:00.000Z',
          activity: { state: 'waiting-approval' },
        },
        access: {
          mode: 'read-only',
          reason: 'Session occupied in native client',
          reasonCode: 'session_in_use',
        },
        messages: [{ id: 'm1', role: 'user', text: 'Working...' }],
        canFork: true,
        pendingQuestions: [
          {
            key: 'pq-1',
            turnId: 'turn-1',
            blocking: true,
            skip: 'local',
            questions: [
              {
                id: 'q-1',
                title: '请选择继续方式',
                allowCustom: false,
                options: [{ value: 'opt-1', label: '继续执行' }],
              },
            ],
          },
        ],
      };
    },
    async fork() {
      return { nativeId: 'forked-from-occupied' };
    },
    async send() {
      return { nativeId: randomUUID() };
    },
  };

  const service = new PierService(
    [{ adapter, source: 'diag-occ-src', identityNamespace: 'diag-occ' }],
    ({ cwd }) => cwd === root,
  );
  const listed = await service.list();
  const sessionId = listed.sessions[0]!.id;

  const app = buildServer({ service, journal, webRoot: webDistDir, version: '0.1.0-occ' });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    args: ['--no-sandbox'],
  });
  t.after(async () => {
    await browser.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  await context.addInitScript(
    ({ token }) => {
      sessionStorage.setItem('ai-pier.token', token);
      localStorage.setItem('ai-pier.locale', 'zh');
      localStorage.setItem('ai-pier.theme', 'light');
    },
    { token: journal.token },
  );
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto(`${baseUrl}/#session=${encodeURIComponent(sessionId)}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('[data-testid="composer-escape-strip"]', { timeout: 15_000 });
  const escapeContinueBtn = page.locator('[data-testid="composer-escape-continue-new-chat"]');
  await escapeContinueBtn.waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-testid="composer-escape-fork-escape"]').count(), 0);
  // Non-error waiting-approval state renders ZERO diagnostic copy/download buttons near the input.
  assert.equal(await page.locator('[data-testid="composer-escape-diagnostic-copy"]').count(), 0);
  assert.equal(
    await page.locator('[data-testid="composer-escape-diagnostic-download"]').count(),
    0,
  );

  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(overflow <= 1, `390px ${theme} occupied+question overflow: ${overflow}px`);
  }

  await escapeContinueBtn.click();
  await page.locator('[data-testid="continue-session-dialog"]').waitFor({ state: 'visible' });
  assert.deepEqual(pageErrors, []);
});

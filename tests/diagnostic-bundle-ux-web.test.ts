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
    await page.waitForSelector('[data-testid="read-only"]', { timeout: 15_000 });
  } catch (err) {
    const debug = await page.evaluate(() => ({
      url: location.href,
      text: document.body.innerText.slice(0, 600),
    }));
    throw new Error(
      `read-only missing: ${JSON.stringify(debug)} pageErrors=${JSON.stringify(pageErrors)}`,
      { cause: err },
    );
  }

  // 1. Prominent Fork escape button & diagnostic buttons in ReadOnlyComposer (waiting-approval + canFork)
  const forkEscapeBtn = page.locator('[data-testid="readonly-fork-escape"]');
  await forkEscapeBtn.waitFor({ state: 'visible' });
  assert.equal(await forkEscapeBtn.isDisabled(), false);

  const diagCopyBtn = page.locator('[data-testid="readonly-diagnostic-copy"]');
  await diagCopyBtn.waitFor({ state: 'visible' });
  const diagDownloadBtn = page.locator('[data-testid="readonly-diagnostic-download"]');
  await diagDownloadBtn.waitFor({ state: 'visible' });

  // Zero native <select> in diagnostic UI
  assert.equal(await page.locator('.diagnostic-actions select').count(), 0);

  // Light theme 390px overflow check
  const lightThreadOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(lightThreadOverflow <= 1, `390px light thread overflow: ${lightThreadOverflow}px`);

  // Click copy diagnostic info -> verifies API call + redacted clipboard output (zero message body/secrets)
  const bundleReqPromise = page.waitForRequest(
    (req) => req.method() === 'POST' && req.url().includes('/api/system/diagnostics/bundle'),
  );
  await diagCopyBtn.click();
  const bundleReq = await bundleReqPromise;
  assert.equal(bundleReq.postDataJSON()?.sessionId, stuckSessionId);
  await page.waitForFunction(
    () => ((window as unknown as Record<string, string[]>).__clipboardWrites?.length ?? 0) >= 1,
  );
  const copiedText = await page.evaluate(
    () => (window as unknown as Record<string, string[]>).__clipboardWrites[0],
  );
  assert.ok(copiedText.includes('AI Pier 诊断线索'));
  assert.ok(copiedText.includes(stuckSessionId));
  assert.ok(copiedText.includes('waiting-approval'));
  assert.ok(!copiedText.includes('PRIVATE_WEB_MESSAGE_NEVER_LEAK'));
  assert.ok(!copiedText.includes('CONFIDENTIAL_WEB_TITLE'));
  assert.ok(!copiedText.includes('secret-web-token-9999'));

  // 1b. Approvals bar exposes Fork escape + copy + download .json even BEFORE any failure
  await page.locator('[data-testid="approvals-bar-fork-escape"]').waitFor({ state: 'visible' });
  await page.locator('[data-testid="approvals-bar-diagnostic-copy"]').waitFor({ state: 'visible' });
  await page
    .locator('[data-testid="approvals-bar-diagnostic-download"]')
    .waitFor({ state: 'visible' });

  // 2. Error banner auto-extracts requestId AND always provides Download .json (P1-03)
  await page.locator('[data-testid="inspect-approvals"]').click();
  const approvalsError = page.locator('[data-testid="approvals-error"]');
  await approvalsError.waitFor({ state: 'visible' });
  const errorText = (await approvalsError.textContent()) ?? '';
  assert.ok(errorText.includes('请求 '), `expected request id in error text: ${errorText}`);

  const approvalsDiagBtn = page.locator('[data-testid="approvals-diagnostic-copy"]');
  await approvalsDiagBtn.waitFor({ state: 'visible' });
  await page.locator('[data-testid="approvals-diagnostic-download"]').waitFor({ state: 'visible' });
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

  // 3. Clipboard failure handled gracefully AND immediate Download reuses cached report without re-fetching (P2-02)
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
  await diagCopyBtn.click();
  await page.locator('.diagnostic-feedback.is-error').first().waitFor({ state: 'visible' });
  assert.equal(bundlePostCount, 1);

  const cachedDownloadPromise = page.waitForEvent('download');
  await diagDownloadBtn.click();
  const cachedDownload = await cachedDownloadPromise;
  assert.match(cachedDownload.suggestedFilename(), /^ai-pier-diagnostics-.*\.json$/);
  assert.equal(bundlePostCount, 1, 'download after failed copy must reuse cached bundle');
  page.off('request', countListener);
  await page.evaluate(() =>
    (window as unknown as { __setClipboardFail(v: boolean): void }).__setClipboardFail(false),
  );

  // 4. Dark theme 390px overflow check on ReadOnlyComposer
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  const darkThreadOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(darkThreadOverflow <= 1, `390px dark thread overflow: ${darkThreadOverflow}px`);

  // 5. Clicking Fork escape button opens ForkProviderDialog and forks cleanly
  await forkEscapeBtn.click();
  const forkDialog = page.locator('[data-testid="fork-provider-dialog"]');
  await forkDialog.waitFor({ state: 'visible' });
  const forkReqPromise = page.waitForRequest(
    (req) => req.method() === 'POST' && req.url().includes('/fork'),
  );
  await page.locator('[data-testid="fork-confirm-btn"]').click();
  await forkReqPromise;
  assert.equal(forkCalls, 1);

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
  const escapeForkBtn = page.locator('[data-testid="composer-escape-fork-escape"]');
  await escapeForkBtn.waitFor({ state: 'visible' });
  await page
    .locator('[data-testid="composer-escape-diagnostic-copy"]')
    .waitFor({ state: 'visible' });
  await page
    .locator('[data-testid="composer-escape-diagnostic-download"]')
    .waitFor({ state: 'visible' });

  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(overflow <= 1, `390px ${theme} occupied+question overflow: ${overflow}px`);
  }

  await escapeForkBtn.click();
  await page.locator('[data-testid="fork-provider-dialog"]').waitFor({ state: 'visible' });
  assert.deepEqual(pageErrors, []);
});

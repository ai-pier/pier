import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { PierClient } from '../packages/sdk/src/index.ts';
import type {
  Adapter,
  Decision,
  NativeSession,
  ReplyModels,
  ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const catalog: ReplyModels = {
  controls: { model: true, effort: true },
  models: [{ id: 'meridian', name: 'Meridian', efforts: [{ id: 'high', description: 'High' }] }],
  current: { model: 'meridian' },
};

async function createFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pier-perm-confirm-web-'));
  const endpoint = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify(
        req.url?.endsWith('/models')
          ? { data: [{ id: 'atlas-proxy', name: 'Atlas Relay' }] }
          : { id: 'local-model' },
      ),
    );
  });
  await new Promise<void>((done) => endpoint.listen(0, '127.0.0.1', done));
  const addr = endpoint.address();
  assert.ok(addr && typeof addr !== 'string');

  const providers = new ProviderStore(join(root, 'state'), {});
  providers.upsert({
    id: 'relay',
    label: 'Relay',
    wireApi: 'openai-responses',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    defaultModel: 'atlas-proxy',
  });

  const liveModeCalls: string[] = [];
  const forkPayloads: Array<ReplySettings | undefined> = [];
  const waitingId = 'wait-session-1';
  const runningId = 'run-session-1';
  const lockedWaitId = 'locked-wait-session-1';
  const replyId = 'reply-session-1';
  const now = new Date().toISOString();

  const sessions = new Map<string, NativeSession>([
    [
      replyId,
      {
        nativeId: replyId,
        title: '常规可续聊会话',
        cwd: root,
        updatedAt: now,
        activity: { state: 'idle' },
      },
    ],
    [
      waitingId,
      {
        nativeId: waitingId,
        title: '审批等待只读会话',
        cwd: root,
        updatedAt: now,
        activity: { state: 'waiting-approval' },
      },
    ],
    [
      runningId,
      {
        nativeId: runningId,
        title: '进行中可热切会话',
        cwd: root,
        updatedAt: now,
        activity: { state: 'running' },
      },
    ],
    [
      lockedWaitId,
      {
        nativeId: lockedWaitId,
        title: '只读锁定审批会话',
        cwd: root,
        updatedAt: now,
        activity: { state: 'waiting-approval' },
      },
    ],
  ]);

  let waitingMode = 'read-only';
  let waitingCleared = false;
  let runningMode = 'read-only';

  const sampleAdapter: Adapter = {
    agent: 'codex',
    supportedWireApis: ['openai-responses'],
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      const s = sessions.get(id);
      if (!s) throw new Error('not_found');
      return s;
    },
    async read(id) {
      const session = sessions.get(id);
      if (!session) throw new Error('not_found');
      if (id === waitingId) {
        return {
          session: {
            ...session,
            activity: { state: waitingCleared ? 'running' : 'waiting-approval' },
          },
          messages: [],
          canConfigureReply: true,
          access: waitingCleared
            ? { mode: 'reply' }
            : { mode: 'read-only', reason: 'approval-pending' },
          replySelection: { permissionMode: waitingMode },
          ...(waitingCleared
            ? { steerableTurnId: 'turn-wait-1', interruptibleTurnId: 'turn-wait-1' }
            : {
                approvals: [
                  {
                    key: 'appr-1',
                    title: '执行命令',
                    description: 'npm test',
                    choices: ['accept', 'always', 'decline'] as Decision[],
                  },
                ],
              }),
        };
      }
      if (id === runningId) {
        return {
          session,
          messages: [],
          canConfigureReply: false,
          access: { mode: 'reply' },
          steerableTurnId: 'turn-run-1',
          interruptibleTurnId: 'turn-run-1',
          replySelection: { model: 'meridian', permissionMode: runningMode },
        };
      }
      if (id === lockedWaitId) {
        return {
          session,
          messages: [],
          canConfigureReply: false,
          access: { mode: 'read-only', reason: 'approval-pending' },
          replySelection: { permissionMode: 'read-only' },
          approvals: [
            {
              key: 'appr-locked-1',
              title: '执行命令',
              description: 'git status',
              choices: ['decline'] as Decision[],
            },
          ],
        };
      }
      return {
        session,
        messages: [],
        canConfigureReply: true,
        canFork: true,
        replySelection: { model: 'meridian', permissionMode: 'read-only' },
        access: { mode: 'reply' },
      };
    },
    async create() {
      return { nativeId: randomUUID() };
    },
    async fork(_id, options) {
      forkPayloads.push(options.settings);
      const id = randomUUID();
      sessions.set(id, {
        nativeId: id,
        title: 'Forked session',
        cwd: root,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId: id };
    },
    async send(id) {
      return { nativeId: id };
    },
    async createModels() {
      return catalog;
    },
    async replyModels() {
      return catalog;
    },
    async permissionModes() {
      return [
        { id: 'read-only', label: '只读', description: '仅读取工作区文件' },
        {
          id: 'full-access',
          label: '完全访问',
          description: '无需逐项手动授权',
          requiresConfirmation: true,
        },
      ];
    },
    async setPermissionMode(id, mode) {
      liveModeCalls.push(`${id}:${mode}`);
      if (id === waitingId) {
        waitingMode = mode;
        if (mode === 'full-access') waitingCleared = true;
      } else if (id === runningId) {
        runningMode = mode;
      }
      return { permissionMode: mode };
    },
  };

  const nativeManagedAdapter: Adapter = {
    agent: 'agy-app',
    async list() {
      return [];
    },
    async lookup() {
      throw new Error('not_found');
    },
    async read() {
      throw new Error('not_found');
    },
    async create() {
      return { nativeId: randomUUID() };
    },
    async send(id) {
      return { nativeId: id };
    },
    async permissionModes() {
      return [];
    },
  };

  const service = new PierService(
    [
      { adapter: sampleAdapter, source: 'codex-src', label: 'Codex' },
      { adapter: nativeManagedAdapter, source: 'agy-src', label: 'Agy App' },
    ],
    () => true,
  );
  const journal = new SendJournal(join(root, 'state'));
  const app = buildServer({ service, journal, providers, webRoot: resolve('apps/web/dist') });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const listed = await client.list();
  const replyPublicId = listed.sessions.find((s) => s.title === '常规可续聊会话')!.id;
  const waitingPublicId = listed.sessions.find((s) => s.title === '审批等待只读会话')!.id;
  const runningPublicId = listed.sessions.find((s) => s.title === '进行中可热切会话')!.id;
  const lockedWaitPublicId = listed.sessions.find((s) => s.title === '只读锁定审批会话')!.id;
  journal.lockSessionPermissionMode(lockedWaitPublicId, 'read-only');

  await client.recordExecutionPreset({
    agent: 'codex',
    providerId: 'relay',
    providerLabel: 'Relay',
    model: 'atlas-proxy',
    modelLabel: 'Atlas Relay',
    permissionMode: 'full-access',
  });

  t.after(async () => {
    await app.close();
    await new Promise<void>((done) => endpoint.close(() => done()));
    await rm(root, { recursive: true, force: true });
  });

  return {
    baseUrl,
    root,
    token: journal.token,
    replyPublicId,
    waitingPublicId,
    runningPublicId,
    lockedWaitPublicId,
    liveModeCalls,
    forkPayloads,
  };
}

async function openBrowserPage(
  browser: Browser,
  token: string,
  theme: 'light' | 'dark',
  width: number,
  height: number,
) {
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width, height },
    hasTouch: width < 600,
    isMobile: width < 600,
  });
  await context.addInitScript(
    ({ token, theme }) => {
      sessionStorage.setItem('ai-pier.token', token);
      localStorage.setItem('ai-pier.theme', theme);
    },
    { token, theme },
  );
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const nativeDialogs: string[] = [];
  const pageErrors: string[] = [];
  page.on('dialog', (dialog) => {
    nativeDialogs.push(dialog.message());
    void dialog.dismiss();
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  return { context, page, nativeDialogs, pageErrors };
}

test(
  'in-app permission confirmation replaces window.confirm across menu, fork preset, live select, and renders native readonly card',
  { timeout: 90_000 },
  async (t) => {
    const ctx = await createFixture(t);
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      args: ['--no-sandbox'],
    });
    const contexts: BrowserContext[] = [];
    t.after(async () => {
      for (const context of contexts) await context.close();
      await browser.close();
    });

    // 1. Desktop light: ExecutionPanel menu + Escape isolation + backdrop cancel + ForkProviderDialog preset + LivePermissionModeBar
    {
      const desktop = await openBrowserPage(browser, ctx.token, 'light', 1440, 900);
      contexts.push(desktop.context);
      const { page, nativeDialogs, pageErrors } = desktop;

      await page.goto(`${ctx.baseUrl}/#session=${encodeURIComponent(ctx.replyPublicId)}`);
      await page.getByTestId('composer-exec-trigger').click();
      const panel = page.getByTestId('execution-panel');
      await panel.waitFor();

      const fullAccessItem = panel.getByRole('menuitemradio', { name: /完全访问/ });
      await fullAccessItem.click();
      const dialog = page.getByTestId('permission-confirm-dialog');
      await dialog.waitFor();
      assert.equal(await dialog.getAttribute('role'), 'alertdialog');
      assert.equal(await dialog.getAttribute('aria-modal'), 'true');
      await dialog.getByText('启用完全访问权限？').waitFor();

      // Auto-focus lands on Cancel so accidental Enter does not grant full access.
      const focusedTestId = await page.evaluate(() =>
        document.activeElement?.getAttribute('data-testid'),
      );
      assert.equal(focusedTestId, 'permission-confirm-dialog-cancel');

      // Pressing Escape cancels ONLY the confirmation dialog; ExecutionPanel stays open.
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      assert.equal(await panel.isVisible(), true);
      assert.equal(await fullAccessItem.getAttribute('aria-checked'), 'false');

      // Clicking overlay backdrop also cancels without dismissing ExecutionPanel.
      await fullAccessItem.click();
      await dialog.waitFor();
      await page.locator('.confirm-dialog-overlay').click({ position: { x: 10, y: 10 } });
      await dialog.waitFor({ state: 'detached' });
      assert.equal(await panel.isVisible(), true);
      assert.equal(await fullAccessItem.getAttribute('aria-checked'), 'false');

      // Confirming switches the permission mode cleanly.
      await fullAccessItem.click();
      await dialog.waitFor();
      await dialog.getByTestId('permission-confirm-dialog-confirm').click();
      await dialog.waitFor({ state: 'detached' });
      assert.equal(await fullAccessItem.getAttribute('aria-checked'), 'true');

      // ForkProviderDialog: applying elevated preset opens confirm dialog ABOVE Fork modal.
      await panel.getByTestId('provider-option-relay').click();
      const forkDialog = page.getByTestId('fork-provider-dialog');
      await forkDialog.waitFor();
      const relayPreset = forkDialog.getByRole('button', { name: /Relay.*Atlas Relay/ });
      await relayPreset.click();
      await dialog.waitFor();
      // Pressing Escape closes ONLY confirm dialog; ForkProviderDialog remains open.
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      assert.equal(await forkDialog.isVisible(), true);

      // Confirming applies the elevated preset to ForkProviderDialog.
      await relayPreset.click();
      await dialog.waitFor();
      await dialog.getByTestId('permission-confirm-dialog-confirm').click();
      await dialog.waitFor({ state: 'detached' });
      await forkDialog.getByTestId('fork-confirm-btn').click();
      await forkDialog.waitFor({ state: 'detached' });
      assert.equal(ctx.forkPayloads[0]?.permissionMode, 'full-access');

      // Waiting-approval session keeps the live editable composer and hot-switches via ExecutionPanel + ConfirmDialog.
      await page.goto(`${ctx.baseUrl}/#session=${encodeURIComponent(ctx.waitingPublicId)}`);
      await page.getByTestId('reply-input').waitFor();
      await page.getByTestId('composer-exec-trigger').click();
      await panel.waitFor();
      await panel.getByRole('menuitemradio', { name: /完全访问/ }).click();
      await dialog.waitFor();
      await dialog.getByTestId('permission-confirm-dialog-cancel').click();
      await dialog.waitFor({ state: 'detached' });
      assert.deepEqual(ctx.liveModeCalls, []);

      if (!(await panel.isVisible())) {
        await page.getByTestId('composer-exec-trigger').click();
        await panel.waitFor();
      }
      await panel.getByRole('menuitemradio', { name: /完全访问/ }).click();
      await dialog.waitFor();
      await dialog.getByTestId('permission-confirm-dialog-confirm').click();
      await dialog.waitFor({ state: 'detached' });
      // Clearing approval transitions out of waiting-approval and updates trigger to Full Access.
      await page.getByTestId('approval-card').waitFor({ state: 'detached' });
      await page.getByTestId('composer-exec-trigger').waitFor();
      await page
        .getByTestId('composer-exec-trigger')
        .filter({ hasText: /完全访问/ })
        .waitFor();
      assert.deepEqual(ctx.liveModeCalls, ['wait-session-1:full-access']);

      // Running session (!readOnly): ExecutionPanel hot-switches via setSessionPermissionMode after ConfirmDialog.
      await page.goto(`${ctx.baseUrl}/#session=${encodeURIComponent(ctx.runningPublicId)}`);
      await page.getByTestId('composer-exec-trigger').click();
      await panel.waitFor();
      await panel.getByRole('menuitemradio', { name: /完全访问/ }).click();
      await dialog.waitFor();
      await dialog.getByTestId('permission-confirm-dialog-confirm').click();
      await dialog.waitFor({ state: 'detached' });
      await page
        .getByTestId('composer-exec-trigger')
        .filter({ hasText: /完全访问/ })
        .waitFor();
      assert.deepEqual(ctx.liveModeCalls, [
        'wait-session-1:full-access',
        'run-session-1:full-access',
      ]);

      // Read-only maxPermissionMode locked session never exposes elevated full-access option.
      await page.goto(`${ctx.baseUrl}/#session=${encodeURIComponent(ctx.lockedWaitPublicId)}`);
      await page.getByTestId('composer-exec-trigger').click();
      await panel.waitFor();
      assert.equal(await panel.getByRole('menuitemradio', { name: /完全访问/ }).count(), 0);
      assert.equal(await panel.getByRole('menuitemradio', { name: /只读/ }).count(), 1);
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'detached' });

      assert.deepEqual(nativeDialogs, []);
      assert.deepEqual(pageErrors, []);
    }

    // 2. Mobile 390x844 (light & dark): bottom sheet geometry, >=44px button targets, and native-managed readonly card
    for (const theme of ['light', 'dark'] as const) {
      const mobile = await openBrowserPage(browser, ctx.token, theme, 390, 844);
      contexts.push(mobile.context);
      const { page, nativeDialogs, pageErrors } = mobile;

      await page.goto(`${ctx.baseUrl}/#compose=1`);
      const trigger = page.getByTestId('new-session-exec-trigger');
      await page.waitForFunction(() => {
        const el = document.querySelector<HTMLButtonElement>(
          '[data-testid="new-session-exec-trigger"]',
        );
        return Boolean(el && !el.disabled);
      });
      await trigger.click();
      const panel = page.getByTestId('execution-panel');
      await panel.waitFor();

      // Switch to permission tab on Codex and trigger elevated confirmation bottom sheet.
      await panel.getByRole('tab', { name: /权限/ }).click();
      await panel.getByRole('menuitemradio', { name: /完全访问/ }).click();
      const dialog = page.getByTestId('permission-confirm-dialog');
      await dialog.waitFor();
      await page.waitForFunction(() => {
        const rect = document
          .querySelector('[data-testid="permission-confirm-dialog"]')
          ?.getBoundingClientRect();
        return Boolean(rect && Math.abs(window.innerHeight - rect.bottom) <= 2);
      });

      const metrics = await page.evaluate(() => {
        const cancel = document.querySelector('[data-testid="permission-confirm-dialog-cancel"]');
        const confirm = document.querySelector('[data-testid="permission-confirm-dialog-confirm"]');
        const card = document.querySelector('[data-testid="permission-confirm-dialog"]');
        const cancelRect = cancel?.getBoundingClientRect();
        const confirmRect = confirm?.getBoundingClientRect();
        const cardRect = card?.getBoundingClientRect();
        return {
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          cancelHeight: cancelRect?.height ?? 0,
          confirmHeight: confirmRect?.height ?? 0,
          bottomGap: cardRect ? Math.abs(window.innerHeight - cardRect.bottom) : 999,
        };
      });
      assert.ok(metrics.overflow <= 1, `390px ${theme} horizontal overflow: ${metrics.overflow}`);
      assert.ok(metrics.cancelHeight >= 44, `cancel touch target < 44px: ${metrics.cancelHeight}`);
      assert.ok(
        metrics.confirmHeight >= 44,
        `confirm touch target < 44px: ${metrics.confirmHeight}`,
      );
      assert.ok(
        metrics.bottomGap <= 2,
        `mobile sheet should anchor to bottom: ${metrics.bottomGap}`,
      );

      await dialog.getByTestId('permission-confirm-dialog-cancel').click();
      await dialog.waitFor({ state: 'detached' });

      // Switch runtime to Agy App (modes.length === 0): hide misleading trigger permission pill,
      // narrow mobile tab to "思考深度", and still render the native readonly explanation card.
      await panel.getByRole('tab', { name: /Runtime|运行时/ }).click();
      await panel.getByTestId('exec-runtime-agy-app').click();
      await page.locator('.exec-seg-perm').waitFor({ state: 'detached' });
      await panel.getByRole('tab', { name: '思考深度' }).click();
      const readonlyCard = panel.getByTestId('permission-native-readonly');
      await readonlyCard.waitFor();
      await readonlyCard.getByText('由原生客户端管理权限').waitFor();
      assert.equal(await panel.getByRole('menuitemradio').count(), 0);

      assert.deepEqual(nativeDialogs, []);
      assert.deepEqual(pageErrors, []);
    }
  },
);

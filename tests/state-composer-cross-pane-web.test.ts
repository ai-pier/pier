import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import type { Adapter, Message, ReplySettings } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

function createControllableComposerHub(root: string) {
  let activityState: 'running' | 'idle' = 'running';
  let currentModel = 'gpt-5.3-codex';
  let currentPermissionMode = 'ask-user';
  const messages: Message[] = [
    {
      id: 'm-1',
      role: 'user',
      text: 'Initial prompt',
      at: '2026-12-30T10:00:00.000Z',
    },
    {
      id: 'm-2',
      role: 'assistant',
      text: 'Working on it...',
      at: '2026-12-30T10:00:05.000Z',
    },
  ];
  const sentCalls: Array<{
    text: string;
    requestId?: string;
    settings?: ReplySettings;
    deliveryMode?: string;
  }> = [];

  const adapter: Adapter = {
    agent: 'codex',
    supportsImageInput: false,
    supportsPierMcp: false,
    supportsTurnDelivery: true,
    async replyModels() {
      return {
        current: { model: currentModel },
        models: [
          {
            id: 'gpt-5.3-codex',
            name: 'GPT-5.3 Codex',
            isDefault: true,
            efforts: [
              { id: 'medium', description: 'Medium' },
              { id: 'high', description: 'High' },
            ],
            defaultEffort: 'medium',
          },
          {
            id: 'gpt-5.4',
            name: 'GPT-5.4',
            efforts: [
              { id: 'medium', description: 'Medium' },
              { id: 'high', description: 'High' },
            ],
            defaultEffort: 'high',
          },
        ],
      };
    },
    async permissionModes() {
      return [
        { id: 'ask-user', label: '请求批准', description: 'Ask before actions' },
        { id: 'auto-review', label: '自动模式', description: 'Auto review' },
        { id: 'read-only', label: '只读', description: 'Read-only' },
      ];
    },
    async setPermissionMode(_nativeId, mode) {
      currentPermissionMode = mode;
      return { permissionMode: mode };
    },
    async list() {
      return [
        {
          nativeId: 'sess-c1',
          title: 'Composer Live Sync Session',
          cwd: root,
          updatedAt: '2026-12-30T10:00:05.000Z',
          activity: { state: activityState },
        },
      ];
    },
    async lookup(id) {
      return {
        nativeId: id,
        title: 'Composer Live Sync Session',
        cwd: root,
        updatedAt: '2026-12-30T10:00:05.000Z',
        activity: { state: activityState },
      };
    },
    async read(id) {
      return {
        session: {
          nativeId: id,
          title: 'Composer Live Sync Session',
          cwd: root,
          updatedAt: '2026-12-30T10:00:05.000Z',
          activity: { state: activityState },
        },
        access: { mode: 'reply' as const },
        canConfigureReply: true,
        steerableTurnId: activityState === 'running' ? 'turn-live-1' : undefined,
        replySelection: {
          model: currentModel,
          permissionMode: currentPermissionMode,
        },
        messages,
      };
    },
    async send(_id, text, _images, settings, options) {
      sentCalls.push({
        text,
        requestId: options?.requestId,
        settings,
        deliveryMode: options?.delivery?.mode,
      });
      messages.push({
        id: `m-${messages.length + 1}`,
        role: 'user',
        text,
        at: new Date().toISOString(),
      });
      return {
        nativeId: 'sess-c1',
        turnId: `turn-${sentCalls.length + 1}`,
        clientMessageId: options?.requestId,
      };
    },
  };

  const service = new PierService(
    [{ adapter, source: 'codex-e2e', identityNamespace: 'codex' }],
    ({ cwd }) => cwd === root,
  );
  const journal = new SendJournal(join(root, 'state'));
  const app = buildServer({ service, journal, webRoot: webDistDir });

  return {
    app,
    journal,
    sentCalls,
    setRunning(next: boolean) {
      activityState = next ? 'running' : 'idle';
    },
    getAppliedModel() {
      return currentModel;
    },
  };
}

test('E2E: dual-tab draft protection, live permission race guard, and cross-device workspace permission sync (light/dark + 390px)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-composer-sync-e2e-'));
  const hub = createControllableComposerHub(root);
  const baseUrl = await hub.app.listen({ host: '127.0.0.1', port: 0 });

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(async () => {
    await browser.close();
    await hub.app.close();
    await rm(root, { recursive: true, force: true });
  });

  // Desktop BrowserContext (2 tabs sharing localStorage) + Mobile BrowserContext (isolated storage, 390px, dark)
  const desktopContext = await browser.newContext({
    viewport: { width: 1440, height: 960 },
    colorScheme: 'light',
  });
  const mobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    colorScheme: 'dark',
  });

  const tabA = await desktopContext.newPage();
  const tabB = await desktopContext.newPage();
  const mobilePage = await mobileContext.newPage();

  const pageErrors: string[] = [];
  for (const p of [tabA, tabB, mobilePage]) {
    p.on('pageerror', (err) => pageErrors.push(err.message));
  }

  const sessionUrl = `${baseUrl}/#token=${encodeURIComponent(hub.journal.token)}`;
  await Promise.all([tabA.goto(sessionUrl), tabB.goto(sessionUrl)]);

  // Open the session in both desktop tabs.
  const openSession = async (page: typeof tabA) => {
    const item = page.getByText('Composer Live Sync Session').first();
    await item.waitFor({ timeout: 15_000 });
    await item.click();
    await page.getByTestId('reply-input').waitFor({ timeout: 15_000 });
  };
  await openSession(tabA);
  await openSession(tabB);

  // ---------------------------------------------------------------------------
  // 1) P0-07: Dual-tab concurrent draft editing inside 280ms defer window
  // ---------------------------------------------------------------------------
  // Seed the exact scoped draft key via Tab B first so we know the real storage key.
  const inputB = tabB.getByTestId('reply-input');
  await inputB.click();
  await inputB.fill('seed');
  const draftStorageKey = await tabB.waitForFunction(() => {
    const found = Object.keys(localStorage).find(
      (k) => k.startsWith('ai-pier.draft.') && k.includes('sess-c1') && !k.includes('sent:'),
    );
    return found ?? null;
  });
  const exactDraftKey = (await draftStorageKey.jsonValue()) as string;

  const inputA = tabA.getByTestId('reply-input');
  await inputA.click();
  await inputA.fill('Tab A unpersisted typing');

  // Immediately write to the exact same key from Tab B (triggers a real browser `storage`
  // event in Tab A while Tab A's typing is still inside the 280ms deferPersist window!).
  await tabB.evaluate((key) => {
    localStorage.setItem(
      key,
      JSON.stringify({
        text: 'Tab B competing draft',
        updatedAt: Date.now(),
      }),
    );
  }, exactDraftKey);

  // Wait past the 280ms flush window and verify Tab A's unpersisted text survived!
  await tabA.waitForTimeout(450);
  const textInTabA = await inputA
    .inputValue()
    .catch(async () => (await inputA.textContent()) ?? '');
  assert.ok(
    textInTabA.includes('Tab A unpersisted typing'),
    `Expected Tab A unpersisted text to survive cross-tab storage event, got: ${JSON.stringify(textInTabA)}`,
  );

  // ---------------------------------------------------------------------------
  // 2) P0-08: Controllable live permission switch late callback does NOT wipe requestId
  // ---------------------------------------------------------------------------
  let releasePermissionSwitch!: () => void;
  const permissionPaused = new Promise<void>((resolve) => {
    releasePermissionSwitch = resolve;
  });
  let permissionIntercepted!: () => void;
  const permissionHit = new Promise<void>((resolve) => {
    permissionIntercepted = resolve;
  });

  await tabA.route('**/api/sessions/*/permission-mode', async (route) => {
    permissionIntercepted();
    await permissionPaused;
    await route.continue();
  });

  // Open ExecutionPanel and trigger live permission switch to "自动模式" (auto-review).
  await tabA.getByTestId('composer-exec-trigger').click();
  await tabA.getByTestId('execution-panel').waitFor();
  await tabA.getByTestId('execution-panel').getByText('自动模式').click();
  await permissionHit;

  // Close panel and immediately submit a message while permission switch is still in flight.
  await tabA.keyboard.press('Escape');
  await inputA.click();
  await inputA.fill('Message sent during live permission switch');
  const sendResponsePromise = tabA.waitForResponse(
    (res) => res.request().method() === 'POST' && res.url().includes('/messages'),
  );
  await tabA.getByTestId('send').click();

  // Wait briefly for send to commit requestId and hit daemon, then release the late permission callback!
  await tabA.waitForTimeout(100);
  releasePermissionSwitch();
  const sendRes = await sendResponsePromise;
  assert.equal(sendRes.status(), 200, `Unexpected send status: ${await sendRes.text()}`);

  // Assert the message was delivered and settled cleanly (draft cleared from storage, no stuck requestId).
  await tabA.waitForFunction(
    () => {
      const keys = Object.keys(localStorage).filter(
        (k) => k.startsWith('ai-pier.draft.') && k.includes('sess-c1') && !k.includes('sent:'),
      );
      if (keys.length === 0) return true;
      return keys.every((k) => {
        try {
          const parsed = JSON.parse(localStorage.getItem(k) || '{}') as {
            text?: string;
            requestId?: string;
          };
          return !parsed.text && !parsed.requestId;
        } catch {
          return true;
        }
      });
    },
    undefined,
    { timeout: 10_000 },
  );
  assert.ok(
    hub.sentCalls.some((c) => c.text.includes('Message sent during live permission switch')),
    'Message sent during in-flight permission switch must deliver and settle cleanly',
  );
  await tabA.unroute('**/api/sessions/*/permission-mode');

  // ---------------------------------------------------------------------------
  // 3) P1-06 + 4-quadrant (Desktop Light 1440px + Mobile Dark 390px):
  //    Workspace default permission syncs across separate BrowserContexts via SSE
  // ---------------------------------------------------------------------------
  const settingsUrl = `${baseUrl}/?view=settings#token=${encodeURIComponent(hub.journal.token)}`;
  await Promise.all([tabA.goto(settingsUrl), mobilePage.goto(settingsUrl)]);
  await tabA.waitForSelector('.settings-page');
  await mobilePage.waitForSelector('.settings-page');

  // Switch Mobile to dark theme & verify 390px no horizontal overflow + dark contrast.
  await mobilePage.getByRole('button', { name: '外观' }).click();
  await mobilePage.locator('.settings-options label', { hasText: '深色' }).click();
  await mobilePage.waitForFunction(() => document.documentElement.dataset.theme === 'dark');

  await tabA.getByRole('button', { name: '工作区' }).click();
  await mobilePage.getByRole('button', { name: '工作区' }).click();

  const desktopGroup = tabA.locator(
    '[role="radiogroup"][aria-labelledby="setting-workspace-permission-default-title"]',
  );
  const mobileGroup = mobilePage.locator(
    '[role="radiogroup"][aria-labelledby="setting-workspace-permission-default-title"]',
  );
  await Promise.all([desktopGroup.waitFor(), mobileGroup.waitFor()]);

  // Desktop (light, 1440px) changes workspace default permission to read-only.
  const putPromise = tabA.waitForResponse(
    (res) =>
      res.request().method() === 'PUT' && res.url().includes('/api/workspace/permission-default'),
  );
  const mobileReqs: string[] = [];
  mobilePage.on('request', (req) => {
    if (req.url().includes('/api/'))
      mobileReqs.push(`${req.method()} ${new URL(req.url()).pathname}`);
  });
  await desktopGroup.locator('label', { hasText: '只读' }).click();
  const putRes = await putPromise;
  assert.equal(putRes.status(), 200);

  // Mobile (separate BrowserContext, dark, 390px) MUST sync automatically without reload!
  try {
    await mobilePage.waitForFunction(
      () => {
        const input = document.querySelector<HTMLInputElement>(
          '[role="radiogroup"][aria-labelledby="setting-workspace-permission-default-title"] input[value="read-only"]',
        );
        return Boolean(input?.checked);
      },
      undefined,
      { timeout: 6_000 },
    );
  } catch (err) {
    throw new Error(
      `Mobile did not sync permission-default. Mobile requests after PUT: ${JSON.stringify(mobileReqs)}`,
      { cause: err },
    );
  }

  // Verify 390px mobile dark layout has zero horizontal overflow and readable contrast.
  const mobileChecks = await mobilePage.evaluate(() => {
    const luminance = (hex: string) => {
      const value = hex.trim().replace('#', '');
      const channels = [0, 2, 4].map((i) => {
        const channel = parseInt(value.slice(i, i + 2), 16) / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
    };
    const styles = getComputedStyle(document.documentElement);
    const ink = luminance(styles.getPropertyValue('--ink-primary'));
    const bg = luminance(styles.getPropertyValue('--bg-canvas'));
    return {
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      contrast: (Math.max(ink, bg) + 0.05) / (Math.min(ink, bg) + 0.05),
    };
  });
  assert.ok(mobileChecks.overflow <= 1, `390px dark overflow: ${mobileChecks.overflow}px`);
  assert.ok(mobileChecks.contrast >= 4.5, `390px dark contrast too low: ${mobileChecks.contrast}`);
  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
});

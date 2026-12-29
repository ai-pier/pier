import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import test from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';

const webDir = fileURLToPath(new URL('../apps/web', import.meta.url));

interface RecordedSend {
  sid: string;
  text: string;
  requestId: string;
  settings?: Record<string, unknown>;
  delivery?: Record<string, unknown>;
  sendNowIfBusy?: boolean;
}

interface RecordedCreate {
  agent: string;
  cwd: string;
  text: string;
  settings?: Record<string, unknown>;
}

const browserSource = `
import { createElement, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LocaleProvider } from './src/i18n.tsx';
import { ConfirmDialogProvider } from './src/ConfirmDialog.tsx';
import { Composer } from './src/Composer.tsx';
import { NewSession } from './src/NewSession.tsx';
import { EmbedComposer } from '../../packages/react/src/EmbedComposer.tsx';
import { useEmbedActions } from '../../packages/react/src/useEmbedActions.ts';
import './src/app.css';
import '@ai-pier/react/workbench.css';

const SID = 'codex.000000000000000000000001.fastmode-session';

const catalogResponse = {
  controls: { model: true, effort: true, serviceTier: true },
  current: { model: 'gpt-5.4', effort: 'medium' },
  models: [
    {
      id: 'gpt-5.4',
      name: 'GPT-5.4',
      isDefault: true,
      efforts: [
        { id: 'low', description: 'Quick' },
        { id: 'medium', description: 'Balanced' },
        { id: 'high', description: 'Deep' },
        { id: 'xhigh', description: 'Extra deep' },
      ],
      defaultEffort: 'medium',
      serviceTiers: [
        { id: 'fast', name: 'Fast', description: 'Faster responses' },
        { id: 'flex', name: 'Flex', description: 'Lower cost' },
      ],
    },
    {
      id: 'gpt-5.4-pro',
      name: 'GPT-5.4 Pro',
      efforts: [
        { id: 'medium', description: 'Balanced' },
        { id: 'high', description: 'Deep' },
      ],
      defaultEffort: 'medium',
      serviceTiers: [
        { id: 'fast', name: 'Fast', description: 'Faster responses' },
        { id: 'flex', name: 'Flex', description: 'Lower cost' },
      ],
    },
    {
      id: 'gpt-5.4-mini',
      name: 'GPT-5.4 Mini',
      efforts: [
        { id: 'low', description: 'Quick' },
        { id: 'medium', description: 'Balanced' },
      ],
      defaultEffort: 'low',
    },
  ],
};

const proxyCatalogResponse = {
  controls: { model: true, effort: true, serviceTier: true },
  current: { model: 'proxy-pro' },
  models: [
    {
      id: 'proxy-pro',
      name: 'Proxy Pro',
      isDefault: true,
      efforts: [{ id: 'high', description: 'Deep' }],
      serviceTiers: [{ id: 'fast', name: 'Fast', description: 'Fast Mode' }],
    },
    {
      id: 'proxy-turbo',
      name: 'Proxy Turbo',
      efforts: [{ id: 'high', description: 'Deep' }],
      serviceTiers: [{ id: 'fast', name: 'Fast', description: 'Fast Mode' }],
    },
  ],
};

function makeDetail(mode) {
  const base = {
    session: {
      id: SID,
      nativeId: 'fastmode-session',
      agent: 'codex',
      title: 'Fast Mode Running Turn',
      cwd: '/isolated/project',
      updatedAt: '2026-12-29T00:00:00.000Z',
      activity: { state: 'running' },
    },
    access: { mode: 'reply' },
    messages: [],
    turns: [],
    pendingQuestions: [],
    queuedMessages: [],
    acceptsImages: true,
    canConfigureReply: true,
    queueable: true,
    replySelection: { model: 'gpt-5.4', effort: 'medium', permissionMode: 'default' },
  };
  if (mode === 'steer-and-queue') {
    base.steerableTurnId = 'turn-live';
  } else if (mode === 'cross-model-fast') {
    base.steerableTurnId = 'turn-live';
    base.replySelection = {
      model: 'gpt-5.4',
      effort: 'high',
      serviceTier: 'fast',
      permissionMode: 'default',
    };
  } else if (mode === 'interrupt-and-queue') {
    base.interruptibleTurnId = 'turn-live';
  } else if (mode === 'managed-idle') {
    base.session.activity.state = 'idle';
    base.canConfigureReply = false;
    base.replySelection = { permissionMode: 'default' };
    base.lastReplyModel = 'native-managed-model';
  } else if (mode === 'managed-running') {
    base.session.activity.state = 'running';
    base.steerableTurnId = 'turn-live';
    base.canConfigureReply = false;
    base.replySelection = { permissionMode: 'default' };
    base.lastReplyModel = 'native-managed-model';
  }
  return base;
}

const sendLog = [];
const createLog = [];
const fakeClient = {
  baseUrl: 'http://127.0.0.1',
  send: async (sid, text, requestId, options) => {
    sendLog.push({
      sid,
      text,
      requestId,
      settings: options?.settings,
      delivery: options?.delivery,
      sendNowIfBusy: options?.sendNowIfBusy,
    });
    return {
      nativeId: 'fastmode-session',
      queued: options?.delivery?.mode === 'queue' ? true : undefined,
      turnId: options?.delivery?.turnId,
    };
  },
  create: async (agent, cwd, text, requestId, options) => {
    createLog.push({ agent, cwd, text, settings: options?.settings });
    return { nativeId: 'created-proxy-1', sessionId: 'codex.000000000000000000000001.created-proxy-1' };
  },
  replyModels: async () => catalogResponse,
  createModels: async () => catalogResponse,
  providerModels: async () => proxyCatalogResponse,
  runtimes: async () => [
    {
      id: 'codex',
      label: 'Codex',
      canCreate: true,
      canListModels: true,
      supportedWireApis: ['openai-responses'],
    },
  ],
  providers: async () => [
    { id: 'native', label: '原生（默认）', mode: 'native', hasCredentials: true },
    {
      id: 'relay',
      label: 'Relay Proxy',
      mode: 'proxy',
      wireApi: 'openai-responses',
      defaultModel: 'proxy-pro',
      isDefault: true,
      hasCredentials: true,
    },
  ],
  devices: async () => ({ id: 'local', name: 'Local' }),
  creationCapabilities: async () => ({ pierMcp: true }),
  permissionModes: async () => [
    { id: 'default', label: '默认（请求批准）', description: '每次操作请求批准', isDefault: true },
  ],
  executionPresets: async () => ({ presets: [], recents: [] }),
  recordExecutionPreset: async () => ({ presets: [], recents: [] }),
  sessionPermissionModes: async () => [
    { id: 'default', label: '默认（请求批准）', description: '每次操作请求批准', isDefault: true },
    { id: 'plan', label: '计划模式', description: '只读规划' },
  ],
  workspaceDevices: async () => ({ changed: false, devices: [] }),
  workspaceAccess: async () => ({ role: 'admin', localAdminProbesAllowed: true }),
};

window.__pierFast = {
  log: sendLog,
  createLog,
  resetLog: () => {
    sendLog.length = 0;
    createLog.length = 0;
  },
};

function EmbedHarness({ detail }) {
  const options = useMemo(
    () => ({
      sessionId: SID,
      enableReplyControls: true,
      enableDeliveryControls: true,
      locale: 'zh',
    }),
    [],
  );
  const session = useMemo(
    () => ({
      isEn: false,
      client: fakeClient,
      detail,
      setError: () => {},
      workspaceSessions: [],
      mentionsLoading: false,
      loadWorkspaceSessions: async () => {},
      handleAuthError: async () => false,
      loadDetail: async () => {},
    }),
    [detail],
  );
  const actions = useEmbedActions(options, session);
  return createElement(
    'div',
    { 'data-pier-ui': '', 'data-testid': 'embed-harness' },
    createElement(EmbedComposer, {
      options,
      session,
      actions,
      onNavigateSession: () => {},
    }),
  );
}

function Harness() {
  const params = new URLSearchParams(location.search);
  const view = params.get('view') || 'web';
  const [mode, setMode] = useState(params.get('mode') || 'steer-and-queue');
  const queryClient = useMemo(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    [],
  );
  useEffect(() => {
    window.__pierFast.setMode = setMode;
  }, []);
  const detail = useMemo(() => makeDetail(mode), [mode]);
  return createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(
      LocaleProvider,
      null,
      createElement(
        ConfirmDialogProvider,
        null,
        view === 'embed'
          ? createElement(EmbedHarness, { detail })
          : view === 'new-session'
            ? createElement(NewSession, {
                mode: 'home',
                client: fakeClient,
                initialCwd: '/isolated/project',
                initialAgent: 'codex',
                editorMarkdown: false,
                onCreated: () => {},
              })
            : createElement(Composer, {
                id: SID,
                detail,
                client: fakeClient,
                stale: false,
                offline: false,
                editorMarkdown: false,
                operationOptions: () => ({
                  queryKey: ['operation', SID],
                  queryFn: async () => ({ state: 'unknown' }),
                }),
                photosInThread: new Set(),
              }),
      ),
    ),
  );
}

createRoot(document.getElementById('root')).render(createElement(Harness));
`;

async function bundleHarness() {
  const result = await build({
    stdin: {
      contents: browserSource,
      sourcefile: 'runtime-config-fastmode-harness.tsx',
      resolveDir: webDir,
      loader: 'tsx',
    },
    entryNames: 'fastmode-harness',
    outdir: 'out',
    format: 'esm',
    jsx: 'automatic',
    loader: { '.woff2': 'file', '.woff': 'file', '.ttf': 'file' },
    define: { 'process.env.NODE_ENV': '"production"' },
    bundle: true,
    write: false,
    logLevel: 'warning',
  });
  const assets = new Map<string, Buffer>();
  for (const file of result.outputFiles ?? []) {
    assets.set('/' + basename(file.path), Buffer.from(file.contents));
  }
  return assets;
}

function startStaticServer(assets: Map<string, Buffer>): Promise<Server> {
  const server = createServer((req, res) => {
    const pathOnly = (req.url ?? '/').split('?')[0];
    if (pathOnly === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        '<!doctype html><html lang="zh"><head><meta charset="utf-8">' +
          '<meta name="viewport" content="width=device-width, initial-scale=1">' +
          '<link rel="stylesheet" href="/fastmode-harness.css">' +
          '<style>html,body{margin:0;padding:12px;background:var(--bg-app)}</style>' +
          '</head><body data-pier-workbench><div id="root"></div>' +
          '<script type="module" src="/fastmode-harness.js"></script></body></html>',
      );
      return;
    }
    const file = assets.get(pathOnly) ?? assets.get('/' + basename(pathOnly));
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader(
      'Content-Type',
      pathOnly.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
    );
    res.end(file);
  });
  return new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen(server));
  });
}

async function applyThemeAndViewport(page: Page, width: number, theme: 'light' | 'dark') {
  await page.setViewportSize({ width, height: 844 });
  await page.emulateMedia({ colorScheme: theme });
  await page.evaluate((t) => {
    document.documentElement.dataset.theme = t;
    document.body.dataset.theme = t;
  }, theme);
  await page.waitForTimeout(60);
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(overflow <= 1, `no horizontal overflow for ${label}: got ${overflow}px`);
}

test(
  'Web Composer, NewSession Proxy & React EmbedComposer: Fast Mode staging, cross-model dedupe, managed-state UX, steer vs queue vs interrupt, light/dark + 390px',
  { timeout: 150_000 },
  async (t) => {
    const assets = await bundleHarness();
    const server = await startStaticServer(assets);
    t.after(async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    const browser: Browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const pageErrors: string[] = [];

    // ---- 1. Web Composer: running turn + canConfigureReply=true + steer & daemon-queue ----
    {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(10_000);
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(`${base}/?view=web&mode=steer-and-queue`);
      await page.getByTestId('composer-exec-trigger').waitFor();

      await page.getByTestId('composer-exec-trigger').click();
      const panel = page.getByTestId('execution-panel');
      await panel.waitFor();
      assert.doesNotMatch(await panel.innerText(), /由原生客户端管理模型/);

      const notice = panel.getByTestId('exec-running-staged-notice');
      await notice.waitFor();
      assert.match(await notice.innerText(), /当前轮次运行中/);

      await panel.getByTestId('exec-service-tier-fast').waitFor();
      await panel.getByRole('button', { name: '高', exact: true }).click();
      await panel.getByTestId('exec-service-tier-fast').click();
      assert.equal(await page.getByTestId('exec-service-tier-tag').innerText(), 'Fast');

      // Zero-noise hide when model has no serviceTiers
      await panel.getByRole('button', { name: 'GPT-5.4 Mini' }).click();
      assert.equal(await panel.getByTestId('exec-service-tier-section').count(), 0);
      assert.equal(await page.getByTestId('exec-service-tier-tag').count(), 0);

      // Switch back to GPT-5.4 and stage effort=high + serviceTier=fast
      await panel.getByRole('button', { name: 'GPT-5.4', exact: true }).click();
      await panel.getByRole('button', { name: '高', exact: true }).click();
      await panel.getByTestId('exec-service-tier-fast').click();
      assert.match(await notice.innerText(), /新设置已暂存/);

      for (const width of [1440, 390]) {
        for (const theme of ['light', 'dark'] as const) {
          await applyThemeAndViewport(page, width, theme);
          await assertNoHorizontalOverflow(page, `web-panel-open-${width}-${theme}`);
          if (width === 390) {
            await panel.getByRole('tab', { name: /深度、速度与权限/ }).click();
            await panel.getByTestId('exec-service-tier-fast').waitFor({ state: 'visible' });
          }
          const panelBox = await panel.boundingBox();
          assert.ok(
            panelBox && panelBox.x + panelBox.width <= width + 2,
            `panel fits viewport at ${width}/${theme}`,
          );
        }
      }

      await applyThemeAndViewport(page, 1440, 'light');
      await panel.getByRole('button', { name: '完成配置' }).click();
      await panel.waitFor({ state: 'detached' });
      assert.match(await page.locator('.compose-status').innerText(), /新设置已暂存/);

      await page.getByTestId('reply-input').fill('先看报错日志');
      await page.getByTestId('send').click();
      await page.waitForFunction(
        () =>
          (window as unknown as { __pierFast: { log: RecordedSend[] } }).__pierFast.log.length >= 1,
      );
      const steerSend = await page.evaluate(
        () => (window as unknown as { __pierFast: { log: RecordedSend[] } }).__pierFast.log[0],
      );
      assert.deepEqual(steerSend.delivery, { mode: 'steer', turnId: 'turn-live' });
      assert.equal(steerSend.settings, undefined);
      assert.equal(await page.getByTestId('exec-service-tier-tag').innerText(), 'Fast');

      await page.getByTestId('composer-delivery-queue').click();
      assert.match(await page.locator('.compose-status').innerText(), /随排队轮次生效/);
      await page.getByTestId('reply-input').fill('下一轮用 Fast 模式修复');
      await page.getByTestId('send').click();
      await page.waitForFunction(
        () =>
          (window as unknown as { __pierFast: { log: RecordedSend[] } }).__pierFast.log.length >= 2,
      );
      const queueSend = await page.evaluate(
        () => (window as unknown as { __pierFast: { log: RecordedSend[] } }).__pierFast.log[1],
      );
      assert.deepEqual(queueSend.delivery, { mode: 'queue' });
      assert.deepEqual(queueSend.settings, { effort: 'high', serviceTier: 'fast' });

      await page.close();
    }

    // ---- 2. P1-3: Cross-model switch preserving Fast + high when old model also had Fast + high ----
    {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(10_000);
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(`${base}/?view=web&mode=cross-model-fast`);
      await page.getByTestId('composer-exec-trigger').click();
      const panel = page.getByTestId('execution-panel');
      await panel.waitFor();

      await panel.getByRole('button', { name: 'GPT-5.4 Pro', exact: true }).click();
      await panel.getByRole('button', { name: '高', exact: true }).click();
      await panel.getByTestId('exec-service-tier-fast').click();
      assert.equal(
        await panel.getByTestId('exec-service-tier-fast').getAttribute('aria-pressed'),
        'true',
      );
      assert.equal(await page.getByTestId('exec-service-tier-tag').innerText(), 'Fast');

      await panel.getByRole('button', { name: '完成配置' }).click();
      // Steer stays settings-free
      await page.getByTestId('reply-input').fill('跨模型插话');
      await page.getByTestId('send').click();
      await page.waitForFunction(
        () =>
          (window as unknown as { __pierFast: { log: RecordedSend[] } }).__pierFast.log.length >= 1,
      );
      const steerSend = await page.evaluate(
        () => (window as unknown as { __pierFast: { log: RecordedSend[] } }).__pierFast.log[0],
      );
      assert.equal(steerSend.settings, undefined);

      // Queue carries full { model: 'gpt-5.4-pro', effort: 'high', serviceTier: 'fast' }!
      await page.getByTestId('composer-delivery-queue').click();
      await page.getByTestId('reply-input').fill('跨模型排队 Fast');
      await page.getByTestId('send').click();
      await page.waitForFunction(
        () =>
          (window as unknown as { __pierFast: { log: RecordedSend[] } }).__pierFast.log.length >= 2,
      );
      const queueSend = await page.evaluate(
        () => (window as unknown as { __pierFast: { log: RecordedSend[] } }).__pierFast.log[1],
      );
      assert.deepEqual(queueSend.delivery, { mode: 'queue' });
      assert.deepEqual(queueSend.settings, {
        model: 'gpt-5.4-pro',
        effort: 'high',
        serviceTier: 'fast',
      });
      await page.close();
    }

    // ---- 3. Web Composer: interrupt-and-send (sendNowIfBusy) carries staged serviceTier ----
    {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(10_000);
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(`${base}/?view=web&mode=interrupt-and-queue`);
      await page.getByTestId('composer-exec-trigger').click();
      const panel = page.getByTestId('execution-panel');
      await panel.waitFor();
      await panel.getByRole('tab', { name: /深度、速度与权限/ }).click();
      await panel.getByRole('button', { name: '很高', exact: true }).click();
      await panel.getByTestId('exec-service-tier-fast').click();
      await panel.getByRole('button', { name: '完成配置' }).click();

      await page.getByTestId('composer-delivery-interrupt').click();
      assert.match(await page.locator('.compose-status').innerText(), /随中断后的新轮次生效/);
      await assertNoHorizontalOverflow(page, 'web-interrupt-390-light');
      await applyThemeAndViewport(page, 390, 'dark');
      await assertNoHorizontalOverflow(page, 'web-interrupt-390-dark');

      await page.getByTestId('reply-input').fill('立刻打断并用 Fast 执行');
      await page.getByTestId('send').click();
      await page.waitForFunction(
        () =>
          (window as unknown as { __pierFast: { log: RecordedSend[] } }).__pierFast.log.length >= 1,
      );
      const interruptSend = await page.evaluate(
        () => (window as unknown as { __pierFast: { log: RecordedSend[] } }).__pierFast.log[0],
      );
      assert.equal(interruptSend.delivery, undefined);
      assert.equal(interruptSend.sendNowIfBusy, true);
      assert.deepEqual(interruptSend.settings, { effort: 'xhigh', serviceTier: 'fast' });

      await page.close();
    }

    // ---- 4. P1-5: NewSession proxy model preserves & submits serviceTier ----
    {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(10_000);
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(`${base}/?view=new-session`);
      await page.getByTestId('new-session-exec-trigger').waitFor();
      await page.getByTestId('new-session-exec-trigger').click();
      const panel = page.getByTestId('execution-panel');
      await panel.waitFor();
      await panel.getByRole('button', { name: /Proxy Turbo/ }).click();
      await panel.getByRole('button', { name: '高' }).click();
      await panel.getByTestId('exec-service-tier-fast').click();
      assert.equal(await page.getByTestId('exec-service-tier-tag').innerText(), 'Fast');
      await panel.getByRole('button', { name: '完成配置' }).click();

      await page.locator('#new-session-prompt').fill('用代理 Fast 新建会话');
      await page.getByTestId('home-send').click();
      await page.waitForFunction(
        () =>
          (window as unknown as { __pierFast: { createLog: RecordedCreate[] } }).__pierFast
            .createLog.length >= 1,
      );
      const created = await page.evaluate(
        () =>
          (window as unknown as { __pierFast: { createLog: RecordedCreate[] } }).__pierFast
            .createLog[0],
      );
      assert.deepEqual(created.settings, {
        provider: 'relay',
        model: 'proxy-turbo',
        effort: 'high',
        serviceTier: 'fast',
      });
      await page.close();
    }

    // ---- 5. P2-1 & P2-2: Externally managed (canConfigureReply=false) hides stale staged Fast/status & shows managed notice in EmbedComposer ----
    {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(10_000);
      page.on('pageerror', (err) => pageErrors.push(err.message));
      await page.addInitScript(() => {
        window.localStorage.setItem(
          'ai-pier.draft.codex.000000000000000000000001.fastmode-session',
          JSON.stringify({
            text: '',
            settings: { model: 'gpt-5.4-pro', effort: 'high', serviceTier: 'fast' },
          }),
        );
      });

      await page.goto(`${base}/?view=web&mode=managed-idle`);
      const trigger = page.getByTestId('composer-exec-trigger');
      await trigger.waitFor();
      const triggerText = await trigger.innerText();
      assert.doesNotMatch(triggerText, /GPT-5\.4 Pro|Fast/);
      assert.equal(await page.getByTestId('exec-service-tier-tag').count(), 0);
      assert.equal(await page.locator('.compose-status').innerText(), '');
      await page.close();

      // P2 dynamic flip at 390px: stage Pro + high + Fast while running, then flip canConfigureReply=false
      // while still running/steerable -> both trigger badges and footer staged status MUST clear immediately!
      const flipPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
      flipPage.setDefaultTimeout(10_000);
      flipPage.on('pageerror', (err) => pageErrors.push(err.message));
      await flipPage.goto(`${base}/?view=web&mode=steer-and-queue`);
      await flipPage.getByTestId('composer-exec-trigger').click();
      const flipPanel = flipPage.getByTestId('execution-panel');
      await flipPanel.waitFor();
      await flipPanel.getByRole('button', { name: /GPT-5\.4 Pro/ }).click();
      await flipPanel.getByRole('tab', { name: /速度|深度与权限|深度/ }).click();
      await flipPanel.getByRole('button', { name: '高' }).click();
      await flipPanel.getByTestId('exec-service-tier-fast').click();
      await flipPanel.getByRole('button', { name: '完成配置' }).click();
      assert.equal(await flipPage.getByTestId('exec-service-tier-tag').innerText(), 'Fast');
      assert.match(await flipPage.locator('.compose-status').innerText(), /新设置已暂存/);

      await flipPage.evaluate(() =>
        (window as unknown as { __pierFast: { setMode: (m: string) => void } }).__pierFast.setMode(
          'managed-running',
        ),
      );
      await flipPage.waitForFunction(
        () => !document.querySelector('[data-testid="exec-service-tier-tag"]'),
      );
      assert.doesNotMatch(
        await flipPage.getByTestId('composer-exec-trigger').innerText(),
        /GPT-5\.4 Pro|Fast/,
      );
      assert.equal(await flipPage.locator('.compose-status').innerText(), '');
      await flipPage.close();

      // React EmbedComposer managed state shows native-managed model label cleanly
      const embedManaged = await browser.newPage({ viewport: { width: 390, height: 844 } });
      embedManaged.setDefaultTimeout(10_000);
      embedManaged.on('pageerror', (err) => pageErrors.push(err.message));
      await embedManaged.goto(`${base}/?view=embed&mode=managed-idle`);
      await embedManaged.getByTestId('pier-embed-controls-toggle').click();
      await embedManaged.getByTestId('pier-embed-controls-panel').waitFor();
      assert.equal(
        await embedManaged.getByTestId('pier-embed-model-managed').innerText(),
        '由原生客户端管理',
      );
      await embedManaged.close();
    }

    // ---- 6. React EmbedComposer: running + canConfigureReply=true + serviceTier + steer vs daemon-queue ----
    {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(10_000);
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(`${base}/?view=embed&mode=steer-and-queue`);
      await page.getByTestId('pier-embed-controls-toggle').click();
      await page.getByTestId('pier-embed-controls-panel').waitFor();
      assert.match(
        await page.getByTestId('pier-embed-running-staged-notice').innerText(),
        /当前轮次运行中/,
      );

      await page.getByTestId('pier-embed-service-tier-select').click();
      await page.getByRole('option', { name: 'Fast' }).click();
      assert.equal(await page.getByTestId('pier-embed-tier-tag').innerText(), 'Fast');
      await assertNoHorizontalOverflow(page, 'embed-390-light');

      await page.getByTestId('pier-embed-input').fill('嵌入式插话');
      await page.getByTestId('pier-embed-send-btn').click();
      await page.waitForFunction(
        () =>
          (window as unknown as { __pierFast: { log: RecordedSend[] } }).__pierFast.log.length >= 1,
      );
      const embedSteer = await page.evaluate(
        () => (window as unknown as { __pierFast: { log: RecordedSend[] } }).__pierFast.log[0],
      );
      assert.deepEqual(embedSteer.delivery, { mode: 'steer', turnId: 'turn-live' });
      assert.equal(embedSteer.settings, undefined);

      await page.getByTestId('pier-embed-delivery-queue').click();
      await page.getByTestId('pier-embed-input').fill('嵌入式排队 Fast');
      await page.getByTestId('pier-embed-send-btn').click();
      await page.waitForFunction(
        () =>
          (window as unknown as { __pierFast: { log: RecordedSend[] } }).__pierFast.log.length >= 2,
      );
      const embedQueue = await page.evaluate(
        () => (window as unknown as { __pierFast: { log: RecordedSend[] } }).__pierFast.log[1],
      );
      assert.deepEqual(embedQueue.delivery, { mode: 'queue' });
      assert.deepEqual(embedQueue.settings, { serviceTier: 'fast' });

      await page.close();
    }

    assert.deepEqual(pageErrors, [], 'zero uncaught page errors');
  },
);

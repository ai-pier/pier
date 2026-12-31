import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';
import { listPierSelectOptions, readPierSelectValue } from './helpers/pier-select.ts';
import {
  PierError,
  type Adapter,
  type Detail,
  type Message,
  type NativeChange,
  type NativeSession,
  type PermissionMode,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import {
  buildForkRequestOptions,
  resolveForkState,
} from '../packages/react/src/primitives/fork-logic.ts';

const CODEX_MODES: PermissionMode[] = [
  { id: 'read-only', label: '只读', description: '仅读取分析' },
  { id: 'ask-user', label: '请求批准', description: '执行前确认', isDefault: true },
  { id: 'full-access', label: '完全访问', description: '无需审批', requiresConfirmation: true },
];

const CLAUDE_MODES: PermissionMode[] = [
  { id: 'plan', label: '规划模式', description: '只读分析规划' },
  { id: 'default', label: '默认询问', description: '询问确认', isDefault: true },
  {
    id: 'bypassPermissions',
    label: '跳过权限检查',
    description: '高权限',
    requiresConfirmation: true,
  },
];

function makeDetail(maxPermissionMode?: string): Detail {
  return {
    acceptsImages: false,
    access: { mode: 'reply' },
    canFork: true,
    messages: [],
    session: {
      id: 'codex.test.s1',
      nativeId: 's1',
      agent: 'codex',
      cwd: '/workspace',
      title: 'Test Thread',
      updatedAt: '2026-12-17T00:00:00Z',
      activity: { state: 'idle' },
      ...(maxPermissionMode && { maxPermissionMode }),
    },
  };
}

test('fork-logic resolves Normal Fork vs Read-only Fork, runtime ceilings, and request payloads', () => {
  // 1. Normal fork with no parent ceiling
  const normal = resolveForkState({
    detail: makeDetail(),
    permissionModes: CODEX_MODES,
    selectedForkMode: 'normal',
    readOnlyOnly: false,
  });
  assert.equal(normal.effectiveForkMode, 'normal');
  assert.equal(normal.isReadOnlyLocked, false);
  assert.deepEqual(
    normal.selectablePermissionModes.map((m) => m.id),
    ['read-only', 'ask-user', 'full-access'],
  );

  // 2. Read-only fork on Codex locks to 'read-only' and emits maxPermissionMode
  const codexRo = resolveForkState({
    detail: makeDetail(),
    permissionModes: CODEX_MODES,
    selectedForkMode: 'read-only',
    readOnlyOnly: false,
  });
  assert.equal(codexRo.effectiveForkMode, 'read-only');
  assert.equal(codexRo.resolvedReadOnlyMode, 'read-only');
  assert.deepEqual(
    codexRo.selectablePermissionModes.map((m) => m.id),
    ['read-only'],
  );
  const codexPayload = buildForkRequestOptions({
    targetProviderId: 'native',
    isTargetProxy: false,
    model: 'gpt-5.2',
    effort: 'medium',
    permissionMode: 'full-access', // must be overridden by read-only lock!
    text: 'Analyze safely',
    forkState: codexRo,
    visibility: 'hidden',
    ephemeral: true,
    delegatedOwnerId: 'reviewer-1',
  });
  assert.equal(codexPayload.maxPermissionMode, 'read-only');
  assert.equal(codexPayload.settings?.permissionMode, 'read-only');
  assert.equal(codexPayload.visibility, 'hidden');
  assert.equal(codexPayload.ephemeral, true);
  assert.equal(codexPayload.delegatedOwnerId, 'reviewer-1');

  // 3. Read-only fork on Claude resolves to 'plan'
  const claudeRo = resolveForkState({
    detail: makeDetail(),
    permissionModes: CLAUDE_MODES,
    selectedForkMode: 'normal',
    readOnlyOnly: true,
  });
  assert.equal(claudeRo.effectiveForkMode, 'read-only');
  assert.equal(claudeRo.isReadOnlyLocked, true);
  assert.equal(claudeRo.resolvedReadOnlyMode, 'plan');

  // 4. Parent locked to 'read-only' forces read-only fork even when user attempts 'normal'
  const inheritedRo = resolveForkState({
    detail: makeDetail('read-only'),
    permissionModes: CODEX_MODES,
    selectedForkMode: 'normal',
    readOnlyOnly: false,
  });
  assert.equal(inheritedRo.sourceLockedReadOnly, true);
  assert.equal(inheritedRo.isReadOnlyLocked, true);
  assert.equal(inheritedRo.effectiveForkMode, 'read-only');

  // 5. Parent ceiling 'ask-user' hides 'full-access' in normal fork
  const askCapped = resolveForkState({
    detail: makeDetail('ask-user'),
    permissionModes: CODEX_MODES,
    selectedForkMode: 'normal',
    readOnlyOnly: false,
  });
  assert.equal(askCapped.effectiveForkMode, 'normal');
  assert.deepEqual(
    askCapped.selectablePermissionModes.map((m) => m.id),
    ['read-only', 'ask-user'],
  );
});

function createWave3Adapter(cwd: string) {
  const mainId = randomUUID();
  const approvalId = randomUUID();
  const failedId = randomUUID();
  const now = new Date().toISOString();

  const sessions = new Map<
    string,
    { session: NativeSession; messages: Message[]; replySelection?: ReplySettings }
  >([
    [
      mainId,
      {
        session: {
          nativeId: mainId,
          cwd,
          title: 'Wave 3 Core Session',
          updatedAt: now,
          activity: { state: 'idle' },
        },
        messages: [
          { id: 'm1', turnId: 't1', role: 'user', text: 'Audit Wave 3 primitives.' },
          { id: 'm2', turnId: 't1', role: 'assistant', text: 'Ready for visual verification.' },
        ],
        replySelection: { permissionMode: 'ask-user' },
      },
    ],
    [
      approvalId,
      {
        session: {
          nativeId: approvalId,
          cwd,
          title: 'Production Migration Approval',
          updatedAt: now,
          activity: { state: 'waiting-approval', since: now },
        },
        messages: [{ id: 'a1', turnId: 't1', role: 'user', text: 'Apply schema migration.' }],
      },
    ],
    [
      failedId,
      {
        session: {
          nativeId: failedId,
          cwd,
          title: 'Nightly Regression Job',
          updatedAt: now,
          activity: { state: 'failed', since: now },
        },
        messages: [{ id: 'f1', turnId: 't1', role: 'user', text: 'Run regression suite.' }],
      },
    ],
  ]);

  let emitChange: ((change: NativeChange) => void) | undefined;
  const created: Array<{ cwd: string; text: string; settings?: ReplySettings }> = [];
  const forked: Array<{ sourceId: string; text?: string; settings?: ReplySettings }> = [];

  const modelsCatalog = {
    current: { model: 'gpt-5.2', effort: 'medium' },
    controls: { model: true, effort: true },
    models: [
      {
        id: 'gpt-5.2',
        name: 'GPT-5.2',
        defaultEffort: 'medium',
        efforts: [
          { id: 'low', description: 'Fast' },
          { id: 'medium', description: 'Balanced' },
        ],
      },
    ],
  };

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    list: async () => [...sessions.values()].map((entry) => ({ ...entry.session })),
    lookup: async (id) => {
      const entry = sessions.get(id);
      if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
      return { ...entry.session };
    },
    read: async (id) => {
      const entry = sessions.get(id);
      if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
      return {
        session: { ...entry.session },
        access: { mode: 'reply' },
        canConfigureReply: true,
        canFork: true,
        replySelection: entry.replySelection,
        messages: [...entry.messages],
      };
    },
    replyModels: async () => modelsCatalog,
    createModels: async () => modelsCatalog,
    permissionModes: async () => CODEX_MODES,
    send: async (id, text, _images, settings) => {
      const entry = sessions.get(id);
      if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
      const turnId = 't-' + (entry.messages.length + 1);
      entry.messages.push({ id: 'u-' + turnId, turnId, role: 'user', text });
      if (settings) entry.replySelection = { ...entry.replySelection, ...settings };
      emitChange?.({
        nativeId: id,
        scope: 'messages',
        transition: { type: 'turn.completed', turnId },
      });
      return { nativeId: id, turnId };
    },
    create: async (dir, text, _images, settings) => {
      created.push({ cwd: dir, text, settings });
      const id = randomUUID();
      sessions.set(id, {
        session: {
          nativeId: id,
          cwd: dir,
          title: text.slice(0, 40),
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        },
        messages: [{ id: 'c1', turnId: 't1', role: 'user', text }],
        replySelection: settings,
      });
      emitChange?.({ nativeId: id, scope: 'session' });
      return { nativeId: id, turnId: 't1' };
    },
    fork: async (sourceId, opts) => {
      if (!sessions.has(sourceId)) throw new PierError('session_not_found', '会话不存在。', 404);
      forked.push({ sourceId, text: opts.text, settings: opts.settings });
      const id = randomUUID();
      sessions.set(id, {
        session: {
          nativeId: id,
          cwd,
          title: 'Forked Thread',
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        },
        messages: [{ id: 'fk1', turnId: 't1', role: 'user', text: opts.text || 'Forked' }],
        replySelection: opts.settings,
      });
      emitChange?.({ nativeId: id, scope: 'session' });
      return { nativeId: id, turnId: 't1' };
    },
    observe: async (listener) => {
      emitChange = listener;
      return () => {
        emitChange = undefined;
      };
    },
  };

  return { adapter, mainId, approvalId, failedId, created, forked };
}

async function assertNoOverflowAndTheme(
  page: Page,
  expectedWidth: number,
  expectedSurface: string,
  label: string,
  screenshotDir?: string,
) {
  const report = await page.evaluate(() => {
    const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const primitives = [...document.querySelectorAll<HTMLElement>('[data-pier-primitive]')].map(
      (el) => ({
        name: el.dataset.pierPrimitive ?? '',
        overflow: el.scrollWidth - el.clientWidth,
        bg: getComputedStyle(el).backgroundColor,
        color: getComputedStyle(el).color,
        rectWidth: Math.round(el.getBoundingClientRect().width),
      }),
    );
    const lightOverride = document.querySelector<HTMLElement>('[data-testid="light-override"]');
    const lightOverrideBg = lightOverride ? getComputedStyle(lightOverride).backgroundColor : '';
    const widest = [...document.querySelectorAll<HTMLElement>('*')]
      .map((el) => ({
        tag: el.tagName,
        cls: el.className,
        right: Math.round(el.getBoundingClientRect().right),
        width: Math.round(el.getBoundingClientRect().width),
      }))
      .filter((x) => x.right > document.documentElement.clientWidth + 1)
      .slice(0, 8);
    return {
      viewportWidth: document.documentElement.clientWidth,
      docOverflow,
      primitives,
      lightOverrideBg,
      widest,
    };
  });

  assert.equal(report.viewportWidth, expectedWidth, `${label}: viewport width`);
  assert.ok(
    report.docOverflow <= 1,
    `${label}: document horizontal overflow ${report.docOverflow}px; widest=${JSON.stringify(report.widest)}`,
  );
  assert.ok(report.primitives.length >= 5, `${label}: expected >= 5 primitives rendered`);
  for (const item of report.primitives) {
    assert.ok(
      item.overflow <= 1,
      `${label}: primitive "${item.name}" horizontal overflow ${item.overflow}px (width=${item.rectWidth})`,
    );
    assert.equal(item.bg, expectedSurface, `${label}: primitive "${item.name}" theme background`);
  }
  if (report.lightOverrideBg) {
    assert.equal(
      report.lightOverrideBg,
      'rgb(255, 255, 255)',
      `${label}: explicit theme="light" override inside dark host must remain light`,
    );
  }
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
    await page.screenshot({ path: join(screenshotDir, `${label}.png`), fullPage: true });
  }
}

test(
  'Wave 3 React & Vue primitives: Read-only Fork lock enforcement, Attention handle/restore, Light/Dark themes & 390px narrow layout',
  { timeout: 90_000 },
  async (t) => {
    const workRoot = await mkdtemp(join(tmpdir(), 'pier-wave3-e2e-'));
    const hubDir = join(workRoot, 'hub');
    const projectDir = join(workRoot, 'project');
    await Promise.all([mkdir(hubDir, { mode: 0o700 }), mkdir(projectDir, { recursive: true })]);
    t.after(() => rm(workRoot, { recursive: true, force: true }));

    const mock = createWave3Adapter(projectDir);
    const files = new Map<string, Uint8Array>();
    let cfgJson = '{}';
    const renderHtml = (entry: string) =>
      `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<link rel="icon" href="data:,">` +
      `<style>body{margin:0;background:#f7f8fa}body[data-theme="dark"]{background:#0b0e14}</style>` +
      `<link rel="stylesheet" href="/${entry}.css"></head>` +
      `<body><div id="app"></div><script>window.__PIER_CFG__=${cfgJson};</script><script type="module" src="/${entry}.js"></script></body></html>`;

    const hostServer = createServer((req, res) => {
      const url = (req.url ?? '/').split('?', 1)[0];
      if (url === '/favicon.ico') {
        res.writeHead(204).end();
        return;
      }
      if (url === '/react' || url === '/vue') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(renderHtml(url === '/react' ? 'react-wave3' : 'vue-wave3'));
        return;
      }
      const asset = files.get(url);
      if (!asset) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader(
        'Content-Type',
        url.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
      );
      res.end(asset);
    });
    await new Promise<void>((res, rej) => {
      hostServer.once('error', rej);
      hostServer.listen(0, '127.0.0.1', res);
    });
    t.after(async () => {
      hostServer.closeAllConnections();
      await new Promise<void>((res) => hostServer.close(() => res()));
    });
    const addr = hostServer.address();
    assert.ok(addr && typeof addr === 'object');
    const hostOrigin = `http://127.0.0.1:${addr.port}`;

    const hub = await createPierHub({
      stateDir: hubDir,
      name: 'wave3-hub',
      bindings: [{ adapter: mock.adapter, source: projectDir }],
      policy: { allowedOrigins: [hostOrigin] },
    });
    t.after(() => hub.close());
    const hubUrl = await hub.listen({ host: '127.0.0.1', port: 0 });
    const api = new PierClient({ baseUrl: hubUrl, token: hub.masterToken });
    const catalog = await api.list();
    const mainSession = catalog.sessions.find((s) => s.nativeId === mock.mainId)!;
    assert.ok(mainSession);

    const reactAppSrc = `
      import { createElement, useMemo, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { PierClient, createSharedEventStream } from '@ai-pier/sdk';
      import {
        PierAttentionList,
        PierDevicesPanel,
        PierNewSessionDialog,
        PierShareDialog,
        PierForkDialog,
      } from '@ai-pier/react';
      import '@ai-pier/react/styles.css';

      const cfg = window.__PIER_CFG__;
      const params = new URLSearchParams(location.search);
      const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
      document.body.dataset.theme = theme;

      function App() {
        const client = useMemo(() => new PierClient({ baseUrl: cfg.hubUrl, token: cfg.token }), []);
        const stream = useMemo(() => createSharedEventStream(client), [client]);
        const [log, setLog] = useState('');
        return createElement('main', { style: { display: 'grid', gap: '14px', padding: '12px', maxWidth: '880px', margin: '0 auto' } },
          createElement('output', { 'data-testid': 'wave3-log', style: { minWidth: 0, overflowWrap: 'anywhere' } }, log),
          createElement(PierAttentionList, {
            client, eventStream: stream, theme,
            onSelectSession: (id, item) => setLog('select:' + id + ':' + item.reason),
            onAction: (item) => setLog('action:' + item.reason),
            onDismiss: (item) => setLog('dismiss:' + item.reason),
          }),
          createElement(PierDevicesPanel, {
            client, eventStream: stream, theme, defaultOrigin: 'https://hub.example.test',
            onPairCodeCreated: (r) => setLog('pair:' + r.code),
          }),
          createElement(PierNewSessionDialog, {
            client, inline: true, theme, initialCwd: cfg.projectDir, maxPermissionMode: 'ask-user',
            onCreated: (r) => setLog('created:' + r.sessionId),
          }),
          createElement(PierShareDialog, {
            client, inline: true, theme, sessionId: cfg.mainSessionId, sessionTitle: 'Wave 3 Core Session', shareOrigin: cfg.hubUrl,
          }),
          createElement('div', { 'data-testid': 'fork-interactive', style: { minWidth: 0 } },
            createElement(PierForkDialog, {
              client, inline: true, theme, sessionId: cfg.mainSessionId,
              onForked: (r) => setLog('forked:' + r.sessionId),
            }),
          ),
          createElement('div', { 'data-testid': 'fork-readonly-only', style: { minWidth: 0 } },
            createElement(PierForkDialog, {
              client, inline: true, theme, sessionId: cfg.mainSessionId, readOnlyOnly: true,
            }),
          ),
          theme === 'dark' && createElement('div', { 'data-theme': 'dark', style: { minWidth: 0 } },
            createElement(PierAttentionList, {
              items: [], theme: 'light', showHeader: true,
              className: 'light-override-probe',
            }),
          ),
        );
      }
      createRoot(document.getElementById('app')).render(createElement(App));
    `;

    const vueAppSrc = `
      import { createApp, defineComponent, h, ref } from 'vue';
      import { PierClient, createSharedEventStream } from '@ai-pier/sdk';
      import {
        PierAttentionList,
        PierDevicesPanel,
        PierNewSessionDialog,
        PierShareDialog,
        PierForkDialog,
      } from '@ai-pier/vue';
      import '@ai-pier/vue/styles.css';

      const cfg = window.__PIER_CFG__;
      const params = new URLSearchParams(location.search);
      const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
      document.body.dataset.theme = theme;
      const client = new PierClient({ baseUrl: cfg.hubUrl, token: cfg.token });
      const stream = createSharedEventStream(client);

      const VueApp = defineComponent({
        setup() {
          const log = ref('');
          return () => h('main', { style: { display: 'grid', gap: '14px', padding: '12px', maxWidth: '880px', margin: '0 auto' } }, [
            h('output', { 'data-testid': 'wave3-log', style: { minWidth: 0, overflowWrap: 'anywhere' } }, log.value),
            h(PierAttentionList, {
              client, eventStream: stream, theme, locale: 'en',
              onSelectSession: (id, item) => { log.value = 'vue-select:' + id + ':' + item.reason; },
              onAction: (item) => { log.value = 'vue-action:' + item.reason; },
            }),
            h(PierDevicesPanel, { client, eventStream: stream, theme, defaultOrigin: 'https://hub.example.test', locale: 'en' }),
            h(PierNewSessionDialog, { client, inline: true, theme, initialCwd: cfg.projectDir, maxPermissionMode: 'ask-user', locale: 'en' }),
            h(PierShareDialog, { client, inline: true, theme, sessionId: cfg.mainSessionId, sessionTitle: 'Wave 3 Core Session', shareOrigin: cfg.hubUrl, locale: 'en' }),
            h('div', { 'data-testid': 'fork-interactive', style: { minWidth: 0 } }, [
              h(PierForkDialog, {
                client, inline: true, theme, sessionId: cfg.mainSessionId, locale: 'en', defaultForkMode: 'read-only',
                onForked: (r) => { log.value = 'vue-forked:' + r.sessionId; },
              }),
            ]),
          ]);
        },
      });
      createApp(VueApp).mount('#app');
    `;

    const repoRoot = resolve('.');
    const workspaceAlias = {
      '@ai-pier/sdk': join(repoRoot, 'packages/sdk/src/index.ts'),
      '@ai-pier/react': join(repoRoot, 'packages/react/src/index.ts'),
      '@ai-pier/react/styles.css': join(repoRoot, 'packages/react/src/flow.css'),
      '@ai-pier/vue': join(repoRoot, 'packages/vue/src/index.ts'),
      '@ai-pier/vue/styles.css': join(repoRoot, 'packages/vue/styles.css'),
    };
    const [reactBundle, vueBundle] = await Promise.all([
      build({
        stdin: {
          contents: reactAppSrc,
          sourcefile: 'react-wave3.ts',
          resolveDir: join(repoRoot, 'apps/web'),
          loader: 'ts',
        },
        alias: workspaceAlias,
        outdir: 'react-out',
        entryNames: 'react-wave3',
        bundle: true,
        format: 'esm',
        jsx: 'automatic',
        define: { 'process.env.NODE_ENV': '"production"' },
        write: false,
      }),
      build({
        stdin: {
          contents: vueAppSrc,
          sourcefile: 'vue-wave3.ts',
          resolveDir: join(repoRoot, 'packages/vue'),
          loader: 'ts',
        },
        alias: workspaceAlias,
        outdir: 'vue-out',
        entryNames: 'vue-wave3',
        bundle: true,
        format: 'esm',
        jsx: 'automatic',
        define: {
          'process.env.NODE_ENV': '"production"',
          __VUE_OPTIONS_API__: 'true',
          __VUE_PROD_DEVTOOLS__: 'false',
          __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
        },
        write: false,
      }),
    ]);
    for (const f of [...reactBundle.outputFiles, ...vueBundle.outputFiles]) {
      files.set('/' + basename(f.path), f.contents);
    }

    cfgJson = JSON.stringify({
      hubUrl,
      token: hub.masterToken,
      mainSessionId: mainSession.id,
      projectDir,
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(() => browser.close());
    const screenshotDir = process.env.PIER_WAVE3_SCREENSHOT_DIR;

    // === 1. React 19 interactive + 4 viewport/theme checks ===
    const reactPage = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    reactPage.setDefaultTimeout(12_000);
    const reactErrors: string[] = [];
    reactPage.on('pageerror', (err) => reactErrors.push(err.message));
    reactPage.on('console', (msg) => {
      if (msg.type() === 'error') reactErrors.push(msg.text());
    });

    await reactPage.goto(`${hostOrigin}/react?theme=light`);
    const reactLog = reactPage.getByTestId('wave3-log');

    // Attention handle button + dismiss + restore
    const att = reactPage.locator('[data-pier-primitive="attention-list"]').first();
    await att.getByText('Production Migration Approval').waitFor();
    await att.getByTestId('pier-attention-handle').first().click();
    await reactLog.filter({ hasText: 'action:waiting-approval' }).waitFor();
    await att.getByTestId('pier-attention-dismiss').click();
    await att.getByTestId('pier-attention-restore').waitFor();
    await att.getByTestId('pier-attention-restore').click();
    await att.getByText('Nightly Regression Job').waitFor();

    // Devices pair code + copy button visible
    const devPanel = reactPage.locator('[data-pier-primitive="devices-panel"]');
    await devPanel.getByTestId('pier-devices-pair-btn').click();
    await devPanel.getByTestId('pier-devices-pair-copy').waitFor();

    // NewSessionDialog with maxPermissionMode='ask-user' hides 'full-access'
    const newPermTrigger = reactPage.locator(
      '[data-pier-primitive="new-session-dialog"] [data-testid="pier-new-session-permission"]',
    );
    const newPermOptions = (await listPierSelectOptions(reactPage, newPermTrigger)).map(
      (opt) => opt.label,
    );
    assert.equal(
      newPermOptions.some((label) => label.includes('完全访问')),
      false,
    );

    // ForkDialog: switch to Read-only Fork, verify locked permission banner & disabled select, and verify real Hub enforces lock!
    const forkBox = reactPage.getByTestId('fork-interactive');
    await forkBox.getByTestId('pier-fork-mode-readonly').click();
    await forkBox.getByTestId('pier-fork-readonly-notice').waitFor();
    const permSelect = forkBox.getByTestId('pier-fork-permission');
    assert.equal(await permSelect.isDisabled(), true);
    assert.equal(await permSelect.getAttribute('data-locked'), 'true');
    assert.equal(await readPierSelectValue(permSelect), 'read-only');

    // readOnlyOnly dialog disables Normal Fork button
    const roOnlyBox = reactPage.getByTestId('fork-readonly-only');
    await roOnlyBox.getByTestId('pier-fork-readonly-notice').waitFor();
    assert.equal(await roOnlyBox.getByTestId('pier-fork-mode-normal').isDisabled(), true);

    await forkBox.getByTestId('pier-fork-prompt').fill('Inspect only');
    await forkBox.getByTestId('pier-fork-submit').click();
    await reactLog.filter({ hasText: /^forked:/ }).waitFor();
    const forkedSessionId = ((await reactLog.textContent()) ?? '').replace(/^forked:/, '');
    assert.ok(forkedSessionId);
    assert.equal(mock.forked.at(-1)?.settings?.permissionMode, 'read-only');

    // Real Hub enforces immutable read-only ceiling lock on the forked session (403 permission_locked)!
    await assert.rejects(
      () =>
        api.send(forkedSessionId, 'Try privilege escalation', randomUUID(), {
          settings: { permissionMode: 'full-access' },
        }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'permission_locked',
    );

    // Light 1280px check
    await assertNoOverflowAndTheme(
      reactPage,
      1280,
      'rgb(255, 255, 255)',
      'react-desktop-light',
      screenshotDir,
    );

    // Light 390px narrow check
    await reactPage.setViewportSize({ width: 390, height: 844 });
    await assertNoOverflowAndTheme(
      reactPage,
      390,
      'rgb(255, 255, 255)',
      'react-narrow-light',
      screenshotDir,
    );

    // Dark 1280px check (including explicit light override check!)
    await reactPage.setViewportSize({ width: 1280, height: 820 });
    await reactPage.goto(`${hostOrigin}/react?theme=dark`);
    await reactPage
      .locator('[data-pier-primitive="attention-list"]')
      .first()
      .getByText('Production Migration Approval')
      .waitFor();
    await reactPage
      .locator('[data-pier-primitive="fork-dialog"]')
      .first()
      .getByTestId('pier-fork-mode-readonly')
      .click();
    await reactPage.locator('.light-override-probe').waitFor();
    const lightOverrideBg = await reactPage
      .locator('.light-override-probe')
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.equal(lightOverrideBg, 'rgb(255, 255, 255)');
    // Check all dark primitives (excluding the explicit light probe)
    const darkReport = await reactPage.evaluate(() => {
      const darkCards = [...document.querySelectorAll<HTMLElement>('[data-pier-primitive]')].filter(
        (el) => !el.classList.contains('light-override-probe'),
      );
      return {
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        bgs: darkCards.map((el) => getComputedStyle(el).backgroundColor),
        overflows: darkCards.map((el) => el.scrollWidth - el.clientWidth),
      };
    });
    assert.ok(darkReport.docOverflow <= 1);
    for (const bg of darkReport.bgs) assert.equal(bg, 'rgb(20, 23, 30)');
    for (const ov of darkReport.overflows) assert.ok(ov <= 1);
    if (screenshotDir) {
      await reactPage.screenshot({
        path: join(screenshotDir, 'react-desktop-dark.png'),
        fullPage: true,
      });
    }

    // Dark 390px narrow check
    await reactPage.setViewportSize({ width: 390, height: 844 });
    const narrowDarkOverflow = await reactPage.evaluate(() => ({
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      maxCardOverflow: Math.max(
        ...[...document.querySelectorAll<HTMLElement>('[data-pier-primitive]')].map(
          (el) => el.scrollWidth - el.clientWidth,
        ),
      ),
    }));
    assert.ok(
      narrowDarkOverflow.docOverflow <= 1,
      `react narrow dark doc overflow ${narrowDarkOverflow.docOverflow}`,
    );
    assert.ok(
      narrowDarkOverflow.maxCardOverflow <= 1,
      `react narrow dark card overflow ${narrowDarkOverflow.maxCardOverflow}`,
    );
    if (screenshotDir) {
      await reactPage.screenshot({
        path: join(screenshotDir, 'react-narrow-dark.png'),
        fullPage: true,
      });
    }

    assert.deepEqual(reactErrors, [], 'React Wave 3 page should have zero console/page errors');
    await reactPage.close();

    // === 2. Vue 3 symmetric verification (Read-only Fork + Light/Dark + 390px narrow) ===
    const vuePage = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    vuePage.setDefaultTimeout(12_000);
    const vueErrors: string[] = [];
    vuePage.on('pageerror', (err) => vueErrors.push(err.message));
    vuePage.on('console', (msg) => {
      if (
        msg.type() === 'error' ||
        (msg.type() === 'warning' && msg.text().includes('[Vue warn]'))
      ) {
        vueErrors.push(msg.text());
      }
    });

    await vuePage.goto(`${hostOrigin}/vue?theme=light`);
    await vuePage
      .locator('[data-pier-primitive="attention-list"]')
      .getByText('Production Migration Approval')
      .waitFor();
    await vuePage
      .locator('[data-pier-primitive="attention-list"]')
      .getByTestId('pier-attention-handle')
      .first()
      .click();
    await vuePage
      .getByTestId('wave3-log')
      .filter({ hasText: 'vue-action:waiting-approval' })
      .waitFor();

    // Vue PierForkDialog defaults to read-only via defaultForkMode='read-only'
    const vueFork = vuePage.getByTestId('fork-interactive');
    await vueFork.getByTestId('pier-fork-readonly-notice').waitFor();
    assert.equal(await vueFork.getByTestId('pier-fork-permission').isDisabled(), true);
    await assertNoOverflowAndTheme(
      vuePage,
      1280,
      'rgb(255, 255, 255)',
      'vue-desktop-light',
      screenshotDir,
    );

    await vuePage.setViewportSize({ width: 390, height: 844 });
    await assertNoOverflowAndTheme(
      vuePage,
      390,
      'rgb(255, 255, 255)',
      'vue-narrow-light',
      screenshotDir,
    );

    await vuePage.setViewportSize({ width: 1280, height: 820 });
    await vuePage.goto(`${hostOrigin}/vue?theme=dark`);
    await vuePage
      .locator('[data-pier-primitive="fork-dialog"]')
      .getByTestId('pier-fork-readonly-notice')
      .waitFor();
    await assertNoOverflowAndTheme(
      vuePage,
      1280,
      'rgb(20, 23, 30)',
      'vue-desktop-dark',
      screenshotDir,
    );

    await vuePage.setViewportSize({ width: 390, height: 844 });
    await assertNoOverflowAndTheme(
      vuePage,
      390,
      'rgb(20, 23, 30)',
      'vue-narrow-dark',
      screenshotDir,
    );

    assert.deepEqual(
      vueErrors,
      [],
      'Vue Wave 3 page should have zero console errors or Vue warnings',
    );
    await vuePage.close();
  },
);

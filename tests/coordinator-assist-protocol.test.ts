import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { Adapter, Session } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import type {
  PierComposerContextPayload,
  PierCoordinatorAssistRequest,
  PierWebPluginHost,
  PierWebState,
} from '../packages/core/src/plugin.ts';
import {
  PierClient,
  createPierWebPluginHost,
  executeDefaultCoordinatorAssist,
  formatCoordinatorAssistPrompt,
  resolveCoordinatorSession,
} from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createNotifyPlugin } from '../plugins/notify/src/index.ts';
import { createSyncPlugin } from '../plugins/sync/src/index.ts';

const execFileAsync = promisify(execFile);
const cliEntry = resolve('apps/daemon/src/cli.ts');
const notifyPluginEntry = resolve('plugins/notify/src/index.ts');
const syncPluginEntry = resolve('plugins/sync/src/index.ts');

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    nativeId: overrides.id,
    agent: 'codex',
    title: `Session ${overrides.id}`,
    cwd: '/workspace/demo',
    updatedAt: '2026-12-20T10:00:00.000Z',
    activity: { state: 'idle' },
    ...overrides,
  };
}

function createFixtureAdapter(root: string): Adapter {
  return {
    agent: 'fixture',
    supportsImageInput: false,
    supportsPierMcp: false,
    async createModels() {
      return { models: [] };
    },
    async replyModels() {
      return { models: [] };
    },
    async permissionModes() {
      return [
        { id: 'bypassPermissions', label: 'Bypass', description: '' },
        { id: 'auto-review', label: 'Auto', description: '' },
        { id: 'ask-user', label: 'Ask', description: '' },
        { id: 'plan', label: 'Plan', description: '' },
      ];
    },
    async create(_cwd, _text, _images, settings) {
      return { nativeId: randomUUID(), permissionMode: settings?.permissionMode };
    },
    async list() {
      return [];
    },
    async lookup(id) {
      return { nativeId: id, title: id, cwd: root, updatedAt: new Date().toISOString() };
    },
    async read(id) {
      return {
        session: { nativeId: id, title: id, cwd: root, updatedAt: new Date().toISOString() },
        access: { mode: 'reply' as const },
        messages: [],
      };
    },
    async send() {
      return { nativeId: randomUUID() };
    },
  };
}

async function runPierCli(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const res = await execFileAsync(process.execPath, [cliEntry, ...args], { env });
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; code?: number | string };
    return {
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
      exitCode: typeof err.code === 'number' ? err.code : 1,
    };
  }
}

test('4-level coordinator routing priority, resolver isolation, prompt formatting, and 0-session cold start', async () => {
  const archived = makeSession({
    id: 'sess-archived',
    title: 'Archived Coordinator',
    pierMcp: 'read-write',
    archived: true,
    updatedAt: '2026-12-21T12:00:00.000Z',
  });
  const hidden = makeSession({
    id: 'sess-hidden',
    title: 'Hidden Coordinator',
    pierMcp: 'read-write',
    visibility: 'hidden',
    updatedAt: '2026-12-21T12:00:00.000Z',
  });
  const plainSelected = makeSession({
    id: 'sess-plain',
    title: 'Plain Session',
    updatedAt: '2026-12-21T09:00:00.000Z',
  });
  const olderRw = makeSession({
    id: 'sess-rw-old',
    title: 'Older Coordinator',
    pierMcp: 'read-write',
    updatedAt: '2026-12-21T08:00:00.000Z',
  });
  const newerRw = makeSession({
    id: 'sess-rw-new',
    customTitle: 'Active Lead',
    pierMcp: 'read-write',
    updatedAt: '2026-12-21T11:00:00.000Z',
  });
  const explicitTarget = makeSession({
    id: 'sess-explicit',
    title: 'Explicit Target',
    updatedAt: '2026-12-21T07:00:00.000Z',
  });

  // Pure resolver checks across all 4 tiers.
  assert.equal(
    resolveCoordinatorSession({
      sessions: [archived, hidden, plainSelected, olderRw, newerRw, explicitTarget],
      selectedSessionId: plainSelected.id,
      targetSessionId: explicitTarget.id,
      resolverCandidates: [olderRw.id],
    }).tier,
    'explicit',
  );

  // Archived explicit target falls through to registered resolver.
  const viaResolver = resolveCoordinatorSession({
    sessions: [archived, hidden, plainSelected, olderRw, newerRw],
    selectedSessionId: plainSelected.id,
    targetSessionId: archived.id,
    resolverCandidates: [hidden.id, olderRw.id],
  });
  assert.equal(viaResolver.kind, 'session');
  if (viaResolver.kind === 'session') {
    assert.equal(viaResolver.tier, 'resolver');
    assert.equal(viaResolver.session.id, olderRw.id);
  }

  // Without explicit/resolver, selected non-rw defers to most recent read-write session.
  const viaRecentRw = resolveCoordinatorSession({
    sessions: [archived, plainSelected, olderRw, newerRw],
    selectedSessionId: plainSelected.id,
  });
  assert.equal(viaRecentRw.kind, 'session');
  if (viaRecentRw.kind === 'session') {
    assert.equal(viaRecentRw.tier, 'recent-rw');
    assert.equal(viaRecentRw.session.id, newerRw.id);
  }

  // Selected read-write session stays pinned even when another read-write session is newer.
  const viaSelectedRw = resolveCoordinatorSession({
    sessions: [plainSelected, olderRw, newerRw],
    selectedSessionId: olderRw.id,
  });
  assert.equal(viaSelectedRw.kind, 'session');
  if (viaSelectedRw.kind === 'session') {
    assert.equal(viaSelectedRw.tier, 'selected-rw');
    assert.equal(viaSelectedRw.session.id, olderRw.id);
  }

  // When no read-write session exists, selected session wins over newer non-selected session.
  const newerPlain = makeSession({
    id: 'sess-plain-new',
    updatedAt: '2026-12-21T15:00:00.000Z',
  });
  const viaSelectedPlain = resolveCoordinatorSession({
    sessions: [plainSelected, newerPlain],
    selectedSessionId: plainSelected.id,
  });
  assert.equal(viaSelectedPlain.kind, 'session');
  if (viaSelectedPlain.kind === 'session') {
    assert.equal(viaSelectedPlain.tier, 'selected');
    assert.equal(viaSelectedPlain.session.id, plainSelected.id);
  }

  // Cold-start when all sessions are archived/hidden or catalog is empty.
  assert.deepEqual(resolveCoordinatorSession({ sessions: [archived, hidden] }), {
    kind: 'cold-start',
    tier: 'cold-start',
  });
  assert.deepEqual(resolveCoordinatorSession({ sessions: [] }), {
    kind: 'cold-start',
    tier: 'cold-start',
  });

  // Low-intrusion prompt formatting.
  const formattedZh = formatCoordinatorAssistPrompt({
    capability: 'notify',
    intent: '帮我开启审批和升级拍板通知',
    stateSummary: '当前未开启飞书推送\nWeb Push 1 个订阅',
    skillHint: 'notify',
  });
  assert.equal(
    formattedZh,
    '帮我开启审批和升级拍板通知\n\n当前状态：当前未开启飞书推送 Web Push 1 个订阅（参考能力：notify）',
  );
  const formattedEn = formatCoordinatorAssistPrompt(
    {
      capability: 'sync',
      intent: 'Enable automatic git backup for sync',
      stateSummary: '2 devices connected',
      skillHint: 'sync',
    },
    { locale: 'en' },
  );
  assert.equal(
    formattedEn,
    'Enable automatic git backup for sync\n\nCurrent status: 2 devices connected',
  );

  // Full SDK host integration: plugin resolver priority, faulty resolver isolation, cold-start new session.
  let state: PierWebState = {
    sessions: [archived, plainSelected, olderRw, newerRw, explicitTarget],
    selectedSessionId: plainSelected.id,
    devices: [],
    runtimes: [],
  };
  const selectedIds: string[] = [];
  const drafts: PierComposerContextPayload[] = [];
  const openedNew: Array<Record<string, unknown>> = [];
  let pluginBridge!: PierWebPluginHost;
  let releaseResolver!: () => void;

  const client = new PierClient({ fetch: async () => Response.json([]) });
  const host = createPierWebPluginHost(client, {
    actions: {
      getState: () => state,
      selectSession: (id) => selectedIds.push(id),
      appendComposerContext: (payload) => {
        drafts.push(payload);
      },
      openNewSession: (opts) => {
        openedNew.push((opts ?? {}) as Record<string, unknown>);
      },
    },
    builtinPlugins: [
      {
        id: 'broken-resolver',
        register(plugin) {
          plugin.registerCoordinatorResolver(() => {
            throw new Error('boom');
          });
        },
      },
      {
        id: 'orchestrator',
        register(plugin) {
          pluginBridge = plugin;
          releaseResolver = plugin.registerCoordinatorResolver((req) =>
            req.capability === 'notify' ? olderRw.id : undefined,
          );
        },
      },
    ],
  });

  try {
    await host.ready;

    // Level 1: explicit targetSessionId wins over resolver.
    const r1 = await pluginBridge.configureWithCoordinator({
      capability: 'notify',
      intent: '帮我检查通知配置',
      targetSessionId: explicitTarget.id,
    });
    assert.deepEqual(r1, {
      outcome: 'routed',
      delivery: 'draft',
      sessionId: explicitTarget.id,
      sessionTitle: explicitTarget.title,
    });
    assert.equal(selectedIds.at(-1), explicitTarget.id);
    assert.equal(drafts.at(-1)?.sessionId, explicitTarget.id);
    assert.equal(drafts.at(-1)?.focus, true);

    // Level 2: registered resolver wins over recent read-write; broken resolver is isolated.
    const r2 = await pluginBridge.configureWithCoordinator({
      capability: 'notify',
      intent: '帮我配置飞书通知',
      stateSummary: '飞书尚未绑定',
    });
    assert.deepEqual(r2, {
      outcome: 'routed',
      delivery: 'draft',
      sessionId: olderRw.id,
      sessionTitle: olderRw.title,
    });
    assert.ok(
      host.failures.some(
        (f) => f.pluginId === 'broken-resolver' && f.phase === 'coordinatorResolver',
      ),
    );

    // After disposing resolver, Level 3 picks most recently active read-write session.
    releaseResolver();
    const r3 = await host.configureWithCoordinator({
      capability: 'notify',
      intent: '只开启审批通知',
    });
    assert.deepEqual(r3, {
      outcome: 'routed',
      delivery: 'draft',
      sessionId: newerRw.id,
      sessionTitle: 'Active Lead',
    });

    // Level 4: 0 eligible sessions -> smoothly opens new MCP-enabled session with prefilled intent.
    state = { ...state, sessions: [archived], selectedSessionId: undefined };
    const r4 = await host.configureWithCoordinator({
      capability: 'sync',
      title: '配置跨设备同步',
      intent: '帮我开启 Mac 和 Linux 之间的记忆同步',
      stateSummary: '尚未添加同步资产',
    });
    assert.deepEqual(r4, { outcome: 'opened-new-session', delivery: 'draft' });
    assert.equal(openedNew.length, 1);
    assert.equal(openedNew[0]?.enableMcp, true);
    assert.equal(openedNew[0]?.titleHint, '配置跨设备同步');
    assert.match(String(openedNew[0]?.initialText), /帮我开启 Mac 和 Linux 之间的记忆同步/);
    assert.match(String(openedNew[0]?.initialText), /当前状态：尚未添加同步资产/);

    // Blank intent returns cancelled without touching UI.
    assert.deepEqual(await host.configureWithCoordinator({ capability: 'sync', intent: '   ' }), {
      outcome: 'cancelled',
    });
  } finally {
    host.dispose();
  }

  // delivery='send-if-ready': sends directly when idle, safely falls back to composer draft when busy or send fails.
  const sentMessages: Array<{ sessionId: string; text: string }> = [];
  const fallbackDrafts: PierComposerContextPayload[] = [];
  const idleSession = makeSession({
    id: 'sess-idle',
    title: 'Idle Coordinator',
    pierMcp: 'read-write',
    activity: { state: 'idle' },
  });
  const busySession = makeSession({
    id: 'sess-busy',
    title: 'Busy Coordinator',
    pierMcp: 'read-write',
    activity: { state: 'running' },
  });

  const directRes = await executeDefaultCoordinatorAssist(
    {
      capability: 'notify',
      intent: '检查通知状态',
      delivery: 'send-if-ready',
    },
    {
      sessions: [idleSession],
      resolverCandidates: [],
      sendMessage: async (sessionId, text) => {
        sentMessages.push({ sessionId, text });
      },
      appendComposerContext: (payload) => {
        fallbackDrafts.push(payload);
      },
    },
  );
  assert.equal(directRes.outcome, 'routed');
  assert.equal(directRes.delivery, 'sent');
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0]?.sessionId, 'sess-idle');
  assert.equal(fallbackDrafts.length, 0);

  // Busy target falls back to draft without losing text.
  const busyRes = await executeDefaultCoordinatorAssist(
    {
      capability: 'notify',
      intent: '忙碌时不要丢文案',
      delivery: 'send-if-ready',
    },
    {
      sessions: [busySession],
      resolverCandidates: [],
      sendMessage: async () => {
        throw new Error('should not be called while running');
      },
      appendComposerContext: (payload) => {
        fallbackDrafts.push(payload);
      },
    },
  );
  assert.equal(busyRes.outcome, 'routed');
  assert.equal(busyRes.delivery, 'draft');
  assert.equal(fallbackDrafts.length, 1);
  assert.equal(fallbackDrafts[0]?.sessionId, 'sess-busy');
  assert.equal(fallbackDrafts[0]?.text, '忙碌时不要丢文案');

  // Send failure also falls back safely to composer draft.
  const failFallbackRes = await executeDefaultCoordinatorAssist(
    {
      capability: 'notify',
      intent: '发送失败回退草稿',
      delivery: 'send-if-ready',
    },
    {
      sessions: [idleSession],
      resolverCandidates: [],
      sendMessage: async () => {
        throw new Error('session read-only');
      },
      appendComposerContext: (payload) => {
        fallbackDrafts.push(payload);
      },
    },
  );
  assert.equal(failFallbackRes.outcome, 'routed');
  assert.equal(failFallbackRes.delivery, 'draft');
  assert.equal(fallbackDrafts.length, 2);
  assert.equal(fallbackDrafts[1]?.text, '发送失败回退草稿');
});

test('PierAssistBar renders cleanly, handles presets/input/manual slot, and passes 390px + light/dark contrast checks', async (t) => {
  const bundle = await build({
    stdin: {
      resolveDir: resolve('packages/react'),
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { PierAssistBar } from './src/index.ts';

        const calls = [];
        let manualClicks = 0;
        let nextOutcome = 'routed';
        window.__assistCalls = calls;
        window.__manualClicks = () => manualClicks;
        window.__setNextOutcome = (outcome) => { nextOutcome = outcome; };

        function Harness() {
          const [expanded, setExpanded] = React.useState(false);
          const [theme, setTheme] = React.useState('light');
          window.__setTheme = setTheme;
          return React.createElement(
            'div',
            { style: { padding: '12px', maxWidth: '100%' } },
            React.createElement(PierAssistBar, {
              capability: 'notify',
              pluginId: 'notify',
              theme,
              locale: 'zh',
              title: '告诉主控帮你配置通知，无需手填表单',
              statusSummary: '尚未配置通知渠道，点下面任意一项 1 分钟配好',
              skillHint: 'notify',
              placeholder: '直接说想怎么配，例如：只在需要我审批时发飞书通知…',
              manualLabel: expanded ? '收起手动微调' : '手动微调',
              manualExpanded: expanded,
              onManualAction: () => {
                manualClicks += 1;
                setExpanded((v) => !v);
              },
              presets: [
                {
                  id: 'approval-only',
                  label: '只在需要审批时提醒我',
                  icon: 'bell',
                  intent: '帮我把通知设为只在需要审批或人工拍板时推送',
                  delivery: 'draft',
                },
                {
                  id: 'check-status',
                  label: '检查当前通知与飞书状态',
                  icon: 'check',
                  intent: '帮我检查当前通知偏好和飞书绑定状态',
                  delivery: 'send-if-ready',
                },
              ],
              onAssist: async (req) => {
                calls.push(req);
                if (nextOutcome === 'error') throw new Error('模拟路由失败');
                return { outcome: nextOutcome, sessionId: 'sess-1', sessionTitle: '主控' };
              },
            }),
          );
        }

        createRoot(document.getElementById('root')).render(React.createElement(Harness));
      `,
    },
    bundle: true,
    write: false,
    format: 'esm',
    jsx: 'automatic',
  });

  const primitivesCss = await readFile(resolve('packages/react/src/primitives.css'), 'utf8');
  const assistCss = await readFile(
    resolve('packages/react/src/primitives/pier-assist-bar.css'),
    'utf8',
  );
  const combinedCss = `${primitivesCss.replace(/@import[^;]+;/g, '')}\n${assistCss}`;

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.route('**/*', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') {
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><meta charset="utf-8"><style>*{box-sizing:border-box}body{margin:0}${combinedCss}</style><div id="root"></div><script type="module" src="/app.js"></script>`,
      });
    }
    if (path === '/app.js') {
      return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0]!.text });
    }
    return route.abort();
  });

  await page.goto('https://assist-bar.test/');
  const bar = page.getByTestId('pier-assist-bar');
  await bar.waitFor();
  assert.equal(
    await page.getByTestId('pier-assist-bar-summary').textContent(),
    '尚未配置通知渠道，点下面任意一项 1 分钟配好',
  );

  // Preset click emits expected draft payload.
  await page.getByRole('button', { name: '只在需要审批时提醒我' }).click();
  // Custom natural-language input submit emits send-if-ready and clears on success.
  const input = page.getByPlaceholder('直接说想怎么配，例如：只在需要我审批时发飞书通知…');
  await input.fill('每天提醒我审批和飞书消息');
  await page.getByRole('button', { name: '交给主控' }).click();
  assert.equal(await input.inputValue(), '');

  // Failed assist keeps user input intact and surfaces role="alert".
  await page.evaluate(() =>
    (window as unknown as { __setNextOutcome(v: string): void }).__setNextOutcome('error'),
  );
  await input.fill('保留这段输入不要丢失');
  await input.press('Enter');
  await page.getByRole('alert').waitFor();
  assert.equal(await page.getByRole('alert').textContent(), '模拟路由失败');
  assert.equal(await input.inputValue(), '保留这段输入不要丢失');

  // Quiet manual toggle works and updates aria-expanded.
  const manualBtn = page.getByRole('button', { name: '手动微调' });
  assert.equal(await manualBtn.getAttribute('aria-expanded'), 'false');
  await manualBtn.click();
  assert.equal(
    await page.getByRole('button', { name: '收起手动微调' }).getAttribute('aria-expanded'),
    'true',
  );

  const calls = (await page.evaluate(
    () => (window as unknown as { __assistCalls: PierCoordinatorAssistRequest[] }).__assistCalls,
  )) as PierCoordinatorAssistRequest[];
  assert.equal(calls.length, 3);
  assert.equal(calls[0]?.capability, 'notify');
  assert.equal(calls[0]?.pluginId, 'notify');
  assert.equal(calls[0]?.delivery, 'draft');
  assert.equal(calls[0]?.skillHint, 'notify');
  assert.equal(calls[1]?.intent, '每天提醒我审批和飞书消息');
  assert.equal(calls[1]?.delivery, 'send-if-ready');

  // 390x844 mobile viewport: zero horizontal overflow and >= 40px touch targets across light & dark.
  await page.setViewportSize({ width: 390, height: 844 });
  const surfaceRgb = new Set<string>();
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((nextTheme) => {
      document.documentElement.dataset.theme = nextTheme;
      (window as unknown as { __setTheme(v: string): void }).__setTheme(nextTheme);
    }, theme);

    const metrics = await page.evaluate(() => {
      const parseRgb = (css: string): [number, number, number] => {
        const match = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!match) return [0, 0, 0];
        return [Number(match[1]), Number(match[2]), Number(match[3])];
      };
      const luminance = ([r, g, b]: [number, number, number]) => {
        const [lr, lg, lb] = [r, g, b].map((c) => {
          const s = c / 255;
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * lr! + 0.7152 * lg! + 0.0722 * lb!;
      };
      const barEl = document.querySelector('[data-testid="pier-assist-bar"]') as HTMLElement;
      const titleEl = barEl.querySelector('.pier-assist-title') as HTMLElement;
      const inputEl = barEl.querySelector('.pier-assist-input') as HTMLElement;
      const submitEl = barEl.querySelector('.pier-assist-submit') as HTMLElement;
      const presetEl = barEl.querySelector('.pier-assist-preset') as HTMLElement;
      const titleColor = parseRgb(getComputedStyle(titleEl).color);
      const inputBg = parseRgb(getComputedStyle(inputEl).backgroundColor);
      const l1 = luminance(titleColor);
      const l2 = luminance(inputBg);
      const contrast = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      return {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        inputBgCss: getComputedStyle(inputEl).backgroundColor,
        contrast,
        presetHeight: presetEl.getBoundingClientRect().height,
        inputHeight: inputEl.getBoundingClientRect().height,
        submitHeight: submitEl.getBoundingClientRect().height,
      };
    });
    assert.ok(
      metrics.scrollWidth <= metrics.clientWidth,
      `${theme} 390px overflow: ${metrics.scrollWidth} > ${metrics.clientWidth}`,
    );
    assert.ok(metrics.presetHeight >= 40, `${theme} preset height ${metrics.presetHeight} < 40`);
    assert.ok(metrics.inputHeight >= 40, `${theme} input height ${metrics.inputHeight} < 40`);
    assert.ok(metrics.submitHeight >= 40, `${theme} submit height ${metrics.submitHeight} < 40`);
    assert.ok(metrics.contrast >= 4.5, `${theme} contrast ${metrics.contrast.toFixed(2)} < 4.5`);
    surfaceRgb.add(metrics.inputBgCss);
  }
  assert.equal(surfaceRgb.size, 2, 'light and dark themes must render distinct surfaces');
  assert.deepEqual(pageErrors, []);
});

test('Agent-First CLI: pier notify config get/set, pier sync status/device/backup-config, and pier settings get/set', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-agent-first-cli-'));
  const stateDir = join(root, 'state');
  const syncHome = join(root, 'home');
  const service = new PierService(
    [{ adapter: createFixtureAdapter(root), source: 'fixture-source', identityNamespace: 'fx' }],
    ({ cwd }) => cwd === root,
  );
  const journal = new SendJournal(stateDir);
  const notifyPlugin = createNotifyPlugin({
    feishu: {
      transportFactory: () => ({
        async start() {},
        async stop() {},
        isConnected() {
          return true;
        },
        async sendCard() {
          return { messageId: 'msg-1' };
        },
        async patchCard() {},
        async replyText() {
          return { messageId: 'msg-2' };
        },
        async sendText() {
          return { messageId: 'msg-3' };
        },
      }),
    },
  });
  const syncPlugin = createSyncPlugin({ homeDir: syncHome });
  const app = buildServer({
    service,
    journal,
    plugins: [notifyPlugin, syncPlugin],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const port = Number(new URL(baseUrl).port);
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  const cliEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PIER_PORT: String(port),
    PIER_STATE_DIR: stateDir,
    PIER_PLUGINS: `${notifyPluginEntry},${syncPluginEntry}`,
  };
  delete cliEnv.PIER_PLUGINS_CONFIG;

  const runJson = async <T>(
    args: string[],
  ): Promise<{ data: T; stdout: string; stderr: string }> => {
    const res = await runPierCli(args, cliEnv);
    assert.equal(res.exitCode, 0, `CLI failed (${args.join(' ')}): ${res.stderr || res.stdout}`);
    return { data: JSON.parse(res.stdout) as T, stdout: res.stdout, stderr: res.stderr };
  };

  // 1. pier notify config get & set (including strict sanitization of appSecret & invalid option rejection)
  const { data: notifyInitial } = await runJson<{
    preferences: {
      enabled: boolean;
      categories: Record<string, boolean>;
      channels: Record<string, boolean>;
    };
    webPush: { activeSubscriptions: number; subscriptions: unknown[] };
    feishu: { app: Record<string, unknown>; binding: Record<string, unknown> };
  }>(['notify', 'config', 'get']);
  assert.equal(notifyInitial.preferences.enabled, true);
  assert.equal(notifyInitial.preferences.categories.approval, true);
  assert.equal(Array.isArray(notifyInitial.webPush.subscriptions), true);
  assert.equal(notifyInitial.feishu.app.hasSecret, false);

  const secretValue = 'sec-top-secret-never-echo-987654';
  const notifySetRes = await runJson<Record<string, unknown>>([
    'notify',
    'config',
    'set',
    '--enabled',
    'true',
    '--events',
    'approval,escalation',
    '--web-push-enabled',
    'true',
    '--feishu-enabled',
    'false',
    '--feishu-app-id',
    'cli_demo_app',
    '--feishu-app-secret',
    secretValue,
    '--feishu-domain',
    'lark',
  ]);
  assert.equal(notifySetRes.stdout.includes(secretValue), false);
  assert.equal(notifySetRes.stderr.includes(secretValue), false);

  const notifyAfterRes = await runJson<{
    preferences: {
      enabled: boolean;
      categories: Record<string, boolean>;
      channels: Record<string, boolean>;
    };
    feishu: { app: { appId?: string; hasSecret: boolean; domain: string; configured: boolean } };
  }>(['notify', 'config', 'get']);
  assert.equal(notifyAfterRes.stdout.includes(secretValue), false);
  assert.equal(notifyAfterRes.stderr.includes(secretValue), false);
  assert.deepEqual(notifyAfterRes.data.preferences.categories, {
    approval: true,
    question: false,
    escalation: true,
    turn_terminal: false,
  });
  assert.deepEqual(notifyAfterRes.data.preferences.channels, { webPush: true, feishu: false });
  assert.equal(notifyAfterRes.data.feishu.app.appId, 'cli_demo_app');
  assert.equal(notifyAfterRes.data.feishu.app.hasSecret, true);
  assert.equal(notifyAfterRes.data.feishu.app.domain, 'lark');
  assert.equal(notifyAfterRes.data.feishu.app.configured, true);

  const badNotifyEvent = await runPierCli(
    ['notify', 'config', 'set', '--events', 'invalid_category'],
    cliEnv,
  );
  assert.notEqual(badNotifyEvent.exitCode, 0);
  assert.match(badNotifyEvent.stderr, /不支持的事件类型/);

  const badNotifyBool = await runPierCli(['notify', 'config', 'set', '--enabled', 'maybe'], cliEnv);
  assert.notEqual(badNotifyBool.exitCode, 0);
  assert.match(badNotifyBool.stderr, /必须是布尔值/);

  const emptyNotifySet = await runPierCli(['notify', 'config', 'set'], cliEnv);
  assert.notEqual(emptyNotifySet.exitCode, 0);
  assert.match(emptyNotifySet.stderr, /请至少指定一个配置项/);

  // 2. pier sync status, pier sync device --enable/--disable, pier sync backup-config
  const { data: syncStatusBefore } = await runJson<{
    active: boolean;
    role: string;
    devices: Array<{ id: string; enabled: boolean; deviceTags: string[] }>;
  }>(['sync', 'status']);
  assert.equal(syncStatusBefore.active, true);
  assert.equal(syncStatusBefore.role, 'hub');
  assert.equal(syncStatusBefore.devices.length, 1);
  const localDeviceId = syncStatusBefore.devices[0]!.id;
  assert.equal(syncStatusBefore.devices[0]!.enabled, true);

  const { data: deviceDisabled } = await runJson<{
    state: { deviceId: string; enabled: boolean; deviceTags: string[] };
  }>(['sync', 'device', localDeviceId, '--disable', '--tags', 'work,linux']);
  assert.equal(deviceDisabled.state.deviceId, localDeviceId);
  assert.equal(deviceDisabled.state.enabled, false);
  assert.deepEqual(deviceDisabled.state.deviceTags, ['linux', 'work']);

  // Disabled device is skipped cleanly during sync plan generation.
  const { data: planWhileDisabled } = await runJson<{
    plan: { devices: Array<{ deviceId: string; status: string; errorCode?: string }> };
  }>(['sync', 'plan']);
  assert.equal(planWhileDisabled.plan.devices[0]?.status, 'disabled');
  assert.equal(planWhileDisabled.plan.devices[0]?.errorCode, 'device_disabled');

  const { data: deviceEnabled } = await runJson<{
    state: { enabled: boolean; deviceTags: string[] };
  }>(['sync', 'device', localDeviceId, '--enable']);
  assert.equal(deviceEnabled.state.enabled, true);
  assert.deepEqual(deviceEnabled.state.deviceTags, ['linux', 'work']);

  const badSyncDevice = await runPierCli(
    ['sync', 'device', localDeviceId, '--enable', '--disable'],
    cliEnv,
  );
  assert.notEqual(badSyncDevice.exitCode, 0);
  assert.match(badSyncDevice.stderr, /不能同时指定/);

  const { data: backupInitial } = await runJson<{
    backup: { enabled: boolean; branch: string; autoBackup: boolean };
  }>(['sync', 'backup-config']);
  assert.equal(backupInitial.backup.enabled, false);
  assert.equal(backupInitial.backup.branch, 'main');

  const { data: backupUpdated } = await runJson<{
    backup: { enabled: boolean; remoteUrl: string; branch: string; autoBackup: boolean };
  }>([
    'sync',
    'backup-config',
    '--enable',
    '--remote',
    'git@example.com:team/pier-sync-backup.git',
    '--branch',
    'vault',
    '--auto-backup',
    'true',
  ]);
  assert.equal(backupUpdated.backup.enabled, true);
  assert.equal(backupUpdated.backup.remoteUrl, 'git@example.com:team/pier-sync-backup.git');
  assert.equal(backupUpdated.backup.branch, 'vault');
  assert.equal(backupUpdated.backup.autoBackup, true);

  const badRemoteUrl = await runPierCli(
    ['sync', 'backup-config', '--remote', 'https://user:secret-pass@example.com/repo.git'],
    cliEnv,
  );
  assert.notEqual(badRemoteUrl.exitCode, 0);
  assert.equal(badRemoteUrl.stderr.includes('secret-pass'), false);

  const badBackupToggle = await runPierCli(
    ['sync', 'backup-config', '--enable', '--disable'],
    cliEnv,
  );
  assert.notEqual(badBackupToggle.exitCode, 0);
  assert.match(badBackupToggle.stderr, /不能同时指定/);

  // 3. pier settings get / set via real CLI entrypoint
  const { data: settingsBefore } = await runJson<{
    defaultDispatchPermissionMode: string | null;
    allowedPermissionModes: readonly string[];
  }>(['settings', 'get']);
  assert.equal(settingsBefore.defaultDispatchPermissionMode, null);
  assert.deepEqual(settingsBefore.allowedPermissionModes, [
    'full-access',
    'auto',
    'ask',
    'read-only',
    'unset',
  ]);

  const { data: settingsReadOnly } = await runJson<{
    defaultDispatchPermissionMode: string | null;
  }>(['settings', 'set', '--default-permission-mode', 'read-only']);
  assert.equal(settingsReadOnly.defaultDispatchPermissionMode, 'read-only');

  const { data: settingsVerify } = await runJson<{
    defaultDispatchPermissionMode: string | null;
  }>(['settings', 'get']);
  assert.equal(settingsVerify.defaultDispatchPermissionMode, 'read-only');

  const { data: settingsUnset } = await runJson<{
    defaultDispatchPermissionMode: string | null;
  }>(['settings', 'set', '--default-permission-mode', 'unset']);
  assert.equal(settingsUnset.defaultDispatchPermissionMode, null);

  const badSettingsMode = await runPierCli(
    ['settings', 'set', '--default-permission-mode', 'root-everything'],
    cliEnv,
  );
  assert.notEqual(badSettingsMode.exitCode, 0);
  assert.match(badSettingsMode.stderr, /默认权限档位无效/);

  const emptySettingsSet = await runPierCli(['settings', 'set'], cliEnv);
  assert.notEqual(emptySettingsSet.exitCode, 0);
  assert.match(emptySettingsSet.stderr, /请至少指定一个设置项/);
});

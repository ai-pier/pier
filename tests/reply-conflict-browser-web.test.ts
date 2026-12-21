import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import test from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import {
  assertConflictNotice,
  assertVisibleDraft,
  captureLayouts,
  colorChart,
  setLayout,
} from './helpers/reply-conflict.ts';

// Real-browser verification for the v0.15.8 send-settings recovery contract.
// The bundle mounts the genuine web `Composer` + `useReplyComposer` + the pure
// `resolveReplySubmission` producer against a scripted PierClient. The first
// send is rejected with the exact native `reply_settings_unavailable` 409;
// every later send is recorded so the envelope (delivery vs settings) can be
// asserted. This is a component-level harness: the editor runs in its
// supported plain-textarea mode (`editorMarkdown={false}`) for deterministic
// input; the CodeMirror markdown path and real native runtimes are covered by
// the independent `pier serve` E2E and QA baseline, not claimed here.

const webDir = fileURLToPath(new URL('../apps/web', import.meta.url));

interface RecordedImage {
  mediaType?: string;
  data?: string;
}

interface RecordedSend {
  sid: string;
  text: string;
  requestId: string;
  settings?: unknown;
  delivery?: unknown;
  images?: RecordedImage[];
  result?: string;
}

const EVIDENCE_DIR = process.env.PIER_EVIDENCE_DIR;
const SCREENSHOT_DIR = EVIDENCE_DIR ? join(EVIDENCE_DIR, 'screenshots') : '/tmp';
if (EVIDENCE_DIR) {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  mkdirSync(join(EVIDENCE_DIR, 'dom'), { recursive: true });
  mkdirSync(join(EVIDENCE_DIR, 'delivery'), { recursive: true });
}

interface DomMetric {
  width: number;
  theme: 'light' | 'dark';
  overflow: number;
  bannerLeft: number | null;
  bannerRight: number | null;
  buttonRight: number | null;
  buttonBottom: number | null;
  actionHeight: number | null;
  editorHeight: number | null;
  innerHeight: number;
}

interface EnvelopeSummary {
  index: number;
  sid: string;
  text: string;
  requestId: string;
  result: string;
  delivery: unknown;
  settings: unknown;
  imageCount: number;
  imageMediaType?: string;
  imageDataLength: number;
}

interface FailureSpec {
  mode: 'once' | 'always';
  code?: string;
  message?: string;
  status?: number;
  requestId?: string;
  details?: unknown;
}

interface CopyCheck {
  branch: string;
  headline: string;
  bodyIncludes: string[];
  bodyExcludes: string[];
  rawDetailsIncludes: string[];
  rawDetailsAbsent?: boolean;
}

interface ActionCheck {
  branch: string;
  beforeClicks: number;
  manualClicks: number;
  afterClicks: number;
  extraSends: number;
  autoResendObserved: boolean;
  recoveryDelivery: unknown;
  recoverySettings: unknown;
}

const pageErrors: string[] = [];
const domMetrics: DomMetric[] = [];
const branchEnvelopes: Record<string, EnvelopeSummary[]> = {};
const copyChecks: CopyCheck[] = [];
const actionChecks: ActionCheck[] = [];
const targetChecks: Array<Record<string, unknown>> = [];

async function setFailure(page: Page, failure: FailureSpec | null): Promise<void> {
  await page.evaluate((spec) => {
    const pier = window as unknown as {
      __pier: { setFailure: (f: unknown) => void };
    };
    pier.__pier.setFailure(spec);
  }, failure);
}

async function expandRawDetails(page: Page): Promise<string> {
  const details = page.locator('.settings-conflict-details');
  await details.locator('summary').click();
  await page.waitForFunction(() => {
    const el = document.querySelector('.settings-conflict-details') as HTMLDetailsElement | null;
    return Boolean(el?.open);
  });
  const pre = page.locator('.settings-conflict-details pre');
  await pre.waitFor({ state: 'visible', timeout: 5_000 });
  return pre.innerText();
}

async function assertHeadline(page: Page): Promise<string> {
  const headline = page.locator('.settings-conflict-headline strong');
  await headline.waitFor();
  const text = (await headline.innerText()).trim();
  assert.equal(text, '这条消息没有发送。', 'recovery headline must be the single short message');
  return text;
}

async function assertNoAutoResend(page: Page, expectedLength: number): Promise<void> {
  // The recovery is strictly manual: settle briefly and confirm no producer
  // effect resends the rejected envelope on its own.
  await page.waitForTimeout(600);
  const length = await page.evaluate(
    () => (window as unknown as { __pier: { log: unknown[] } }).__pier.log.length,
  );
  assert.equal(length, expectedLength, 'no automatic resend before a manual recovery click');
}

function writeEvidenceJson(relativePath: string, value: unknown): void {
  if (!EVIDENCE_DIR) return;
  const target = join(EVIDENCE_DIR, relativePath);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, JSON.stringify(value, null, 2), 'utf8');
}

async function collectEnvelopes(page: Page): Promise<EnvelopeSummary[]> {
  const log = await page.evaluate(
    () => (window as unknown as { __pier: { log: RecordedSend[] } }).__pier.log,
  );
  return log.map((record, index) => ({
    index,
    sid: record.sid,
    text: record.text,
    requestId: record.requestId,
    result: record.result ?? 'delivered',
    delivery: record.delivery ?? null,
    settings: record.settings ?? null,
    imageCount: record.images?.length ?? 0,
    imageMediaType: record.images?.[0]?.mediaType,
    imageDataLength: record.images?.[0]?.data?.length ?? 0,
  }));
}

const browserSource = `
import { createElement, useMemo, useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LocaleProvider } from './src/i18n.tsx';
import { ConfirmDialogProvider } from './src/ConfirmDialog.tsx';
import { Composer } from './src/Composer.tsx';
import { PierClientError } from '@ai-pier/sdk';
import './src/app.css';
import '@ai-pier/react/workbench.css';

const PRIMARY = 'sess-conflict';
const OTHER = 'sess-other';

function detailFor(kind, sid) {
  const base = {
    session: {
      id: sid,
      agent: 'codex',
      title: 'Codex session',
      cwd: '/isolated/project',
      updatedAt: '2026-12-21T00:00:00.000Z',
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    messages: [],
    turns: [],
    pendingQuestions: [],
    queuedMessages: [],
    acceptsImages: true,
    replySelection: { permissionMode: 'default' },
  };
  if (kind === 'stale') {
    // The exact 0.15.8 race: activity already reports running while the
    // snapshot still says configurable and no delivery id is known.
    base.session.activity.state = 'running';
    base.canConfigureReply = true;
  } else if (kind === 'active') {
    base.session.activity.state = 'running';
    base.steerableTurnId = 'turn-live';
    base.queueableTurnId = 'turn-live';
    base.canConfigureReply = false;
  } else if (kind === 'queue-only') {
    base.session.activity.state = 'running';
    base.queueableTurnId = 'turn-live';
    base.canConfigureReply = false;
    base.access = { mode: 'read-only', reason: 'capability_insufficient' };
  } else {
    base.canConfigureReply = true;
  }
  return base;
}

const sendLog = [];
const fakeClient = {
  send: async (sid, text, requestId, options) => {
    const record = {
      sid,
      text,
      requestId,
      settings: options && options.settings,
      delivery: options && options.delivery,
      images: options && options.images,
      result: 'delivered',
    };
    sendLog.push(record);
    const failure = window.__pierFailure;
    // Legacy harness path uses the one-shot __pierFailNext flag without a spec.
    const shouldFail =
      failure?.mode === 'always' ||
      (failure ? failure.mode === 'once' && window.__pierFailNext : window.__pierFailNext);
    if (shouldFail) {
      if (failure?.mode !== 'always') window.__pierFailNext = false;
      record.result = failure?.code ?? 'reply_settings_unavailable';
      throw new PierClientError(
        failure?.code ?? 'reply_settings_unavailable',
        failure?.message ?? '本轮正在执行，请在下一轮更换模型或思考深度。',
        failure?.status ?? 409,
        failure?.requestId,
        failure?.details,
      );
    }
    return { nativeId: sid, turnId: options && options.delivery ? options.delivery.turnId : undefined };
  },
  runtimes: async () => [],
  providers: async () => [],
  sessionPermissionModes: async () => [
    { id: 'default', label: '默认（请求批准）', description: '每次操作请求批准', isDefault: true },
    { id: 'plan', label: '计划模式', description: '只读规划，不执行修改' },
    { id: 'acceptEdits', label: '自动接受编辑', description: '自动接受文件编辑' },
  ],
  workspaceDevices: async () => ({ changed: false, devices: [] }),
};

window.__pierFailNext = true;
window.__pier = {
  log: sendLog,
  setFailNext: (value) => {
    window.__pierFailNext = value;
  },
  setFailure: (failure) => {
    window.__pierFailure = failure;
    if (failure?.mode === 'once') window.__pierFailNext = true;
  },
  reset: () => {
    sendLog.length = 0;
    window.__pierFailNext = true;
    window.__pierFailure = undefined;
  },
};

function Harness() {
  const [kind, setKind] = useState('stale');
  const [sid, setSid] = useState(PRIMARY);
  const [disconnected, setDisconnected] = useState(false);
  const [readOnly, setReadOnly] = useState(null);
  const queryClient = useMemo(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    [],
  );
  useEffect(() => {
    window.__pierSetKind = setKind;
    window.__pierSetDisconnected = setDisconnected;
    window.__pierSetSid = setSid;
    window.__pierSetReadOnly = setReadOnly;
  }, []);
  const detail = detailFor(kind, sid);
  if (readOnly) {
    // Capability-insufficient projection: read-only access and no steer/queue id.
    detail.access = { mode: 'read-only', ...readOnly };
    detail.canConfigureReply = false;
    delete detail.steerableTurnId;
    delete detail.queueableTurnId;
  }
  return createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(
      LocaleProvider,
      null,
      createElement(
        ConfirmDialogProvider,
        null,
        new URLSearchParams(location.search).has('switch') && createElement(
          'div',
          { id: 'harness-chrome' },
          createElement(
            'button',
            { id: 'harness-other', type: 'button', onClick: () => setSid(OTHER) },
            'switch-other',
          ),
          createElement(
            'button',
            { id: 'harness-primary', type: 'button', onClick: () => setSid(PRIMARY) },
            'switch-primary',
          ),
        ),
        createElement(Composer, {
          id: sid,
          detail,
          client: fakeClient,
          stale: false,
          offline: false,
          connectionDisconnected: disconnected,
          editorMarkdown: false,
          operationOptions: () => ({
            queryKey: ['operation', sid],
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
      sourcefile: 'reply-conflict-harness.tsx',
      resolveDir: webDir,
      loader: 'tsx',
    },
    entryNames: 'reply-conflict-harness',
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
    const url = req.url ?? '/';
    if (url.split('?')[0] === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        '<!doctype html><html lang="zh"><head><meta charset="utf-8">' +
          '<meta name="viewport" content="width=device-width, initial-scale=1">' +
          '<link rel="stylesheet" href="/reply-conflict-harness.css">' +
          '<style>html,body{margin:0;padding:0;background:var(--bg-app)}</style>' +
          '</head><body data-pier-workbench><div id="root"></div>' +
          '<script type="module" src="/reply-conflict-harness.js"></script></body></html>',
      );
      return;
    }
    const key = url.split('?')[0];
    const file = assets.get(key) ?? assets.get('/' + basename(key));
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader(
      'Content-Type',
      key.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
    );
    res.end(file);
  });
  return new Promise<Server>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen(server));
  });
}

async function openPage(browser: Browser, seed?: unknown, errors = pageErrors): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (error) => errors.push(error.message));
  if (seed !== undefined) {
    await page.addInitScript((draft) => {
      window.sessionStorage.setItem('ai-pier.draft.sess-conflict', JSON.stringify(draft));
    }, seed);
  }
  return page;
}

async function waitForHarnessSetter(page: Page, name: string): Promise<void> {
  await page.waitForFunction(
    (setter) => typeof (window as unknown as Record<string, unknown>)[setter] === 'function',
    name,
  );
}

async function setReadOnly(page: Page, access: { reason: string; reasonCode?: string } | null) {
  await page.evaluate((value) => {
    (window as unknown as { __pierSetReadOnly: (v: typeof value) => void }).__pierSetReadOnly(
      value,
    );
  }, access);
}

async function waitForLogLength(page: Page, length: number): Promise<void> {
  await page.waitForFunction(
    (expected) =>
      (window as unknown as { __pier: { log: unknown[] } }).__pier.log.length >= expected,
    length,
    { timeout: 10_000 },
  );
}

test(
  'real Composer recovery: active interjection, ended next-turn, edit, capability block, disconnect and mobile layout',
  { timeout: 180_000 },
  async (t) => {
    const assets = await bundleHarness();
    const server = await startStaticServer(assets);
    t.after(async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;

    const browser: Browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    const browserVersion = browser.version();
    t.after(async () => {
      await browser.close();
    });

    // ---- Branch 1: live turn -> settings-free steer interjection ----
    {
      const page = await openPage(
        browser,
        {
          text: '帮我继续排查',
          settings: { model: 'gpt-x', effort: 'high' },
        },
        pageErrors,
      );
      await page.goto(base + '/');
      await page.locator('[data-testid="reply-input"]').waitFor();
      await waitForHarnessSetter(page, '__pierSetDisconnected');
      // Per-width editor baseline WITHOUT the recovery banner. The composer has
      // responsive breakpoints, so height must be compared at the same width.
      const editorBaseline: Record<number, number> = {};
      for (const baselineWidth of [360, 390, 1440]) {
        await page.setViewportSize({ width: baselineWidth, height: 900 });
        await page.waitForTimeout(80);
        editorBaseline[baselineWidth] = await page
          .locator('[data-testid="reply-input"]')
          .evaluate((el) => el.getBoundingClientRect().height);
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(80);
      await page.locator('[data-testid="send"]').click();
      await page.locator('[data-testid="settings-conflict-actions"]').waitFor();
      await waitForLogLength(page, 1);
      await assertHeadline(page);
      await assertNoAutoResend(page, 1);
      const first = await page.evaluate(
        () => (window as unknown as { __pier: { log: RecordedSend[] } }).__pier.log[0],
      );
      assert.equal(first.requestId.length > 0, true);
      assert.equal(
        first.delivery,
        undefined,
        'stale snapshot: no delivery id on the first attempt',
      );
      assert.equal(
        first.settings,
        undefined,
        'running activity withholds settings even on a stale configurable snapshot',
      );

      // The detail refreshes with the authoritative delivery id after the conflict.
      await waitForHarnessSetter(page, '__pierSetKind');
      await page.evaluate(() =>
        (window as unknown as { __pierSetKind: (k: string) => void }).__pierSetKind('active'),
      );
      await page.waitForFunction(() => {
        const button = document.querySelector('[data-testid="send-as-interjection"]');
        return button instanceof HTMLButtonElement && !button.disabled;
      });

      const interjection = page.locator('[data-testid="send-as-interjection"]');
      await interjection.waitFor();
      assert.equal(await interjection.isDisabled(), false);

      // Layout: 360/390/1440 x light/dark with the banner still mounted.
      for (const width of [360, 390, 1440]) {
        for (const theme of ['light', 'dark'] as const) {
          await setLayout(page, width, theme);
          await assertConflictNotice(page, 'zh', true);
          assert.equal(await interjection.innerText(), '作为插话发送');
          assert.equal(
            await page.getByTestId('settings-conflict-body').innerText(),
            '本轮沿用原设置，模型、思考深度留到下一轮。',
          );
          assert.equal(await page.locator('.compose-status').innerText(), '');
          const metrics = await page.evaluate(() => {
            const banner = document.querySelector('[data-testid="settings-conflict-recovery"]');
            const button = document.querySelector('[data-testid="send-as-interjection"]');
            const editor = document.querySelector('[data-testid="reply-input"]');
            const bannerRect = banner?.getBoundingClientRect();
            const buttonRect = button?.getBoundingClientRect();
            return {
              overflow: document.documentElement.scrollWidth - window.innerWidth,
              bannerLeft: bannerRect?.left ?? null,
              bannerRight: bannerRect?.right ?? null,
              buttonRight: buttonRect?.right ?? null,
              buttonBottom: buttonRect?.bottom ?? null,
              actionHeight: buttonRect ? buttonRect.height : null,
              editorHeight: editor ? editor.getBoundingClientRect().height : null,
              innerHeight: window.innerHeight,
            };
          });
          domMetrics.push({ width, theme, ...metrics });
          assert.ok(
            metrics.overflow <= 1,
            `no horizontal overflow at ${width}/${theme}: ${metrics.overflow}`,
          );
          assert.ok(metrics.bannerLeft !== null && metrics.bannerLeft >= 0);
          assert.ok(metrics.bannerRight !== null && metrics.bannerRight <= width + 1);
          assert.ok(metrics.buttonRight !== null && metrics.buttonRight <= width + 1);
          assert.ok(
            metrics.buttonBottom !== null && metrics.buttonBottom <= metrics.innerHeight + 1,
            `recovery button visible at ${width}/${theme}`,
          );
          assert.ok(
            metrics.actionHeight !== null && metrics.actionHeight >= 44 - 0.5,
            `recovery action is a >=44px tap target at ${width}/${theme}: ${metrics.actionHeight}`,
          );
          assert.ok(
            metrics.editorHeight !== null &&
              Math.abs(metrics.editorHeight - editorBaseline[width]) <= 2,
            `recovery banner must not enlarge the composer editor at ${width}/${theme}: before=${editorBaseline[width]} after=${metrics.editorHeight}`,
          );
          targetChecks.push({
            branch: 'active-interjection',
            width,
            theme,
            actionHeight: metrics.actionHeight,
            editorHeightBefore: editorBaseline[width],
            editorHeightAfter: metrics.editorHeight,
          });
          await page.screenshot({
            path: join(SCREENSHOT_DIR, `active-interjection-${width}-${theme}.png`),
          });
        }
      }
      writeEvidenceJson('dom/dom-metrics.json', {
        viewports: [360, 390, 1440],
        themes: ['light', 'dark'],
        metrics: domMetrics,
      });

      const original = page.locator('.settings-conflict-details');
      await original.locator('summary').press('Enter');
      assert.match(await original.innerText(), /reply_settings_unavailable/);
      assert.match(await original.innerText(), /本轮正在执行，请在下一轮更换模型或思考深度/);
      await original.locator('summary').press('Enter');

      // Disconnect must disable the recovery action in the real DOM and block send.
      await page.evaluate(() =>
        (
          window as unknown as { __pierSetDisconnected: (v: boolean) => void }
        ).__pierSetDisconnected(true),
      );
      await page.waitForFunction(() => {
        const button = document.querySelector('[data-testid="send-as-interjection"]');
        return button instanceof HTMLButtonElement && button.disabled;
      });
      assert.equal(await page.locator('[data-testid="send"]').isDisabled(), true);
      assert.equal(await page.locator('.compose-status').innerText(), '连接已断开，可先写草稿');
      assert.equal(
        await page.evaluate(
          () => (window as unknown as { __pier: { log: unknown[] } }).__pier.log.length,
        ),
        1,
        'no extra send while disconnected',
      );
      await page.evaluate(() =>
        (
          window as unknown as { __pierSetDisconnected: (v: boolean) => void }
        ).__pierSetDisconnected(false),
      );
      await page.waitForFunction(() => {
        const button = document.querySelector('[data-testid="send-as-interjection"]');
        return button instanceof HTMLButtonElement && !button.disabled;
      });

      await interjection.click();
      await waitForLogLength(page, 2);
      const second = await page.evaluate(
        () => (window as unknown as { __pier: { log: RecordedSend[] } }).__pier.log[1],
      );
      assert.notEqual(second.requestId, first.requestId, 'conflict recovery mints a fresh id');
      assert.deepEqual(second.delivery, { mode: 'steer', turnId: 'turn-live' });
      assert.equal(
        second.settings,
        undefined,
        'interjection must not carry settings onto the live turn',
      );
      await page.waitForTimeout(500);
      const lengthAfterRecovery = await page.evaluate(
        () => (window as unknown as { __pier: { log: unknown[] } }).__pier.log.length,
      );
      assert.equal(lengthAfterRecovery, 2, 'one manual click produces exactly one extra send');
      assert.equal(await page.locator('.compose-status').innerText(), '设置将在下一轮生效');
      actionChecks.push({
        branch: 'active-interjection',
        beforeClicks: 1,
        manualClicks: 1,
        afterClicks: lengthAfterRecovery,
        extraSends: lengthAfterRecovery - 1,
        autoResendObserved: false,
        recoveryDelivery: second.delivery ?? null,
        recoverySettings: second.settings ?? null,
      });
      copyChecks.push({
        branch: 'active-interjection',
        headline: '这条消息没有发送。',
        bodyIncludes: ['本轮沿用原设置', '模型、思考深度留到下一轮'],
        bodyExcludes: ['作为插话'],
        rawDetailsIncludes: ['reply_settings_unavailable'],
      });
      branchEnvelopes['active-interjection'] = await collectEnvelopes(page);
      await page.close();
    }
    assert.deepEqual(pageErrors, [], 'no uncaught page errors in active branch');

    // ---- Branch 2: turn ended + retained settings -> genuine next turn ----
    {
      const page = await openPage(browser, {
        text: '下一轮用新模型',
        settings: { model: 'gpt-x', effort: 'high' },
      });
      await page.goto(base + '/');
      await page.locator('[data-testid="reply-input"]').waitFor();
      await waitForHarnessSetter(page, '__pierSetKind');
      await page.evaluate(() =>
        (window as unknown as { __pierSetKind: (k: string) => void }).__pierSetKind(
          'ended-configured',
        ),
      );
      await page.locator('[data-testid="send"]').click();
      await page.locator('[data-testid="settings-conflict-actions"]').waitFor();
      await assertHeadline(page);
      const body = (
        await page.locator('[data-testid="settings-conflict-body"]').innerText()
      ).trim();
      assert.ok(body.includes('新一轮'), `ended body should mention new turn: ${body}`);
      assert.ok(body.includes('模型'), `ended body should name model field: ${body}`);
      await page.screenshot({ path: join(SCREENSHOT_DIR, 'ended-turn-next-390-light.png') });
      const nextTurn = page.locator('[data-testid="send-as-next-turn"]');
      await nextTurn.waitFor();
      assert.equal(await nextTurn.innerText(), '应用设置并发送');
      await nextTurn.click();
      await waitForLogLength(page, 2);
      const second = await page.evaluate(
        () => (window as unknown as { __pier: { log: RecordedSend[] } }).__pier.log[1],
      );
      assert.equal(second.delivery, undefined);
      assert.deepEqual(second.settings, { model: 'gpt-x', effort: 'high' });
      actionChecks.push({
        branch: 'ended-next-turn-settings',
        beforeClicks: 1,
        manualClicks: 1,
        afterClicks: 2,
        extraSends: 1,
        autoResendObserved: false,
        recoveryDelivery: second.delivery ?? null,
        recoverySettings: second.settings ?? null,
      });
      copyChecks.push({
        branch: 'ended-next-turn-settings',
        headline: '这条消息没有发送。',
        bodyIncludes: ['上一轮已结束', '新一轮', '模型'],
        bodyExcludes: ['不能更改权限模式'],
        rawDetailsIncludes: ['reply_settings_unavailable'],
      });
      branchEnvelopes['ended-next-turn-settings'] = await collectEnvelopes(page);
      await page.close();
    }

    // ---- Branch 3: turn ended without settings -> plain direct send ----
    {
      const page = await openPage(browser, { text: '直接继续' });
      await page.goto(base + '/');
      await page.locator('[data-testid="reply-input"]').waitFor();
      await waitForHarnessSetter(page, '__pierSetKind');
      await page.evaluate(() =>
        (window as unknown as { __pierSetKind: (k: string) => void }).__pierSetKind('ended-plain'),
      );
      await page.locator('[data-testid="send"]').click();
      await page.locator('[data-testid="settings-conflict-actions"]').waitFor();
      const direct = page.locator('[data-testid="send-as-next-turn"]');
      assert.equal(await direct.innerText(), '直接发送');
      await direct.click();
      await waitForLogLength(page, 2);
      const second = await page.evaluate(
        () => (window as unknown as { __pier: { log: RecordedSend[] } }).__pier.log[1],
      );
      assert.equal(second.delivery, undefined);
      assert.equal(second.settings, undefined);
      branchEnvelopes['ended-plain-direct'] = await collectEnvelopes(page);
      await page.close();
    }

    // ---- Branch 4: user edits after the conflict -> fresh envelope ----
    {
      const page = await openPage(browser, { text: '原始内容', settings: { effort: 'max' } });
      await page.goto(base + '/');
      await page.locator('[data-testid="reply-input"]').waitFor();
      await page.locator('[data-testid="send"]').click();
      await page.locator('[data-testid="settings-conflict-actions"]').waitFor();
      await waitForHarnessSetter(page, '__pierSetKind');
      await page.evaluate(() =>
        (window as unknown as { __pierSetKind: (k: string) => void }).__pierSetKind('active'),
      );
      const editor = page.locator('[data-testid="reply-input"]');
      await editor.fill('原始内容 + 用户补充');
      await page
        .locator('[data-testid="settings-conflict-actions"]')
        .waitFor({ state: 'detached' });
      await page.locator('[data-testid="send"]').click();
      await waitForLogLength(page, 2);
      const second = await page.evaluate(
        () => (window as unknown as { __pier: { log: RecordedSend[] } }).__pier.log[1],
      );
      assert.deepEqual(second.delivery, { mode: 'steer', turnId: 'turn-live' });
      assert.equal(second.settings, undefined);
      assert.equal(second.text, '原始内容 + 用户补充');
      branchEnvelopes['edit-after-conflict'] = await collectEnvelopes(page);
      await page.close();
    }

    // ---- Branch 5: capability-insufficient projection must block recovery ----
    {
      const page = await openPage(browser, {
        text: '能力不足也要能补救',
        settings: { model: 'gpt-x' },
      });
      await page.goto(base + '/');
      await page.locator('[data-testid="reply-input"]').waitFor();
      await waitForHarnessSetter(page, '__pierSetReadOnly');
      await setReadOnly(page, { reason: 'capability_insufficient' });
      const readOnly = page.getByTestId('read-only');
      await readOnly.waitFor();
      assert.equal(await readOnly.innerText(), '仅可查看');
      await setReadOnly(page, null);
      await page.getByTestId('send').waitFor();
      await page.locator('[data-testid="send"]').click();
      await page.locator('[data-testid="settings-conflict-actions"]').waitFor();
      await waitForLogLength(page, 1);
      const recovery = page.locator('[data-testid="send-as-interjection"]');
      await recovery.waitFor();
      assert.equal(
        await recovery.isDisabled(),
        false,
        'reply-capable stale snapshot keeps recovery actionable',
      );

      // The authoritative projection flips to read-only with no steer/queue id
      // (e.g. a runtime with no active-turn delivery capability). The recovery
      // must then claim NO sendability: the action is omitted entirely (not a
      // disabled button that could be mistaken for an available action).
      await setReadOnly(page, { reason: 'capability_insufficient' });
      await page.getByTestId('read-only').waitFor({ state: 'attached' });
      await assertHeadline(page);
      await captureLayouts(page, SCREENSHOT_DIR, 'blocked-readonly', async () => {
        const visible = await assertConflictNotice(page, 'zh', false);
        assert.equal(
          await page.getByTestId('settings-conflict-body').innerText(),
          '当前会话只读，无法发送。',
        );
        assert.equal(visible.match(/只读|仅可查看/g)?.length, 1);
        assert.doesNotMatch(visible, /下方|恢复操作|恢复原会话|插话|排队|新一轮/);
        assert.equal(
          await page.getByTestId('settings-conflict-actions').locator('button').count(),
          0,
        );
        assert.equal(await page.getByTestId('read-only').locator('button').count(), 0);
        assert.equal(
          await page.getByTestId('read-only').isVisible(),
          false,
          'no duplicate empty strip',
        );
        for (const id of ['send', 'send-as-interjection', 'send-as-queue', 'send-as-next-turn']) {
          assert.equal(await page.getByTestId(id).count(), 0);
        }
      });
      const raw = await expandRawDetails(page);
      assert.match(raw, /"reason": "capability_insufficient"/);
      const details = page.locator('.settings-conflict-details');
      assert.match(await details.innerText(), /reply_settings_unavailable/);
      await page.screenshot({ path: join(SCREENSHOT_DIR, 'blocked-access-details-390-light.png') });
      await details.locator('summary').click();
      await setReadOnly(page, { reason: '原执行端未连接' });
      await page.getByText('原执行端未连接', { exact: true }).waitFor();
      assert.equal(
        (await page.locator('.composer').innerText()).match(/原执行端未连接/g)?.length,
        1,
      );
      await setReadOnly(page, { reason: 'ownership_conflict', reasonCode: 'ownership_conflict' });
      await page.getByText('会话归属冲突，无法发送。', { exact: true }).waitFor();
      await assertConflictNotice(page, 'zh', false);
      await setReadOnly(page, { reason: 'session_in_use', reasonCode: 'session_in_use' });
      await page.getByTestId('reply-input').waitFor();
      const occupied = await assertConflictNotice(page, 'zh', false);
      assert.equal(occupied.match(/会话正在使用中/g)?.length, 1);
      assert.ok(await page.getByTestId('reply-input').isEditable());
      assert.ok(await page.getByTestId('send').isDisabled());
      assert.equal(
        await page.getByTestId('settings-conflict-actions').locator('button').count(),
        0,
      );
      await setReadOnly(page, { reason: 'capability_insufficient' });
      await page.getByTestId('read-only').waitFor({ state: 'attached' });
      // Even a programmatic click inside the empty action region must not deliver.
      await page.evaluate(() => {
        const actions = document.querySelector('[data-testid="settings-conflict-actions"]');
        actions?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        document
          .querySelectorAll('[data-testid="settings-conflict-actions"] button')
          .forEach((b) => (b as HTMLButtonElement).click());
      });
      await page.waitForTimeout(300);
      assert.equal(
        await page.evaluate(
          () => (window as unknown as { __pier: { log: unknown[] } }).__pier.log.length,
        ),
        1,
        'capability-blocked recovery must not open a turn or misdeliver',
      );
      copyChecks.push({
        branch: 'capability-blocked',
        headline: '这条消息没有发送。',
        bodyIncludes: ['只读', '无法发送'],
        bodyExcludes: ['作为插话发送', '下方', '恢复操作', 'capability_insufficient'],
        rawDetailsIncludes: ['reply_settings_unavailable', 'capability_insufficient'],
      });
      actionChecks.push({
        branch: 'capability-blocked',
        beforeClicks: 1,
        manualClicks: 0,
        afterClicks: 1,
        extraSends: 0,
        autoResendObserved: false,
        recoveryDelivery: null,
        recoverySettings: null,
      });

      // Restoring reply capability re-enables the same action with fresh facts.
      await setReadOnly(page, null);
      await page.waitForFunction(() => {
        const button = document.querySelector('[data-testid="send-as-interjection"]');
        return button instanceof HTMLButtonElement && !button.disabled;
      });
      branchEnvelopes['capability-blocked'] = await collectEnvelopes(page);
      await page.close();
    }

    // An active queue target remains usable with read-only base access. A
    // subsequent capability change must immediately remove that action.
    {
      const page = await openPage(
        browser,
        { text: 'Check the queue', settings: { model: 'gpt-x' } },
        pageErrors,
      );
      await page.goto(base + '/?lang=en');
      await waitForHarnessSetter(page, '__pierSetKind');
      await page.getByTestId('send').click();
      const interject = page.getByTestId('send-as-interjection');
      await interject.waitFor();
      const english = await assertConflictNotice(page, 'en', true);
      assert.match(english, /Changes to model are saved for the next turn/);
      assert.equal(await interject.innerText(), 'Send as interjection');
      await page.screenshot({ path: join(SCREENSHOT_DIR, 'active-interjection-en-390-light.png') });
      await page.evaluate(() =>
        (window as unknown as { __pierSetKind: (k: string) => void }).__pierSetKind('queue-only'),
      );
      const queue = page.getByTestId('send-as-queue');
      await queue.waitFor();
      await assertConflictNotice(page, 'en', true);
      assert.equal(await queue.innerText(), 'Queue message');
      assert.ok(await queue.isEnabled());
      assert.equal(await interject.count(), 0);
      await setReadOnly(page, { reason: 'capability_insufficient' });
      await page.getByTestId('read-only').waitFor({ state: 'attached' });
      const blocked = await assertConflictNotice(page, 'en', false);
      assert.equal(
        await page.getByTestId('settings-conflict-body').innerText(),
        'This session is read-only. Sending is unavailable.',
      );
      assert.equal(blocked.match(/read-only/gi)?.length, 1);
      assert.doesNotMatch(
        blocked,
        /actions below|restore the native|recovery actions|interjection|queue message/i,
      );
      assert.equal(
        await page.getByTestId('settings-conflict-recovery').locator('button').count(),
        0,
      );
      await page.screenshot({ path: join(SCREENSHOT_DIR, 'blocked-readonly-en-390-light.png') });
      await setReadOnly(page, { reason: 'ownership_conflict', reasonCode: 'ownership_conflict' });
      await page
        .getByText('Conflicting session ownership prevents sending.', { exact: true })
        .waitFor();
      await assertConflictNotice(page, 'en', false);
      await setReadOnly(page, null);
      await queue.waitFor();
      await assertNoAutoResend(page, 1);
      await queue.click();
      await waitForLogLength(page, 2);
      await assertNoAutoResend(page, 2);
      const sends = await collectEnvelopes(page);
      assert.deepEqual(sends[1].delivery, { mode: 'queue', turnId: 'turn-live' });
      assert.equal(sends[1].settings, null);
      assert.notEqual(sends[0].requestId, sends[1].requestId);
      assert.equal(sends[1].result, 'delivered');
      branchEnvelopes['queue-only-en'] = sends;
      await page.close();
    }

    // Permission enforcement, fork requirements and server failures retain
    // their own alert and never offer a settings-conflict send.
    for (const [code, status, message] of [
      ['permission_locked', 403, '无法提高权限等级。'],
      ['fork_required', 409, '请先创建分支。'],
      ['send_failed', 500, '发送服务异常。'],
    ] as const) {
      const page = await openPage(browser, { text: '保留失败的草稿' }, pageErrors);
      await page.goto(base + '/');
      await waitForHarnessSetter(page, '__pierSetKind');
      await setFailure(page, { mode: 'always', code, status, message });
      await page.getByTestId('send').click();
      const alert = page.getByRole('alert').filter({ hasText: message });
      await alert.waitFor();
      assert.match((await alert.getAttribute('class')) ?? '', /\bproblem\b/);
      assert.equal(await page.getByTestId('settings-conflict-recovery').count(), 0);
      assert.equal(await page.getByTestId('reply-input').inputValue(), '保留失败的草稿');
      await assertNoAutoResend(page, 1);
      branchEnvelopes[code] = await collectEnvelopes(page);
      await page.close();
    }

    // ---- Branch 6: real permission-mode switch rides the next-turn envelope ----
    {
      const page = await openPage(browser, { text: '切到计划模式再发送' });
      await page.goto(base + '/');
      await page.locator('[data-testid="reply-input"]').waitFor();
      await waitForHarnessSetter(page, '__pierSetKind');
      await page.evaluate(() =>
        (window as unknown as { __pierSetKind: (k: string) => void }).__pierSetKind(
          'ended-configured',
        ),
      );
      await page.locator('[data-testid="composer-exec-trigger"]').click();
      await page.locator('[data-testid="execution-panel"]').waitFor();
      // At 390px the panel is tabbed: open the permission column first.
      const permissionTab = page.locator('[role="tab"]', { hasText: '权限' });
      if (await permissionTab.count()) await permissionTab.first().click();
      const planOption = page.locator('[role="menuitemradio"]', { hasText: '计划模式' });
      await planOption.waitFor({ state: 'visible' });
      await planOption.click();
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="composer-exec-trigger"]')
          ?.textContent?.includes('计划模式'),
      );
      await page.screenshot({ path: join(SCREENSHOT_DIR, 'permission-mode-plan-390-light.png') });
      await page.locator('[data-testid="send"]').click();
      await page.locator('[data-testid="settings-conflict-actions"]').waitFor();
      await page.locator('[data-testid="send-as-next-turn"]').click();
      await waitForLogLength(page, 2);
      const envelopes = await collectEnvelopes(page);
      const nextTurn = envelopes[1];
      assert.equal(nextTurn.delivery, null);
      assert.equal(
        (nextTurn.settings as { permissionMode?: string } | null)?.permissionMode,
        'plan',
        'permission picker choice must survive conflict recovery on the next-turn envelope',
      );
      branchEnvelopes['permission-mode-switch'] = envelopes;
      await page.close();
    }

    // ---- Branch 7: structured permission 409 -> permission copy, raw details,
    //      settings-free interjection, exactly one manual extra send ----
    {
      const page = await openPage(browser, {
        text: '权限上限被拒也要能插话',
        // A model field is staged too; the authoritative reason must win and the
        // copy must not be misattributed to the model.
        settings: { permissionMode: 'plan', model: 'gpt-x' },
      });
      await page.goto(base + '/');
      await page.locator('[data-testid="reply-input"]').waitFor();
      await waitForHarnessSetter(page, '__pierSetKind');
      await page.evaluate(() =>
        (window as unknown as { __pierSetKind: (k: string) => void }).__pierSetKind('active'),
      );
      await setFailure(page, {
        mode: 'once',
        code: 'reply_settings_unavailable',
        status: 409,
        requestId: 'req-perm-struct-0001',
        message: 'permission ceiling mismatch',
        details: {
          reason: 'permission',
          fields: ['permission'],
          requested: { permissionMode: 'plan' },
        },
      });
      await page.locator('[data-testid="send"]').click();
      await page.locator('[data-testid="settings-conflict-actions"]').waitFor();
      await waitForLogLength(page, 1);
      await assertHeadline(page);
      await assertConflictNotice(page, 'zh', true);
      const body = (
        await page.locator('[data-testid="settings-conflict-body"]').innerText()
      ).trim();
      assert.ok(body.includes('不能更改权限模式'), `permission-specific body: ${body}`);
      assert.ok(body.includes('权限模式'), `body names permission mode: ${body}`);
      assert.ok(!body.includes('模型'), `must not attribute to model: ${body}`);
      const raw = await expandRawDetails(page);
      assert.ok(raw.includes('permission'), `raw JSON keeps permission field: ${raw}`);
      assert.ok(raw.includes('"reason": "permission"'), `raw JSON keeps reason: ${raw}`);
      const detailsText = await page.locator('.settings-conflict-details').innerText();
      assert.ok(detailsText.includes('req-perm-struct-0001'), 'server requestId is inspectable');
      assert.ok(detailsText.includes('reply_settings_unavailable'), 'raw code is inspectable');
      await assertNoAutoResend(page, 1);

      const action = page.locator('[data-testid="send-as-interjection"]');
      const box = await action.boundingBox();
      assert.ok(box && box.height >= 44 - 0.5, `permission action >=44px: ${box?.height}`);
      await page.screenshot({
        path: join(SCREENSHOT_DIR, 'permission-structured-active-390-light.png'),
      });
      await page.setViewportSize({ width: 360, height: 800 });
      await page.screenshot({
        path: join(SCREENSHOT_DIR, 'permission-structured-active-360-light.png'),
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
      await page.waitForTimeout(120);
      await page.screenshot({
        path: join(SCREENSHOT_DIR, 'permission-structured-active-390-dark.png'),
      });
      await page.emulateMedia({ colorScheme: 'light' });
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));

      await action.click();
      await waitForLogLength(page, 2);
      const second = await page.evaluate(
        () => (window as unknown as { __pier: { log: RecordedSend[] } }).__pier.log[1],
      );
      assert.deepEqual(second.delivery, { mode: 'steer', turnId: 'turn-live' });
      assert.equal(
        second.settings,
        undefined,
        'structured permission rejection must not resend the conflicting setting on the interjection',
      );
      await page.waitForTimeout(500);
      const len = await page.evaluate(
        () => (window as unknown as { __pier: { log: unknown[] } }).__pier.log.length,
      );
      assert.equal(len, 2, 'no loop after the manual permission recovery');
      actionChecks.push({
        branch: 'permission-structured-active',
        beforeClicks: 1,
        manualClicks: 1,
        afterClicks: len,
        extraSends: len - 1,
        autoResendObserved: false,
        recoveryDelivery: second.delivery ?? null,
        recoverySettings: second.settings ?? null,
      });
      copyChecks.push({
        branch: 'permission-structured-active',
        headline: '这条消息没有发送。',
        bodyIncludes: ['不能更改权限模式', '权限模式'],
        bodyExcludes: ['模型'],
        rawDetailsIncludes: ['"reason": "permission"', 'req-perm-struct-0001'],
      });
      branchEnvelopes['permission-structured-active'] = await collectEnvelopes(page);
      await page.close();
    }

    // ---- Branch 8: code-only 409 (no details) + staged permissionMode is still
    //      attributed to permission from the request, with the raw code visible ----
    {
      const page = await openPage(browser, {
        text: '只有错误码也要认对权限',
        settings: { permissionMode: 'plan' },
      });
      await page.goto(base + '/');
      await page.locator('[data-testid="reply-input"]').waitFor();
      await waitForHarnessSetter(page, '__pierSetKind');
      await page.evaluate(() =>
        (window as unknown as { __pierSetKind: (k: string) => void }).__pierSetKind('active'),
      );
      // No `details` field at all: exactly the bare code the mobile client can see.
      await setFailure(page, {
        mode: 'once',
        code: 'reply_settings_unavailable',
        status: 409,
        message: 'reply settings unavailable',
      });
      await page.locator('[data-testid="send"]').click();
      await page.locator('[data-testid="settings-conflict-actions"]').waitFor();
      await waitForLogLength(page, 1);
      await assertHeadline(page);
      const body = (
        await page.locator('[data-testid="settings-conflict-body"]').innerText()
      ).trim();
      assert.ok(
        body.includes('不能更改权限模式'),
        `code-only rejection derives permission reason from the staged request: ${body}`,
      );
      assert.ok(!body.includes('模型'), `code-only must not invent model attribution: ${body}`);
      await assertConflictNotice(page, 'zh', true);
      const details = page.locator('.settings-conflict-details');
      await details.locator('summary').click();
      await page.waitForFunction(() => {
        const el = document.querySelector(
          '.settings-conflict-details',
        ) as HTMLDetailsElement | null;
        return Boolean(el?.open);
      });
      const detailsText = await details.innerText();
      assert.ok(detailsText.includes('reply_settings_unavailable'));
      assert.equal(
        await page.locator('.settings-conflict-details pre').count(),
        0,
        'no details payload means no raw JSON block is fabricated',
      );
      await page.screenshot({ path: join(SCREENSHOT_DIR, 'permission-code-only-390-light.png') });
      await page.locator('[data-testid="send-as-interjection"]').click();
      await waitForLogLength(page, 2);
      const second = await page.evaluate(
        () => (window as unknown as { __pier: { log: RecordedSend[] } }).__pier.log[1],
      );
      assert.deepEqual(second.delivery, { mode: 'steer', turnId: 'turn-live' });
      assert.equal(second.settings, undefined);
      actionChecks.push({
        branch: 'permission-code-only-active',
        beforeClicks: 1,
        manualClicks: 1,
        afterClicks: 2,
        extraSends: 1,
        autoResendObserved: false,
        recoveryDelivery: second.delivery ?? null,
        recoverySettings: second.settings ?? null,
      });
      copyChecks.push({
        branch: 'permission-code-only-active',
        headline: '这条消息没有发送。',
        bodyIncludes: ['不能更改权限模式'],
        bodyExcludes: ['模型'],
        rawDetailsIncludes: ['reply_settings_unavailable'],
        rawDetailsAbsent: true,
      });
      branchEnvelopes['permission-code-only-active'] = await collectEnvelopes(page);
      await page.close();
    }

    // ---- Persistence across reload and per-session draft isolation ----
    {
      const page = await openPage(browser);
      await page.goto(base + '/?switch');
      const editor = page.locator('[data-testid="reply-input"]');
      await editor.waitFor();
      await editor.fill('刷新后仍在的草稿');
      await page.waitForFunction(() =>
        window.sessionStorage.getItem('ai-pier.draft.sess-conflict')?.includes('刷新后仍在的草稿'),
      );
      await page.reload();
      await page.locator('[data-testid="reply-input"]').waitFor();
      assert.equal(
        await page.locator('[data-testid="reply-input"]').inputValue(),
        '刷新后仍在的草稿',
      );

      await page.locator('#harness-other').click();
      const otherEditor = page.locator('[data-testid="reply-input"]');
      await otherEditor.waitFor();
      assert.equal(await otherEditor.inputValue(), '');
      await otherEditor.fill('另一个会话的草稿');
      await page.locator('#harness-primary').click();
      await page.locator('[data-testid="reply-input"]').waitFor();
      assert.equal(
        await page.locator('[data-testid="reply-input"]').inputValue(),
        '刷新后仍在的草稿',
      );
      await page.close();
    }

    // ---- Persistence: staged settings + attached image survive reload and
    //      take effect together on the genuine next turn ----
    {
      const persistenceErrors: string[] = [];
      const page = await openPage(browser, undefined, persistenceErrors);
      await page.goto(base + '/');
      const editor = page.locator('[data-testid="reply-input"]');
      await editor.waitFor();
      // Seed the draft after first load (an addInitScript seed would overwrite
      // the attached-image reference on reload).
      const text = '带设置和图片的下一轮草稿';
      const settings = { model: 'gpt-x', effort: 'high' };
      await page.evaluate(
        (draft) => {
          window.sessionStorage.setItem('ai-pier.draft.sess-conflict', JSON.stringify(draft));
        },
        { text, settings },
      );
      await page.reload();
      await editor.waitFor();
      assert.equal(await editor.inputValue(), text);
      const png = await colorChart(page);
      await page.locator('input[type="file"]').setInputFiles({
        name: 'color-chart.png',
        mimeType: 'image/png',
        buffer: png,
      });
      await assertVisibleDraft(page, text, png);
      const storedAfterAttach = await page.evaluate(() =>
        JSON.parse(window.sessionStorage.getItem('ai-pier.draft.sess-conflict') ?? '{}'),
      );
      assert.equal(storedAfterAttach.images?.length, 1);
      assert.deepEqual(storedAfterAttach.settings, settings);
      await assertNoAutoResend(page, 0);

      // A fresh document and QueryClient must read the file back from IndexedDB.
      await page.reload();
      await editor.waitFor();
      const storedAfterReload = await page.evaluate(() =>
        JSON.parse(window.sessionStorage.getItem('ai-pier.draft.sess-conflict') ?? '{}'),
      );
      assert.deepEqual(storedAfterReload.images, storedAfterAttach.images);
      assert.deepEqual(storedAfterReload.settings, settings);
      await captureLayouts(page, SCREENSHOT_DIR, 'image-restored', async () => {
        await assertVisibleDraft(page, text, png);
        assert.equal(await page.getByTestId('settings-conflict-recovery').count(), 0);
        assert.equal((await collectEnvelopes(page)).length, 0);
      });

      await waitForHarnessSetter(page, '__pierSetKind');
      await page.evaluate(() =>
        (window as unknown as { __pierSetKind: (k: string) => void }).__pierSetKind(
          'ended-configured',
        ),
      );
      await page.getByTestId('send').click();
      const recover = page.getByTestId('send-as-next-turn');
      await recover.waitFor();
      await assertNoAutoResend(page, 1);
      await captureLayouts(page, SCREENSHOT_DIR, 'text-image-recovery', async () => {
        await assertVisibleDraft(page, text, png);
        await assertHeadline(page);
        assert.ok((await recover.isVisible()) && (await recover.isEnabled()));
        assert.equal((await collectEnvelopes(page)).length, 1);
      });
      await recover.click();
      await waitForLogLength(page, 2);
      await assertNoAutoResend(page, 2);
      const [rejected, nextTurn] = await page.evaluate(
        () => (window as unknown as { __pier: { log: RecordedSend[] } }).__pier.log,
      );
      assert.equal(rejected.result, 'reply_settings_unavailable');
      assert.equal(nextTurn.result, 'delivered');
      assert.ok(rejected.requestId && nextTurn.requestId);
      assert.notEqual(nextTurn.requestId, rejected.requestId);
      for (const attempt of [rejected, nextTurn]) {
        assert.equal(attempt.sid, 'sess-conflict');
        assert.equal(attempt.text, text);
        assert.equal(attempt.delivery, undefined);
        assert.deepEqual(attempt.settings, settings);
        assert.deepEqual(attempt.images, [
          { mediaType: 'image/png', data: png.toString('base64') },
        ]);
      }
      assert.equal(await editor.inputValue(), '');
      assert.equal(await page.locator('.draft-photo img').count(), 0);
      assert.equal(await page.getByTestId('settings-conflict-recovery').count(), 0);
      await page.screenshot({ path: join(SCREENSHOT_DIR, 'text-image-sent-390-light.png') });
      branchEnvelopes['image-settings-next-turn'] = await collectEnvelopes(page);
      actionChecks.push({
        branch: 'image-settings-next-turn',
        beforeClicks: 1,
        manualClicks: 1,
        afterClicks: branchEnvelopes['image-settings-next-turn'].length,
        extraSends: branchEnvelopes['image-settings-next-turn'].length - 1,
        autoResendObserved: false,
        recoveryDelivery: nextTurn.delivery ?? null,
        recoverySettings: nextTurn.settings,
      });
      assert.deepEqual(persistenceErrors, [], 'no page errors in persistence branch');
      await page.close();
    }

    assert.deepEqual(pageErrors, [], 'no uncaught browser errors');
    const allEnvelopes = Object.values(branchEnvelopes).flat();
    const totals = {
      attempts: allEnvelopes.length,
      delivered: allEnvelopes.filter((entry) => entry.result === 'delivered').length,
      conflicts: allEnvelopes.filter((entry) => entry.result === 'reply_settings_unavailable')
        .length,
      withImages: allEnvelopes.filter((entry) => entry.imageCount > 0).length,
    };
    const screenshotFiles = EVIDENCE_DIR
      ? readdirSync(SCREENSHOT_DIR)
          .filter((name) => name.endsWith('.png'))
          .sort()
      : [];
    if (EVIDENCE_DIR) {
      for (const branch of [
        'blocked-readonly',
        'active-interjection',
        'image-restored',
        'text-image-recovery',
      ]) {
        for (const width of [360, 390, 1440]) {
          for (const theme of ['light', 'dark']) {
            const file = `${branch}-${width}-${theme}.png`;
            assert.ok(screenshotFiles.includes(file), `missing screenshot: ${file}`);
          }
        }
      }
    }
    const minActionHeight = targetChecks.reduce<number | null>((min, entry) => {
      const height = entry.actionHeight;
      if (typeof height !== 'number') return min;
      return min === null ? height : Math.min(min, height);
    }, null);
    const requestCountAssertions = actionChecks.map((check) => ({
      branch: check.branch,
      sendsAfterManualRecovery: check.afterClicks,
      extraSendsPerManualClick: check.extraSends,
      autoResendObserved: check.autoResendObserved,
    }));
    writeEvidenceJson('delivery/delivery-counts.json', {
      generatedAt: new Date().toISOString(),
      totals,
      branches: branchEnvelopes,
      verification: {
        scope: {
          layer: 'real-chromium-component-harness',
          browser: 'playwright-chromium',
          browserVersion,
          executable: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? null,
          client: 'scripted fake PierClient with deterministic reply_settings_unavailable specs',
          bundle: 'esbuild bundle of genuine Composer + useReplyComposer + resolveReplySubmission',
          editorMode: 'plain textarea (editorMarkdown=false)',
          notCoveredByThisFile: [
            'real native GPT/Codex runtime send',
            'real daemon permission ceiling / Postgres or SQLite enforcement',
            'CodeMirror markdown editor path',
            'real Hub/device fan-out',
          ],
          coveredElsewhere: [
            'apps/daemon/test/reply-permission-injection.test.ts (HTTP + real daemon storage)',
            'tests/storage-pg-and-contract.test.ts (real PostgreSQL 16 evidence)',
            'tests/wave2-frontend-unit.test.ts (pure classifier + wiring)',
            'pier serve E2E / QA baseline (real native runtimes)',
          ],
        },
        copyChecks,
        actionChecks,
        requestCountAssertions,
        targetChecks,
        minimumActionHeightPx: minActionHeight,
        screenshots: screenshotFiles,
        requiredScreenshots: {
          blockedReadonly: screenshotFiles.includes('blocked-readonly-390-light.png'),
          interjectableActive: screenshotFiles.some((f) => f.startsWith('active-interjection-')),
          endedTurn: screenshotFiles.includes('ended-turn-next-390-light.png'),
          imageRestored: screenshotFiles.includes('image-restored-390-light.png'),
          textImageSent: screenshotFiles.includes('text-image-sent-390-light.png'),
          textImageRecovery: screenshotFiles.includes('text-image-recovery-390-light.png'),
        },
      },
    });
  },
);

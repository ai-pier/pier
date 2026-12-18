import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';

const SHOT_DIR = '/tmp/pier-cockpit-shots';
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };

const SHELL_HTML = `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<link rel="stylesheet" href="/host.css">
<style>
  html, body { margin: 0; padding: 0; height: 100%; background: #ffffff; }
  #phone { height: 100vh; display: flex; flex-direction: column; overflow: hidden; }
  #thread-top { flex: 0 0 auto; height: 72px; box-sizing: border-box; display: flex; align-items: center;
    padding: 0 14px; background: #e8eefc; border-bottom: 1px solid #cdd9f5;
    font: 13px/1.4 -apple-system, "Segoe UI", sans-serif; color: #233a6b; }
  #embed-slot { flex: 1 1 0%; min-height: 0; display: flex; flex-direction: column; padding: 10px; box-sizing: border-box; }
  body.auto-layout #phone { height: auto; overflow: visible; }
  body.auto-layout #embed-slot { display: block; padding: 10px; }
  body.auto-flex-layout #phone { height: auto; overflow: visible; }
  body.auto-flex-layout #embed-slot { flex: 0 0 auto; display: flex; flex-direction: column; padding: 10px; }
  body.tall-top #thread-top { height: 210px; }
</style></head>
<body>
<div id="phone"><div id="thread-top">thread.top 宿主槽位（72px）</div><div id="embed-slot"></div></div>
<script type="module" src="/host.js"></script>
</body></html>`;

// Browser-side mock host. No daemon/hub: every capability the embed calls is
// served from an in-page fixture so recovery interactions are deterministic.
function entrySource(framework: 'react' | 'vue'): string {
  const mount =
    framework === 'react'
      ? `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { PierSessionEmbed } from '@ai-pier/react';
import '@ai-pier/react/styles.css';
createRoot(document.getElementById('embed-slot')).render(createElement(PierSessionEmbed, props));
`
      : `
import { createApp, defineComponent, h } from 'vue';
import { PierSessionEmbed } from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';
const App = defineComponent({
  setup() {
    return () => h(PierSessionEmbed, props);
  },
});
createApp(App).mount('#embed-slot');
`;
  return `
const params = new URLSearchParams(location.search);
const scenario = params.get('scenario') || 'recovery';
const theme = params.get('theme') || 'light';
const layout = params.get('layout') || 'fixed';
if (layout === 'auto') document.body.classList.add('auto-layout');
if (layout === 'auto-flex') document.body.classList.add('auto-flex-layout');
if (params.get('top') === 'tall') document.body.classList.add('tall-top');
window.__calls = { readIds: [], fork: [], create: [], hostFork: null, hostRuntime: null, nav: [] };

function manyMessages() {
  const messages = [];
  const turns = [];
  for (let i = 1; i <= 40; i += 1) {
    const tid = 't' + i;
    turns.push({ id: tid, status: 'completed' });
    messages.push({ id: 'u' + i, turnId: tid, role: 'user', text: '第 ' + i + ' 条用户消息，用于撑开会话正文高度。' });
    messages.push({
      id: 'a' + i, turnId: tid, role: 'assistant', phase: 'final_answer',
      text: '第 ' + i + ' 条助手回复。' + '这是一段较长的正文内容，确保内部滚动区产生溢出。'.repeat(3),
    });
  }
  return { messages, turns };
}
const scroll = manyMessages();
const recoveryMessages = [
  { id: 'u1', turnId: 't1', role: 'user', text: '帮我恢复这个只读会话' },
  { id: 'a1', turnId: 't1', role: 'assistant', phase: 'final_answer', text: '好的，配额恢复后可以继续。' },
];

function detailFor(id) {
  if (scenario === 'write') {
    return {
      session: { id, nativeId: id, agent: 'codex', cwd: '/repo/demo', title: '可写长会话', updatedAt: '2026-12-18T00:00:00Z', activity: { state: 'idle' } },
      access: { mode: 'reply', reason: '' },
      acceptsImages: false,
      messages: scroll.messages,
      turns: scroll.turns,
    };
  }
  return {
    session: { id, nativeId: id, agent: 'codex', cwd: '/repo/demo', provider: 'native', device: { id: 'dev-1', online: true }, title: '配额耗尽的只读会话', updatedAt: '2026-12-18T00:00:00Z', activity: { state: 'idle' } },
    access: { mode: 'read-only', reason: '配额已用尽，当前仅可查看。' },
    canFork: true,
    forkRequiresPrompt: true,
    lastReplyModel: 'gpt-5-codex',
    provider: 'native',
    messages: recoveryMessages,
    turns: [{ id: 't1', status: 'completed' }],
  };
}

const client = {
  async read(id) {
    window.__calls.readIds.push(id);
    await new Promise((r) => setTimeout(r, 10));
    return detailFor(id);
  },
  async readHistory() { return { sessionId: '', messages: [], turns: [], history: {} }; },
  async readLive() { return { sessionId: '', version: { epoch: 'e', sequence: 0 }, messages: [] }; },
  async approvals() { return []; },
  async send() { return { nativeId: 'sent-1' }; },
  subscribe() { return () => {}; },
  async runtimes() {
    return [
      { id: 'codex', label: 'Codex', canCreate: true, supportedWireApis: ['openai-responses'] },
      { id: 'claude', label: 'Claude Code', canCreate: true },
    ];
  },
  async providers() {
    return [
      { id: 'native', label: '原生（默认）', mode: 'native', hasCredentials: true },
      { id: 'proxy-a', label: 'Proxy A 通道', mode: 'proxy', hasCredentials: true, wireApi: 'openai-responses' },
    ];
  },
  async fork(sessionId, requestId, options) {
    window.__calls.fork.push({ sessionId, requestId, options });
    await new Promise((r) => setTimeout(r, 20));
    return { sessionId: 'fork-1', nativeId: 'fork-native-1' };
  },
  async create(agent, cwd, text, requestId, options) {
    window.__calls.create.push({ agent, cwd, text, requestId, options });
    await new Promise((r) => setTimeout(r, 20));
    return { sessionId: 'rt-1', nativeId: 'rt-native-1' };
  },
};

const props = {
  client,
  sessionId: 's1',
  mode: 'auto',
  locale: 'zh',
  theme,
  onSessionChange: (id, reason) => window.__calls.nav.push({ id, reason }),
  ${
    framework === 'vue'
      ? 'onForkSession: (req) => { window.__calls.hostFork = req; },\n  onSwitchRuntime: (req) => { window.__calls.hostRuntime = req; },'
      : '/* built-in flow exercised by the React bundle */'
  }
};
${mount}
`;
}

interface Harness {
  origin: string;
  close: () => Promise<void>;
}

async function serveBundle(
  framework: 'react' | 'vue',
  t: { after: (fn: () => void) => void },
): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), 'pier-cockpit-embed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const resolveDir = fileURLToPath(
    new URL(framework === 'react' ? '../packages/react' : '../packages/vue', import.meta.url),
  );
  const result = await build({
    stdin: { contents: entrySource(framework), sourcefile: 'host.ts', resolveDir, loader: 'ts' },
    outdir: join(directory, 'out'),
    entryNames: 'host',
    format: 'esm',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
    bundle: true,
  });
  const assets = new Map<string, Buffer>();
  for (const file of result.outputFiles ?? []) {
    assets.set('/' + file.path.split('/').pop(), Buffer.from(file.contents));
  }
  const server: Server = createServer((req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    if (url === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(SHELL_HTML);
      return;
    }
    const asset = assets.get(url);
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
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  const closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  t.after(closeServer);
  return { origin: 'http://127.0.0.1:' + port, close: closeServer };
}

async function launchBrowser(t: { after: (fn: () => void) => void }): Promise<Browser> {
  await mkdir(SHOT_DIR, { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox'],
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  return browser;
}

function setupPage(browser: Browser, viewport: { width: number; height: number }) {
  return browser.newPage({ viewport });
}

interface BoxMetrics {
  vh: number;
  vw: number;
  embedBottom: number;
  embedTop: number;
  embedHeight: number;
  sendBottom: number | null;
  sendTop: number | null;
  bodyClient: number;
  bodyScroll: number;
  bodyOverflowY: string;
  docScrollH: number;
  docScrollW: number;
}

async function readMetrics(page: Page): Promise<BoxMetrics> {
  return page.evaluate(() => {
    const embed = document.querySelector("[data-pier-embed='session']") as HTMLElement | null;
    const send = document.querySelector(
      '[data-testid="pier-embed-send-btn"]',
    ) as HTMLElement | null;
    const body = document.querySelector('.dlg-embed-body') as HTMLElement | null;
    const er = embed?.getBoundingClientRect();
    const sr = send?.getBoundingClientRect();
    return {
      vh: window.innerHeight,
      vw: window.innerWidth,
      embedBottom: er?.bottom ?? -1,
      embedTop: er?.top ?? -1,
      embedHeight: er?.height ?? 0,
      sendBottom: sr ? sr.bottom : null,
      sendTop: sr ? sr.top : null,
      bodyClient: body?.clientHeight ?? 0,
      bodyScroll: body?.scrollHeight ?? 0,
      bodyOverflowY: body ? getComputedStyle(body).overflowY : '',
      docScrollH: document.documentElement.scrollHeight,
      docScrollW: document.documentElement.scrollWidth,
    };
  });
}

function assertNoClipping(m: BoxMetrics): void {
  assert.ok(m.embedBottom <= m.vh + 1, `embed bottom ${m.embedBottom} exceeds viewport ${m.vh}`);
  assert.ok(m.embedTop >= 0, `embed top ${m.embedTop} negative`);
  assert.ok(m.docScrollH <= m.vh + 1, `page scroll height ${m.docScrollH} exceeds ${m.vh}`);
  assert.ok(m.docScrollW <= m.vw + 1, `page scroll width ${m.docScrollW} exceeds ${m.vw}`);
  if (m.sendBottom !== null) {
    assert.ok(
      m.sendBottom <= m.vh + 1,
      `send button bottom ${m.sendBottom} clipped by viewport ${m.vh}`,
    );
    assert.ok(m.sendTop !== null && m.sendTop >= 0, `send button top ${m.sendTop} negative`);
  }
}

async function recoveryContrast(page: Page): Promise<number> {
  return page
    .locator('[data-testid="readonly-recovery-actions"] .readonly-recovery-action')
    .first()
    .evaluate((el) => {
      const label = el as HTMLElement;
      const fg = getComputedStyle(label).color;
      const bg = getComputedStyle(label).backgroundColor;
      const parse = (value: string) => {
        const m = value.match(/rgba?\(([^)]+)\)/);
        const p = m?.[1].split(',').map((x) => Number(x.trim())) ?? [0, 0, 0];
        return p;
      };
      const lum = (c: number[]) => {
        const ch = (v: number) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]);
      };
      const l1 = lum(parse(fg));
      const l2 = lum(parse(bg));
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      return Math.round(ratio * 100) / 100;
    });
}

test(
  'React embed sinks readonly recovery actions with built-in fork/runtime flows and keeps the composer unclipped at 390x844',
  { timeout: 90_000 },
  async (t) => {
    const harness = await serveBundle('react', t);
    const browser = await launchBrowser(t);
    const errors: string[] = [];
    const page = await setupPage(browser, PHONE);
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push('console: ' + m.text()));

    await page.goto(harness.origin + '/?scenario=recovery&theme=light');
    await page.waitForSelector('[data-testid="readonly-recovery-actions"]', { timeout: 15_000 });

    await assert.deepEqual(
      await page.locator('[data-testid="readonly-last-model"]').textContent(),
      '上次使用 · gpt-5-codex',
    );
    const providerSelect = page.getByTestId('readonly-provider-select');
    const runtimeSelect = page.getByTestId('readonly-runtime-select');
    await providerSelect.waitFor();
    await runtimeSelect.waitFor();
    assert.ok(await providerSelect.locator('option[value="proxy-a"]').count());
    assert.ok(await runtimeSelect.locator('option[value="claude"]').count());

    // Provider switch opens the inline fork dialog; prompt is required for codex.
    await providerSelect.selectOption('proxy-a');
    const prompt = page.getByTestId('pier-fork-prompt');
    await prompt.waitFor();
    const submit = page.getByTestId('pier-fork-submit');
    assert.equal(await submit.isDisabled(), true);
    await prompt.fill('请基于配额恢复后的通道继续');
    assert.equal(await submit.isDisabled(), false);
    await submit.click();
    await page.waitForFunction(
      () => (window as unknown as { __calls: { fork: unknown[] } }).__calls.fork.length === 1,
    );
    await page.waitForFunction(() =>
      (window as unknown as { __calls: { readIds: string[] } }).__calls.readIds.includes('fork-1'),
    );
    await page.waitForSelector('[data-testid="readonly-recovery-actions"]', { timeout: 10_000 });

    // Runtime switch uses client.create and navigates inside the embed.
    const runtimeSelectAfterFork = page.getByTestId('readonly-runtime-select');
    await runtimeSelectAfterFork.waitFor();
    await runtimeSelectAfterFork.selectOption('claude');
    await page.waitForFunction(
      () => (window as unknown as { __calls: { create: unknown[] } }).__calls.create.length === 1,
    );
    const createCall = await page.evaluate(
      () =>
        (window as unknown as { __calls: { create: Array<Record<string, unknown>> } }).__calls
          .create[0],
    );
    assert.equal(createCall.agent, 'claude');
    assert.equal(createCall.cwd, '/repo/demo');
    await page.waitForFunction(() =>
      (window as unknown as { __calls: { readIds: string[] } }).__calls.readIds.includes('rt-1'),
    );
    const nav = await page.evaluate(
      () =>
        (window as unknown as { __calls: { nav: Array<{ id: string; reason: string }> } }).__calls
          .nav,
    );
    assert.deepEqual(nav, [
      { id: 'fork-1', reason: 'fork' },
      { id: 'rt-1', reason: 'runtime' },
    ]);

    // Recovery footer must stay inside the finite 390x844 host above the fold.
    const metrics = await readMetrics(page);
    assertNoClipping(metrics);
    const recoveryBox = await page
      .locator('[data-testid="readonly-recovery-actions"]')
      .boundingBox();
    assert.ok(
      recoveryBox && recoveryBox.y + recoveryBox.height <= PHONE.height + 1,
      'recovery bar clipped',
    );
    await page.screenshot({ path: join(SHOT_DIR, 'react-recovery-390-light.png') });
    assert.deepEqual(errors, [], errors.join('\n'));
  },
);

test(
  'React embed flex chain scrolls the transcript internally at 390 and 1440 in light/dark without composer clipping',
  { timeout: 120_000 },
  async (t) => {
    const harness = await serveBundle('react', t);
    const browser = await launchBrowser(t);
    const errors: string[] = [];
    const combos = [
      { name: '390-light', viewport: PHONE, theme: 'light' },
      { name: '390-dark', viewport: PHONE, theme: 'dark' },
      { name: '1440-light', viewport: DESKTOP, theme: 'light' },
      { name: '1440-dark', viewport: DESKTOP, theme: 'dark' },
    ];
    for (const combo of combos) {
      const page = await setupPage(browser, combo.viewport);
      page.on('pageerror', (e) => errors.push(combo.name + ' pageerror: ' + e.message));
      page.on(
        'console',
        (m) => m.type() === 'error' && errors.push(combo.name + ' console: ' + m.text()),
      );
      await page.goto(harness.origin + '/?scenario=write&theme=' + combo.theme);
      await page.getByTestId('pier-embed-send-btn').waitFor({ timeout: 15_000 });
      await page.waitForTimeout(150);
      const m = await readMetrics(page);
      assertNoClipping(m);
      assert.ok(
        m.bodyScroll > m.bodyClient + 20,
        `${combo.name}: body should overflow (${m.bodyScroll} > ${m.bodyClient})`,
      );
      assert.equal(m.bodyOverflowY, 'auto');
      assert.ok(m.sendBottom !== null && m.sendBottom <= combo.viewport.height + 1);
      await page.screenshot({ path: join(SHOT_DIR, 'react-write-' + combo.name + '.png') });
      await page.close();
    }

    // Dark recovery controls keep readable contrast and never render a white surface.
    const page = await setupPage(browser, PHONE);
    page.on('pageerror', (e) => errors.push('dark-recovery pageerror: ' + e.message));
    await page.goto(harness.origin + '/?scenario=recovery&theme=dark');
    await page.waitForSelector('[data-testid="readonly-recovery-actions"]');
    const ratio = await recoveryContrast(page);
    assert.ok(ratio >= 4.5, `dark recovery contrast ${ratio} below 4.5`);
    const actionBg = await page
      .locator('[data-testid="readonly-recovery-actions"] .readonly-recovery-action')
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.notEqual(actionBg, 'rgb(255, 255, 255)', 'dark recovery action must not be white');
    await page.screenshot({ path: join(SHOT_DIR, 'react-recovery-390-dark.png') });
    await page.close();

    // Auto-height host: the embed stays content-sized instead of stretching to fill.
    const auto = await setupPage(browser, PHONE);
    await auto.goto(harness.origin + '/?scenario=recovery&theme=light&layout=auto');
    await auto.waitForSelector('[data-testid="readonly-recovery-actions"]');
    const autoMetrics = await readMetrics(auto);
    assert.ok(
      autoMetrics.embedHeight < 640,
      `auto-height embed unexpectedly stretched: ${autoMetrics.embedHeight}`,
    );
    assert.ok(autoMetrics.docScrollH > PHONE.height || autoMetrics.embedBottom > 0);
    await auto.screenshot({ path: join(SHOT_DIR, 'react-auto-390.png') });
    await auto.close();

    assert.deepEqual(errors, [], errors.join('\n'));
  },
);

test(
  'Vue PierSessionEmbed passes recovery callbacks through and its real-flex bridge keeps the composer visible at 390x844',
  { timeout: 90_000 },
  async (t) => {
    const harness = await serveBundle('vue', t);
    const browser = await launchBrowser(t);
    const errors: string[] = [];
    const page = await setupPage(browser, PHONE);
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push('console: ' + m.text()));

    await page.goto(harness.origin + '/?scenario=recovery&theme=light');
    await page.waitForSelector('.pier-vue-embed-bridge [data-pier-embed="session"]', {
      timeout: 15_000,
    });
    await page.waitForSelector('[data-testid="readonly-recovery-actions"]');

    // The Vue bridge is a real flex participant without Veaury's inline `all: unset`.
    const bridgeStyle = await page
      .locator('.pier-vue-embed-bridge')
      .first()
      .evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          display: cs.display,
          flexDirection: cs.flexDirection,
          minHeight: cs.minHeight,
          maxHeight: cs.maxHeight,
          inlineStyle: el.getAttribute('style') ?? '',
        };
      });
    assert.equal(bridgeStyle.display, 'flex');
    assert.equal(bridgeStyle.flexDirection, 'column');
    assert.equal(bridgeStyle.minHeight, '0px');
    assert.ok(
      !/all\s*:\s*unset/i.test(bridgeStyle.inlineStyle),
      `unexpected inline style: ${bridgeStyle.inlineStyle}`,
    );

    await page.getByTestId('readonly-provider-select').selectOption('proxy-a');
    await page.waitForFunction(
      () => (window as unknown as { __calls: { hostFork: unknown } }).__calls.hostFork !== null,
    );
    const hostFork = await page.evaluate(
      () =>
        (
          window as unknown as {
            __calls: { hostFork: { sessionId: string; provider: { id: string } } };
          }
        ).__calls.hostFork,
    );
    assert.equal(hostFork.sessionId, 's1');
    assert.equal(hostFork.provider.id, 'proxy-a');
    // Host override must suppress the built-in fork dialog/client call.
    assert.equal(await page.getByTestId('pier-fork-prompt').count(), 0);
    assert.equal(
      await page.evaluate(
        () => (window as unknown as { __calls: { fork: unknown[] } }).__calls.fork.length,
      ),
      0,
    );

    await page.getByTestId('readonly-runtime-select').selectOption('claude');
    await page.waitForFunction(
      () =>
        (window as unknown as { __calls: { hostRuntime: unknown } }).__calls.hostRuntime !== null,
    );
    const hostRuntime = await page.evaluate(
      () =>
        (
          window as unknown as {
            __calls: { hostRuntime: { sessionId: string; agent: string; cwd: string } };
          }
        ).__calls.hostRuntime,
    );
    assert.equal(hostRuntime.sessionId, 's1');
    assert.equal(hostRuntime.agent, 'claude');
    assert.equal(hostRuntime.cwd, '/repo/demo');
    assert.equal(
      await page.evaluate(
        () => (window as unknown as { __calls: { create: unknown[] } }).__calls.create.length,
      ),
      0,
    );

    // Switch to the writable fixture across 390 (including a tall thread.top card)
    // and 1440 in light/dark to verify composer containment and internal scrolling.
    for (const combo of [
      { name: '390-dark', viewport: PHONE, url: '/?scenario=write&theme=dark' },
      { name: '390-light-tall-top', viewport: PHONE, url: '/?scenario=write&theme=light&top=tall' },
      { name: '1440-dark', viewport: DESKTOP, url: '/?scenario=write&theme=dark' },
      { name: '1440-light', viewport: DESKTOP, url: '/?scenario=write&theme=light' },
    ]) {
      await page.setViewportSize(combo.viewport);
      await page.goto(harness.origin + combo.url);
      await page.getByTestId('pier-embed-send-btn').waitFor();
      await page.waitForTimeout(150);
      const m = await readMetrics(page);
      assertNoClipping(m);
      assert.ok(
        m.bodyScroll > m.bodyClient + 20,
        `${combo.name}: body should overflow (${m.bodyScroll} > ${m.bodyClient})`,
      );
      assert.equal(m.bodyOverflowY, 'auto');
      const bridge = await page.locator('.pier-vue-embed-bridge').boundingBox();
      assert.ok(
        bridge && bridge.y + bridge.height <= combo.viewport.height + 1,
        `${combo.name}: vue bridge clipped`,
      );
      await page.screenshot({ path: join(SHOT_DIR, 'vue-write-' + combo.name + '.png') });
    }

    // Auto-height Vue hosts (both block and flex-column indefinite containers) must not collapse.
    await page.setViewportSize(PHONE);
    for (const autoLayout of ['auto', 'auto-flex']) {
      await page.goto(harness.origin + '/?scenario=write&theme=light&layout=' + autoLayout);
      await page.getByTestId('pier-embed-send-btn').waitFor();
      const autoMetrics = await readMetrics(page);
      assert.ok(
        autoMetrics.embedHeight >= 300,
        `vue ${autoLayout} collapsed: ${autoMetrics.embedHeight}`,
      );
      assert.ok(
        autoMetrics.bodyClient >= 200,
        `vue ${autoLayout} body collapsed: ${autoMetrics.bodyClient}`,
      );
      assert.ok(
        autoMetrics.bodyScroll > autoMetrics.bodyClient + 20,
        `vue ${autoLayout} body should scroll`,
      );
    }

    assert.deepEqual(errors, [], errors.join('\n'));
  },
);

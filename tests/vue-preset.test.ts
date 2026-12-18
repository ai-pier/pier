import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { context } from 'esbuild';
import { chromium } from 'playwright';

// Serve an independent Vue SFC consumer with the runtime assets published by its package.
async function serveHost(directory: string) {
  const host = fileURLToPath(new URL('../packages/vue/test/fixtures/Host.vue', import.meta.url));
  const require = createRequire(host);
  const { parse, compileScript } = require('vue/compiler-sfc');
  const runtime = require.resolve('@ai-pier/vue/build-html-runtime');
  await (await import(pathToFileURL(runtime).href)).buildHtmlRuntime(directory);
  await writeFile(
    join(directory, 'index.html'),
    '<!doctype html><html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="/host.css"><main id="app"></main><script type="module" src="/host.js"></script></html>',
  );
  const build = await context({
    stdin: {
      contents:
        "import {createApp} from 'vue'; import Host from './Host.vue'; createApp(Host).mount('#app');",
      resolveDir: dirname(host),
    },
    outfile: join(directory, 'host.js'),
    bundle: true,
    format: 'esm',
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"production"',
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    },
    plugins: [
      {
        name: 'vue-host-fixture',
        setup(builder) {
          builder.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
            const { descriptor, errors } = parse(await readFile(path, 'utf8'), { filename: path });
            assert.deepEqual(errors, []);
            const script = compileScript(descriptor, { id: 'host', inlineTemplate: true });
            return { contents: script.content, loader: 'ts', resolveDir: dirname(path) };
          });
        },
      },
    ],
  });
  try {
    const { port } = await build.serve({ host: '127.0.0.1', port: 0, servedir: directory });
    return { origin: 'http://127.0.0.1:' + port, close: () => build.dispose() };
  } catch (error) {
    await build.dispose();
    throw error;
  }
}

test(
  'a Vue SFC embeds the public preset and retains slot and disclosure state across streamed updates',
  { timeout: 60_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'pier-vue-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const host = await serveHost(directory);
    t.after(() => host.close());
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(host.origin);

    await page.getByText('A 的问题', { exact: true }).waitFor();
    await page.getByRole('button', { name: /@设计评审/ }).click();
    assert.equal(await page.getByLabel('打开引用').textContent(), 'codex.ref.A:设计评审');
    await page
      .getByRole('article', { name: 'answer' })
      .locator('strong')
      .filter({ hasText: '首条回复' })
      .waitFor();
    const work = page.getByRole('region', { name: 'A question' });
    await work.getByRole('button', { name: '图表组 0' }).click();
    await work.getByRole('button', { name: '已工作 1m 1s' }).click();
    const tool = work.getByTestId('tool-step');
    await tool.locator('summary').click();
    await tool.getByRole('img', { name: '执行中' }).waitFor();
    await tool.locator('pre').filter({ hasText: '"rows": 1' }).waitFor();
    await page.getByRole('button', { name: '更新消息' }).click();
    await page.getByRole('article', { name: 'next' }).getByText('新消息').waitFor();
    await tool.locator('pre').filter({ hasText: '"rows": 2' }).waitFor();
    await tool.getByRole('img', { name: '已完成' }).waitFor();
    assert.equal(
      await work.getByRole('button', { name: '已工作 2m 5s' }).getAttribute('aria-expanded'),
      'true',
    );
    await work.getByRole('button', { name: '图表组 1' }).waitFor();

    const embeddedWork = page.getByRole('region', { name: '独立工作过程' });
    const workToggle = embeddedWork.getByRole('button', { name: '已工作 3s' });
    assert.equal(await workToggle.getAttribute('aria-expanded'), 'false');
    await workToggle.click();
    await embeddedWork.getByText('运行 2 条命令').waitFor();
    await embeddedWork.getByRole('button', { name: '图表组 0' }).click();
    await embeddedWork.getByRole('button', { name: '图表组 1' }).waitFor();
    await workToggle.click();
    await embeddedWork.getByText('运行 2 条命令').waitFor({ state: 'detached' });

    const bar = page.locator('[data-running-bar]');
    await bar.getByText('团队状态').waitFor();
    await bar.getByRole('button', { name: '等待用户' }).click();
    await bar.getByRole('status').filter({ hasText: '等待输入' }).waitFor();
    await page.getByRole('img', { name: '统计图' }).waitFor();
    await page.getByRole('button', { name: '查看 统计图' }).click();
    const dialog = page.getByRole('dialog', { name: '图片预览' });
    await dialog.getByRole('img', { name: '统计图' }).waitFor();
    assert.equal(await page.getByLabel('图片请求').textContent(), 'A/chart/thumb A/chart/full');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });

    const card = page.getByTestId('interactive-card');
    await card.getByRole('button', { name: '发送选择' }).click();
    await card.getByText('发送这次选择？').waitFor();
    await card.getByRole('button', { name: '取消' }).click();
    assert.equal(await page.getByLabel('原生回复').textContent(), '');
    await card.getByRole('button', { name: '发送选择' }).click();
    await card.getByRole('button', { name: '确认' }).click();
    const cardReply =
      '选择好了\n<persona-action view="answer/0" action="select">{"values":{}}</persona-action>';
    await page.getByLabel('原生回复').filter({ hasText: cardReply }).waitFor();

    const preview = page.getByTestId('html-preview');
    const [worker] = await Promise.all([
      page.waitForEvent('worker'),
      preview.getByRole('button', { name: '运行预览' }).click(),
    ]);
    await preview.frameLocator('iframe').getByRole('button', { name: '继续' }).click();
    const confirm = preview.getByRole('group', { name: '确认卡片操作' });
    await confirm.getByText('继续讨论').waitFor();
    assert.equal(await page.getByLabel('原生回复').textContent(), cardReply);
    await confirm.getByRole('button', { name: '确认' }).click();
    const protocol =
      '继续讨论\n<persona-action view="card-17" action="continue">{"html":true,"values":{}}</persona-action>';
    await page.getByLabel('原生回复').filter({ hasText: protocol }).waitFor();
    assert.equal(await page.getByLabel('原生回复').textContent(), cardReply + '\n' + protocol);

    await Promise.all([
      worker.waitForEvent('close'),
      page.getByRole('button', { name: '切换会话' }).click(),
    ]);
    await preview.waitFor({ state: 'detached' });
    await page.getByText('B 的问题', { exact: true }).waitFor();
    const nextWork = page.getByRole('region', { name: 'B question' });
    await nextWork.getByRole('button', { name: '图表组 0' }).waitFor();
    assert.equal(
      await nextWork.getByRole('button', { name: '已工作 2m 5s' }).getAttribute('aria-expanded'),
      'false',
    );
    assert.equal(await nextWork.getByTestId('tool-step').count(), 0);

    const waitZh = page.getByTestId('vue-waiting-zh');
    await waitZh
      .locator('.flow-waiting-label')
      .filter({ hasText: '等待子代理 · Code Reviewer' })
      .waitFor();
    assert.equal(await waitZh.getAttribute('data-waiting-count'), '2');
    const waitEn = page.getByTestId('vue-waiting-en');
    await waitEn
      .locator('.flow-waiting-label')
      .filter({ hasText: 'Waiting for subagent · Code Reviewer' })
      .waitFor();
    await waitZh.getByRole('button', { name: /等待子代理/ }).click();
    const detail = waitZh.locator('.flow-waiting-detail');
    await detail
      .locator('[data-waiting-kind="subagent"]')
      .filter({ hasText: 'Code Reviewer' })
      .waitFor();
    await detail
      .locator('[data-waiting-kind="task"]')
      .filter({ hasText: 'Run targeted tests' })
      .waitFor();
    await detail.locator('.flow-waiting-clock').first().waitFor();
    await page.getByRole('button', { name: '清空等待' }).click();
    await waitZh.waitFor({ state: 'detached' });
    await waitEn.waitFor({ state: 'detached' });

    assert.deepEqual(errors, []);
  },
);

test(
  'Vue PierSessionEmbed auto-loads earlier history on upward scroll with zero-jump anchor, circuit-breaker retry, and session switch reset',
  { timeout: 60_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'pier-vue-embed-history-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await writeFile(
      join(directory, 'index.html'),
      '<!doctype html><html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="/host.css"><main id="app"></main><script type="module" src="/host.js"></script></html>',
    );
    const entrySource = `
import { createApp, defineComponent, h, ref } from 'vue';
import { PierSessionEmbed } from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';

function makePage(prefix, from, to) {
  const messages = [];
  const turns = [];
  for (let i = from; i <= to; i++) {
    const turnId = prefix + '-t' + i;
    turns.push({ id: turnId, status: 'completed' });
    messages.push(
      { id: prefix + '-u' + i, turnId, role: 'user', text: prefix + ' 问题 #' + i + '：验证 Vue SessionEmbed 向上滚动自动加载更早历史消息。' },
      { id: prefix + '-a' + i, turnId, role: 'assistant', phase: 'final_answer', text: prefix + ' 回复 #' + i + '\\n\\n第一行内容用于撑开高度。\\n第二行内容用于验证零跳动锚定。' }
    );
  }
  return { messages, turns };
}

const pages = {
  'vue-a': {
    head: { ...makePage('VA', 17, 24), history: { before: 'va-p2' } },
    'va-p2': { ...makePage('VA', 9, 16), history: { before: 'va-p1' } },
    'va-p1': { ...makePage('VA', 1, 8), history: {} },
  },
  'vue-b': {
    head: { ...makePage('VB', 9, 16), history: { before: 'vb-p1' } },
    'vb-p1': { ...makePage('VB', 1, 8), history: {} },
  },
};

window.__vueHistoryCalls = [];
window.__vueFailOnceBefore = 'va-p1';

const client = {
  async read(id) {
    const entry = pages[id].head;
    return {
      session: { id, nativeId: id, agent: 'codex', cwd: '/repo', title: 'Vue ' + id, updatedAt: '2026-12-16T00:00:00Z', activity: { state: 'idle' } },
      access: { mode: 'read-only', reason: 'vue fixture' },
      acceptsImages: false,
      messages: entry.messages,
      turns: entry.turns,
      history: entry.history,
    };
  },
  async readHistory(id, opts) {
    window.__vueHistoryCalls.push({ id, before: opts.before });
    await new Promise((r) => setTimeout(r, 40));
    if (window.__vueFailOnceBefore === opts.before) {
      window.__vueFailOnceBefore = '';
      throw new Error('Vue 历史加载失败');
    }
    const entry = pages[id][opts.before];
    return { sessionId: id, messages: entry.messages, turns: entry.turns, history: entry.history };
  },
  async readLive() { return { sessionId: '', version: { epoch: 'e', sequence: 0 }, messages: [] }; },
  async readToolBody() { throw new Error('unused'); },
  async approvals() { return []; },
  async decide() {},
  async interrupt() {},
  async send() { return { nativeId: 'x' }; },
  subscribe() { return () => {}; },
  async image() { throw new Error('unused'); },
  async html() { throw new Error('unused'); },
};

const App = defineComponent({
  setup() {
    const sid = ref('vue-a');
    return () => h('div', { style: { maxWidth: '720px', margin: '16px auto' } }, [
      h('div', { style: { display: 'flex', gap: '8px', marginBottom: '8px' } }, [
        h('button', { type: 'button', onClick: () => { sid.value = 'vue-a'; } }, '切到 A'),
        h('button', { type: 'button', onClick: () => { sid.value = 'vue-b'; } }, '切到 B'),
      ]),
      h(PierSessionEmbed, { client, sessionId: sid.value, mode: 'read-only', locale: 'zh' }),
    ]);
  },
});
createApp(App).mount('#app');
`;
    const vueDir = fileURLToPath(new URL('../packages/vue', import.meta.url));
    const server = await context({
      stdin: { contents: entrySource, resolveDir: vueDir, loader: 'ts' },
      outfile: join(directory, 'host.js'),
      bundle: true,
      format: 'esm',
      jsx: 'automatic',
      define: {
        'process.env.NODE_ENV': '"production"',
        __VUE_OPTIONS_API__: 'true',
        __VUE_PROD_DEVTOOLS__: 'false',
        __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
      },
    });
    t.after(() => server.dispose());
    const { port } = await server.serve({ host: '127.0.0.1', port: 0, servedir: directory });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 900, height: 820 } });
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto('http://127.0.0.1:' + port);

    const body = page.getByTestId('pier-embed-body');
    await body.getByText('VA 回复 #24', { exact: false }).waitFor();
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => Reflect.get(window, '__vueHistoryCalls').length), 0);
    const initDist = await body.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    assert.ok(initDist < 32, `expected Vue SessionEmbed at bottom, got dist=${initDist}`);

    // Scroll up <= 240px -> auto-loads page 2 with zero jump.
    const anchorBefore = await body.evaluate((el) => {
      el.scrollTop = 160;
      const edge = el.getBoundingClientRect().top;
      for (const node of el.querySelectorAll<HTMLElement>('[data-message-id]')) {
        const rect = node.getBoundingClientRect();
        if (rect.height && rect.bottom > edge && rect.top >= edge) {
          return { id: node.dataset.messageId!, offset: rect.top - edge };
        }
      }
      return null;
    });
    assert.ok(anchorBefore);
    await body.getByText('VA 问题 #9', { exact: false }).waitFor();
    await page.waitForTimeout(180);
    assert.deepEqual(await page.evaluate(() => Reflect.get(window, '__vueHistoryCalls')), [
      { id: 'vue-a', before: 'va-p2' },
    ]);
    const anchorAfter = await body.evaluate((el, id) => {
      const edge = el.getBoundingClientRect().top;
      const node = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
      return node ? node.getBoundingClientRect().top - edge : null;
    }, anchorBefore.id);
    assert.ok(anchorAfter !== null);
    assert.ok(
      Math.abs(anchorAfter - anchorBefore.offset) <= 2,
      `expected zero-jump anchor in Vue SessionEmbed, before=${anchorBefore.offset}, after=${anchorAfter}`,
    );

    // Next upward scroll hits failure -> pauses and shows Retry button -> click Retry recovers.
    await body.evaluate((el) => {
      el.scrollTop = 120;
    });
    await page.getByTestId('pier-embed-history-retry').waitFor();
    await page.getByRole('alert').filter({ hasText: 'Vue 历史加载失败' }).waitFor();
    assert.equal(await page.evaluate(() => Reflect.get(window, '__vueHistoryCalls').length), 2);
    await page.getByTestId('pier-embed-history-retry').click();
    await body.getByText('VA 问题 #1：', { exact: false }).waitFor();
    await page.getByTestId('pier-embed-history').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => Reflect.get(window, '__vueHistoryCalls').length), 3);

    // Switch to session B from scrollTop=0 -> B opens at bottom with 0 false readHistory calls.
    await body.evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.getByRole('button', { name: '切到 B' }).click();
    await body.getByText('VB 回复 #16', { exact: false }).waitFor();
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => Reflect.get(window, '__vueHistoryCalls').length), 3);
    const bDist = await body.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    assert.ok(bDist < 32, 'Vue SessionEmbed session B must start at bottom');

    assert.deepEqual(errors, []);
  },
);

test(
  'Vue PierSessionEmbed groups @ mention popover items by MentionRank.group inside PierPluginHost',
  { timeout: 45000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'pier-vue-embed-mentions-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await writeFile(
      join(directory, 'index.html'),
      '<!doctype html><html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="/host.css"><main id="app"></main><script type="module" src="/host.js"></script></html>',
    );
    const entrySource = `
import { createApp, defineComponent, h, ref } from 'vue';
import { PierPluginHost, PierSessionEmbed } from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';

const sessions = [
  { id: 'cur', nativeId: 'cur', agent: 'codex', cwd: '/repo/a', title: '当前主控会话', updatedAt: '2026-12-18T10:00:00Z', activity: { state: 'idle' } },
  { id: 'm1-a', nativeId: 'm1-a', agent: 'claude', cwd: '/repo/a', title: '事项一子会话', updatedAt: '2026-12-18T09:50:00Z', activity: { state: 'running' } },
  { id: 'm1-b', nativeId: 'm1-b', agent: 'codex', cwd: '/repo/a', title: '事项一评审会话', updatedAt: '2026-12-18T09:40:00Z', activity: { state: 'idle' } },
  { id: 'm2-a', nativeId: 'm2-a', agent: 'agy', cwd: '/repo/b', title: '事项二排查会话', updatedAt: '2026-12-18T09:30:00Z', activity: { state: 'idle' } },
  { id: 'solo', nativeId: 'solo', agent: 'codex', cwd: '/repo/c', title: '独立测试会话', updatedAt: '2026-12-18T09:20:00Z', activity: { state: 'idle' } },
];

const client = {
  async list() { return { sessions, issues: [] }; },
  async read(id) {
    const s = sessions.find((item) => item.id === id) || sessions[0];
    return {
      session: s,
      access: { mode: 'reply' },
      acceptsImages: false,
      messages: [
        { id: 'u1', turnId: 't1', role: 'user', text: 'hello' },
        { id: 'a1', turnId: 't1', role: 'assistant', phase: 'final_answer', text: 'ready' },
      ],
      turns: [{ id: 't1', status: 'completed' }],
    };
  },
  async readLive() { return { sessionId: 'cur', version: { epoch: 'e', sequence: 0 }, messages: [] }; },
  async readToolBody() { throw new Error('unused'); },
  async approvals() { return []; },
  async decide() {},
  async interrupt() {},
  async send() { return { nativeId: 'cur' }; },
  subscribe() { return () => {}; },
  async image() { throw new Error('unused'); },
  async html() { throw new Error('unused'); },
  async plugins() { return { plugins: [] }; },
  async webPlugins() { return []; },
  async requestJson() { return {}; },
  async readArtifact() { throw new Error('unused'); },
  withBaseUrl() { return client; },
};

const builtinPlugins = [
  {
    id: 'mock-matters',
    register(api) {
      return api.registerMentionRanker(() => new Map([
        ['m1-a', { score: 80, label: '托管', group: { id: 'matter-1', label: 'AI Pier 发布', order: 0 } }],
        ['m1-b', { score: 60, label: '归类', group: { id: 'matter-1', label: 'AI Pier 发布', order: 0 } }],
        ['m2-a', { score: 40, label: '主控', group: { id: 'matter-2', label: '驾驶舱联调', order: 1 } }],
      ]));
    },
  },
];

const App = defineComponent({
  setup() {
    const theme = ref('light');
    window.__setTheme = (next) => { theme.value = next; };
    return () => h(PierPluginHost, { client, builtinPlugins, theme: theme.value }, {
      default: () => h('div', { style: { maxWidth: '100%', padding: '8px' } }, [
        h(PierSessionEmbed, { client, sessionId: 'cur', enableMentions: true, locale: 'zh', theme: theme.value }),
      ]),
    });
  },
});
createApp(App).mount('#app');
`;
    const vueDir = fileURLToPath(new URL('../packages/vue', import.meta.url));
    const server = await context({
      stdin: { contents: entrySource, resolveDir: vueDir, loader: 'ts' },
      outfile: join(directory, 'host.js'),
      bundle: true,
      format: 'esm',
      jsx: 'automatic',
      define: {
        'process.env.NODE_ENV': '"production"',
        __VUE_OPTIONS_API__: 'true',
        __VUE_PROD_DEVTOOLS__: 'false',
        __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
      },
    });
    t.after(() => server.dispose());
    const { port } = await server.serve({ host: '127.0.0.1', port: 0, servedir: directory });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto('http://127.0.0.1:' + port);

    const input = page.getByTestId('pier-embed-input');
    await input.waitFor();
    await input.fill('@');
    const popover = page.getByTestId('pier-embed-mention-popover');
    await popover.waitFor();

    const groups = popover.getByTestId('pier-embed-mention-group');
    await groups.first().waitFor();
    assert.equal(await groups.count(), 3);
    assert.deepEqual(await groups.locator('.mention-group-label').allTextContents(), [
      'AI Pier 发布',
      '驾驶舱联调',
      '独立会话',
    ]);
    assert.deepEqual(await groups.locator('.mention-group-count').allTextContents(), [
      '2',
      '1',
      '1',
    ]);

    // Verify zero horizontal overflow in both light and dark themes at 390px.
    for (const mode of ['light', 'dark']) {
      await page.evaluate((next) => Reflect.get(window, '__setTheme')(next), mode);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      assert.equal(overflow, false, `unexpected horizontal overflow in ${mode} theme at 390px`);
    }

    // Collapsing a group hides its options; picking a remaining option inserts the mention.
    await groups.nth(0).click();
    assert.equal(await popover.getByTestId('pier-embed-mention-option').count(), 2);
    await popover.getByTestId('pier-embed-mention-option').first().click();
    assert.match(await input.inputValue(), /@事项二排查会话/);
    assert.deepEqual(errors, []);
  },
);

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { basename } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// Assemble a consumer from the package's public exports. The fixture has no daemon, SDK, app CSS or Web routing.
const source = `
import {createElement,Fragment,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {MessageFlow} from '@ai-pier/react';
import '@ai-pier/react/styles.css';
window.reads = [];
const client = { async image(sessionId,imageKey,{size,signal}) {
  window.reads.push({sessionId,imageKey,size,signal:signal instanceof AbortSignal});
  return new Blob([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC'), c => c.charCodeAt(0))], {type:'image/png'});
}};
const renderers = {
  user:({sessionId,agent,messages,preset}) => createElement('aside',{'aria-label':sessionId+' · '+agent,'data-user':messages[0].id},preset),
  answer:() => undefined,
  tool:({presentation}) => createElement('p',null,'宿主的工具组件 · '+presentation.name),
  attachment:({messages,preset}) => createElement('section',{'aria-label':'宿主图片 '+messages.length},preset)
};
const messages = [
 {id:'q',turnId:'turn1',role:'user',text:'展示图表'},
 {id:'t',turnId:'turn1',role:'tool',text:'报告',presentation:{kind:'tool',name:'构建报告',status:'completed'}},
 {id:'img',turnId:'turn1',role:'tool',text:'图',presentation:{kind:'attachment',name:'项目图',imageKey:'key-1'}},
 {id:'a',turnId:'turn1',role:'assistant',text:'**已完成** [查看说明](https://example.org)'}
];
const steer = [
 {id:'first',turnId:'native',sourceMessageId:'first',role:'user',text:'原始问题',at:'2026-05-02T10:00:00Z'},
 ...[1,2,3,4].map(i=>({id:'media'+i,turnId:'native',role:'tool',text:'图'+i,presentation:{kind:'attachment',imageKey:'k'+i,name:'图'+i}})),
 {id:'a1',turnId:'native',role:'assistant',text:'第一段回复',at:'2026-05-02T10:17:14Z',phase:'final_answer'},
 {id:'s1',turnId:'native',sourceMessageId:'s1',role:'user',text:'补充第一条'},
 {id:'s1-image',turnId:'native',sourceMessageId:'s1',role:'user',text:'上传图',presentation:{kind:'attachment',imageKey:'upload',name:'上传图'}},
 {id:'s2',turnId:'native',sourceMessageId:'s2',role:'user',text:'补充第二条'},
 {id:'a2',turnId:'native',role:'assistant',text:'最后回复',phase:'final_answer'}
];
function Host() {
  const [dock,setDock]=useState(false);
  const running=[{id:'run',turnId:'current',role:'tool',text:'',presentation:{kind:'tool',name:'reading',status:'running'}},{id:'progress',turnId:'current',role:'assistant',phase:'commentary',text:'仍在处理'}];
  return createElement(Fragment,null,
    createElement(MessageFlow,{sessionId:'team-session',agent:'codex',className:'host-transcript',messages,turns:[{id:'turn1',status:'completed',durationMs:61000}],renderers,client}),
    createElement('button',{onClick:()=>setDock(!dock)},'切换宿主计时器'),
    createElement(MessageFlow,{sessionId:'steering',className:'host-steer',messages:steer,client}),
    createElement(MessageFlow,{sessionId:'live-session',className:'host-live',messages:running,active:true,hideClock:dock,turns:[{id:'current',status:'running',startedAt:'2026-05-02T10:00:00Z'}]}));
}
createRoot(document.getElementById('root')).render(createElement(Host));
`;
test(
  'an independent React host embeds the exported preset, custom slots and a cancellable image loader',
  { timeout: 45_000 },
  async () => {
    const assetsDirectory = fileURLToPath(new URL('../packages/react', import.meta.url));
    const bundle = await build({
      stdin: { contents: source, sourcefile: 'host.ts', resolveDir: assetsDirectory, loader: 'ts' },
      outdir: 'out',
      entryNames: 'host',
      chunkNames: 'chunk-[hash]',
      splitting: true,
      format: 'esm',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      minify: true,
      write: false,
      bundle: true,
    });
    const assets = new Map(bundle.outputFiles.map((f) => ['/' + basename(f.path), f.contents]));
    const html = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/host.css">
  <style>:root{--ink:magenta;--muted:lime;--line:gold} .host-transcript{--pier-user-fill:rgb(203,223,231);--pier-link:rgb(36,76,113)}</style>
  </head><body><div id="root"></div><aside id="outside" class="markdown"><pre>outer host code</pre></aside><script type="module" src="/host.js"></script></body></html>`;
    const server = createServer((req, res) => {
      if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(html);
        return;
      }
      const file = assets.get(req.url ?? '');
      if (!file) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', req.url?.endsWith('.css') ? 'text/css' : 'text/javascript');
      res.end(file);
    });
    let browser;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        headless: true,
      });
      const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
      page.setDefaultTimeout(8000);
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(err.message));
      await page.goto('http://127.0.0.1:' + address.port);
      const flow = page.locator('.host-transcript[data-pier-ui]');
      await flow.getByLabel('team-session · codex').getByText('展示图表').waitFor();
      assert.equal(
        await flow
          .getByRole('link', { name: '查看说明' })
          .evaluate((el) => getComputedStyle(el).color),
        'rgb(36, 76, 113)',
      );
      assert.equal(
        await flow
          .locator('.flow-user-bubble')
          .evaluate((el) => getComputedStyle(el).backgroundColor),
        'rgb(203, 223, 231)',
      );
      assert.equal(
        await page.locator('#outside pre').evaluate((el) => getComputedStyle(el).paddingTop),
        '0px',
      );
      await flow.getByRole('button', { name: '已工作 1m 1s' }).click();
      await flow.getByText('宿主的工具组件 · 构建报告').waitFor();
      const live = page.locator('.host-live');
      await live.locator('.flow-work-clock').waitFor();
      await page.getByRole('button', { name: '切换宿主计时器' }).click();
      await live.locator('.flow-work-clock').waitFor({ state: 'detached' });
      await live.getByRole('button', { name: /正在工作.*已执行 1 步/ }).click();
      assert.equal(await live.getByText('仍在处理', { exact: true }).count(), 2);
      const media = flow.getByLabel('宿主图片 1');
      await media.getByRole('img', { name: '项目图' }).waitFor();
      await media.getByRole('button', { name: '查看 项目图' }).click();
      const dialog = page.getByRole('dialog', { name: '图片预览' });
      await dialog.getByRole('img', { name: '项目图' }).waitFor();
      assert.ok(
        await dialog.evaluate((el) => el.matches(':modal') && !!el.closest('[data-pier-ui]')),
      );
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      const steering = page.locator('.host-steer');
      const segments = steering.locator('.flow-exchange');
      assert.equal(await segments.count(), 3);
      const first = segments.nth(0),
        second = segments.nth(1),
        third = segments.nth(2);
      await first.getByRole('button', { name: '已工作 17m 14s', exact: true }).waitFor();
      await second.getByText('补充第一条', { exact: true }).waitFor();
      await third.getByText('补充第二条', { exact: true }).waitFor();
      assert.equal(
        await second.locator('.flow-user').getByRole('button', { name: '查看 上传图' }).count(),
        1,
      );
      assert.equal(await third.getByTestId('turn-images').count(), 0);
      assert.equal(
        await first
          .locator('.turn-image-strip > button')
          .first()
          .evaluate((el) => Math.round(el.getBoundingClientRect().width)),
        61,
      );
      assert.equal(
        await second
          .locator('.turn-image-strip > button')
          .evaluate((el) => Math.round(el.getBoundingClientRect().width)),
        88,
      );
      assert.ok(
        await second
          .locator('.flow-user-bubble')
          .evaluate(
            (el) =>
              Math.abs(
                el.getBoundingClientRect().right -
                  el.closest('.flow-exchange')!.getBoundingClientRect().right,
              ) <= 1,
          ),
      );
      const end = await first
        .locator('.entry-assistant')
        .evaluate((el) => el.getBoundingClientRect().bottom);
      const next = await second
        .locator('.flow-user-bubble')
        .evaluate((el) => el.getBoundingClientRect().top);
      assert.ok(next - end >= 43 && next - end <= 45, '44px between answer and next user bubble');
      const reads = await page.evaluate(() =>
        Reflect.get(window, 'reads').filter(
          (r: { sessionId: string }) => r.sessionId === 'team-session',
        ),
      );
      assert.deepEqual(
        reads,
        ['thumb', 'full'].map((size) => ({
          sessionId: 'team-session',
          imageKey: 'key-1',
          size,
          signal: true,
        })),
      );
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      if (server.listening)
        await new Promise<void>((resolve, reject) =>
          server.close((e) => (e ? reject(e) : resolve())),
        );
    }
  },
);

test(
  'React PierSessionEmbed auto-loads earlier history on upward scroll with zero-jump anchor, circuit-breaker retry, session reset, and short-viewport fallback',
  { timeout: 45_000 },
  async () => {
    const embedSource = `
import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PierSessionEmbed } from '@ai-pier/react';
import '@ai-pier/react/styles.css';

function makePage(prefix, from, to) {
  const messages = [];
  const turns = [];
  for (let i = from; i <= to; i++) {
    const turnId = prefix + '-t' + i;
    turns.push({ id: turnId, status: 'completed' });
    messages.push(
      { id: prefix + '-u' + i, turnId, role: 'user', text: prefix + ' Question #' + i + ' with enough copy to fill multiple lines cleanly.' },
      { id: prefix + '-a' + i, turnId, role: 'assistant', phase: 'final_answer', text: prefix + ' Answer #' + i + '\\n\\nLine one of detailed verification content.\\nLine two confirming scroll anchor stability.' }
    );
  }
  return { messages, turns };
}

const pages = {
  'session-a': {
    head: { ...makePage('RA', 17, 24), history: { before: 'a-p2' } },
    'a-p2': { ...makePage('RA', 9, 16), history: { before: 'a-p1' } },
    'a-p1': { ...makePage('RA', 1, 8), history: {} },
  },
  'session-b': {
    head: { ...makePage('RB', 9, 16), history: { before: 'b-p1' } },
    'b-p1': { ...makePage('RB', 1, 8), history: {} },
  },
  'session-short': {
    head: { ...makePage('RS', 2, 2), history: { before: 's-p1' } },
    's-p1': { ...makePage('RS', 1, 1), history: {} },
  },
};

window.__historyCalls = [];
window.__failOnceBefore = 'a-p1';

const client = {
  async read(id) {
    const entry = pages[id].head;
    return {
      session: { id, nativeId: id, agent: 'codex', cwd: '/repo', title: 'Embed ' + id, updatedAt: '2026-12-16T00:00:00Z', activity: { state: 'idle' } },
      access: { mode: 'read-only', reason: 'test fixture' },
      acceptsImages: false,
      messages: entry.messages,
      turns: entry.turns,
      history: entry.history,
    };
  },
  async readHistory(id, opts) {
    window.__historyCalls.push({ id, before: opts.before });
    await new Promise((r) => setTimeout(r, 40));
    if (window.__failOnceBefore === opts.before) {
      window.__failOnceBefore = '';
      throw new Error('Embed history fetch failed');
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

function App() {
  const [sid, setSid] = useState('session-a');
  return createElement('div', { style: { maxWidth: '720px', margin: '16px auto' } },
    createElement('div', { style: { display: 'flex', gap: '8px', marginBottom: '8px' } },
      createElement('button', { type: 'button', onClick: () => setSid('session-a') }, 'Switch A'),
      createElement('button', { type: 'button', onClick: () => setSid('session-b') }, 'Switch B'),
      createElement('button', { type: 'button', onClick: () => setSid('session-short') }, 'Switch Short'),
    ),
    createElement(PierSessionEmbed, { client, sessionId: sid, mode: 'read-only', locale: 'en' }),
  );
}
createRoot(document.getElementById('root')).render(createElement(App));
`;
    const assetsDirectory = fileURLToPath(new URL('../packages/react', import.meta.url));
    const bundle = await build({
      stdin: {
        contents: embedSource,
        sourcefile: 'embed-host.ts',
        resolveDir: assetsDirectory,
        loader: 'ts',
      },
      outdir: 'out',
      entryNames: 'embed-host',
      chunkNames: 'chunk-[hash]',
      splitting: true,
      format: 'esm',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      minify: true,
      write: false,
      bundle: true,
    });
    const assets = new Map(bundle.outputFiles.map((f) => ['/' + basename(f.path), f.contents]));
    const html =
      '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/embed-host.css"></head><body><div id="root"></div><script type="module" src="/embed-host.js"></script></body></html>';
    const server = createServer((req, res) => {
      if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(html);
        return;
      }
      const file = assets.get(req.url ?? '');
      if (!file) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', req.url?.endsWith('.css') ? 'text/css' : 'text/javascript');
      res.end(file);
    });
    let browser;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        headless: true,
      });
      const page = await browser.newPage({ viewport: { width: 900, height: 820 } });
      page.setDefaultTimeout(8000);
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(err.message));
      await page.goto('http://127.0.0.1:' + address.port);

      const body = page.getByTestId('pier-embed-body');
      await body.getByText('RA Answer #24', { exact: false }).waitFor();
      await page.waitForTimeout(200);

      // 1) Starts at bottom with 0 false readHistory calls.
      const distBottom = await body.evaluate(
        (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
      );
      assert.ok(distBottom < 32, `expected embed at bottom, got distBottom=${distBottom}`);
      assert.equal(await page.evaluate(() => Reflect.get(window, '__historyCalls').length), 0);

      // 2) Scroll up to <= 240px -> auto-loads page 2 without clicking and preserves anchor.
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
      await body.getByText('RA Question #9', { exact: false }).waitFor();
      await page.waitForTimeout(180);
      assert.deepEqual(await page.evaluate(() => Reflect.get(window, '__historyCalls')), [
        { id: 'session-a', before: 'a-p2' },
      ]);
      const anchorAfter = await body.evaluate((el, id) => {
        const edge = el.getBoundingClientRect().top;
        const node = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
        return node ? node.getBoundingClientRect().top - edge : null;
      }, anchorBefore.id);
      assert.ok(anchorAfter !== null);
      assert.ok(
        Math.abs(anchorAfter - anchorBefore.offset) <= 2,
        `expected zero-jump anchor in React SessionEmbed, before=${anchorBefore.offset}, after=${anchorAfter}`,
      );

      // 3) Next upward scroll hits simulated failure -> pauses auto-load and shows Retry button.
      await body.evaluate((el) => {
        el.scrollTop = 120;
      });
      await page.getByTestId('pier-embed-history-retry').waitFor();
      await page.getByRole('alert').filter({ hasText: 'Embed history fetch failed' }).waitFor();
      assert.equal(await page.evaluate(() => Reflect.get(window, '__historyCalls').length), 2);
      // Scrolling near top while paused must not loop.
      await body.evaluate((el) => {
        el.scrollTop = 180;
      });
      await body.evaluate((el) => {
        el.scrollTop = 40;
      });
      await page.waitForTimeout(180);
      assert.equal(await page.evaluate(() => Reflect.get(window, '__historyCalls').length), 2);
      // Retry recovers and finishes history.
      await page.getByTestId('pier-embed-history-retry').click();
      await body.getByText('RA Question #1 with', { exact: false }).waitFor();
      await page.getByTestId('pier-embed-history').waitFor({ state: 'detached' });
      assert.equal(await page.evaluate(() => Reflect.get(window, '__historyCalls').length), 3);

      // 4) Switch to Session B while A is at scrollTop=0 -> Session B starts at bottom with 0 false calls.
      await body.evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.getByRole('button', { name: 'Switch B' }).click();
      await body.getByText('RB Answer #16', { exact: false }).waitFor();
      await page.waitForTimeout(200);
      assert.equal(await page.evaluate(() => Reflect.get(window, '__historyCalls').length), 3);
      const bDist = await body.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
      assert.ok(bDist < 32, 'Session B must start at bottom after session switch');

      // 5) Short non-scrollable viewport shows fallback Load earlier button.
      await page.getByRole('button', { name: 'Switch Short' }).click();
      await body.getByText('RS Answer #2', { exact: false }).waitFor();
      await page.waitForTimeout(180);
      assert.equal(await page.evaluate(() => Reflect.get(window, '__historyCalls').length), 3);
      const trigger = page.getByTestId('pier-embed-history-trigger');
      await trigger.waitFor();
      assert.equal(
        await page.getByTestId('pier-embed-history').getAttribute('data-state'),
        'manual',
      );
      assert.equal(await trigger.innerText(), 'Load earlier messages');
      await trigger.click();
      await body.getByText('RS Question #1 with', { exact: false }).waitFor();
      assert.equal(await page.evaluate(() => Reflect.get(window, '__historyCalls').length), 4);

      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      if (server.listening)
        await new Promise<void>((resolve, reject) =>
          server.close((e) => (e ? reject(e) : resolve())),
        );
    }
  },
);

test(
  'React MessageFlow renders same-turnId multi-round final_answer wakeups as independent top-level exchanges without mis-splitting commentary or shared-sourceMessageId blocks',
  { timeout: 45_000 },
  async () => {
    const multiAnswerSource = `
import { createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { MessageFlow } from '@ai-pier/react';
import '@ai-pier/react/styles.css';

const iso = (s) => new Date(Date.UTC(2026, 4, 2, 10) + s * 1000).toISOString();

const wakeupCompleted = [
  { id: 'w-u', turnId: 'wake-1', sourceMessageId: 'step-0', role: 'user', text: '启动 3 个后台子任务并汇报结果', at: iso(0) },
  { id: 'w-t1', turnId: 'wake-1', role: 'tool', text: 'spawn-worker', at: iso(2), completedAt: iso(28), presentation: { kind: 'tool', name: 'spawn-worker', status: 'completed' } },
  { id: 'w-a1', turnId: 'wake-1', sourceMessageId: 'step-2', role: 'assistant', phase: 'final_answer', text: '第一轮正式回复：已派发后台任务', at: iso(31) },
  { id: 'w-t2', turnId: 'wake-1', role: 'tool', text: 'collect-batch', at: iso(90), completedAt: iso(148), presentation: { kind: 'tool', name: 'collect-batch', status: 'completed' } },
  { id: 'w-a2', turnId: 'wake-1', sourceMessageId: 'step-4', role: 'assistant', phase: 'final_answer', text: '第二轮正式回复：子任务结果已汇总', at: iso(150) },
  { id: 'w-t3', turnId: 'wake-1', role: 'tool', text: 'verify-all', at: iso(200), completedAt: iso(228), presentation: { kind: 'tool', name: 'verify-all', status: 'completed' } },
  { id: 'w-a3', turnId: 'wake-1', sourceMessageId: 'step-6', role: 'assistant', phase: 'final_answer', text: '第三轮正式回复：全量验收通过', at: iso(230) },
];

const wakeupRunning = [
  { id: 'r-u', turnId: 'wake-live', sourceMessageId: 'step-0', role: 'user', text: '后台监控任务', at: iso(0) },
  { id: 'r-t1', turnId: 'wake-live', role: 'tool', text: 'start-job', at: iso(1), completedAt: iso(18), presentation: { kind: 'tool', name: 'start-job', status: 'completed' } },
  { id: 'r-a1', turnId: 'wake-live', sourceMessageId: 'step-2', role: 'assistant', phase: 'final_answer', text: '首轮正式汇报：任务已启动', at: iso(20) },
  { id: 'r-t2', turnId: 'wake-live', role: 'tool', text: 'inspect-callback', at: iso(80), presentation: { kind: 'tool', name: 'inspect-callback', status: 'running' } },
];

const singleRoundCommentary = [
  { id: 's-u', turnId: 'single-1', role: 'user', text: '检查构建状态', at: iso(0) },
  { id: 's-c1', turnId: 'single-1', role: 'assistant', phase: 'commentary', text: '中间旁白：先检查依赖', at: iso(2) },
  { id: 's-t1', turnId: 'single-1', role: 'tool', text: 'check-deps', at: iso(3), completedAt: iso(7), presentation: { kind: 'tool', name: 'check-deps', status: 'completed' } },
  { id: 's-c2', turnId: 'single-1', role: 'assistant', text: '无 phase 旁白：继续跑单测', at: iso(8) },
  { id: 's-t2', turnId: 'single-1', role: 'tool', text: 'run-tests', at: iso(9), completedAt: iso(14), presentation: { kind: 'tool', name: 'run-tests', status: 'completed' } },
  { id: 's-a1', turnId: 'single-1', sourceMessageId: 'single-ans', role: 'assistant', phase: 'final_answer', text: '单轮最终结论：全部通过', at: iso(15) },
];

const sharedSourceBlocks = [
  { id: 'v-u', turnId: 'viz-1', role: 'user', text: '输出报表' },
  { id: 'v-text', turnId: 'viz-1', sourceMessageId: 'shared-1', role: 'assistant', phase: 'final_answer', text: '共享源消息正文结论' },
  { id: 'v-viz', turnId: 'viz-1', sourceMessageId: 'shared-1', role: 'assistant', phase: 'final_answer', text: '', presentation: { kind: 'visualization', htmlKey: 'k-report', mode: 'regular', title: '共享源消息图表' } },
  { id: 'v-card', turnId: 'viz-1', role: 'assistant', text: '', presentation: { kind: 'card', card: { type: 'pier.demo', version: 1, summary: '附加卡片摘要', data: {} } } },
];

const directAnswers = [
  { id: 'd-u', turnId: 'direct-1', role: 'user', text: '分段通知' },
  { id: 'd-a1', turnId: 'direct-1', sourceMessageId: 'dm-1', role: 'assistant', phase: 'final_answer', text: '无工具第一段回复' },
  { id: 'd-a2', turnId: 'direct-1', sourceMessageId: 'dm-2', role: 'assistant', phase: 'final_answer', text: '无工具第二段回复' },
];

createRoot(document.getElementById('root')).render(
  createElement(Fragment, null,
    createElement(MessageFlow, {
      sessionId: 'multi-completed',
      className: 'host-multi-completed',
      messages: wakeupCompleted,
      turns: [{ id: 'wake-1', status: 'completed', durationMs: 230000 }],
    }),
    createElement(MessageFlow, {
      sessionId: 'multi-running',
      className: 'host-multi-running',
      messages: wakeupRunning,
      active: true,
      turns: [{ id: 'wake-live', status: 'running', startedAt: iso(0) }],
    }),
    createElement(MessageFlow, {
      sessionId: 'single-commentary',
      className: 'host-single-commentary',
      messages: singleRoundCommentary,
      turns: [{ id: 'single-1', status: 'completed', durationMs: 15000 }],
    }),
    createElement(MessageFlow, {
      sessionId: 'shared-viz',
      className: 'host-shared-viz',
      messages: sharedSourceBlocks,
      turns: [{ id: 'viz-1', status: 'completed' }],
    }),
    createElement(MessageFlow, {
      sessionId: 'direct-answers',
      className: 'host-direct-answers',
      messages: directAnswers,
      turns: [{ id: 'direct-1', status: 'completed' }],
    }),
  ),
);
`;
    const assetsDirectory = fileURLToPath(new URL('../packages/react', import.meta.url));
    const bundle = await build({
      stdin: {
        contents: multiAnswerSource,
        sourcefile: 'multi-answer-host.ts',
        resolveDir: assetsDirectory,
        loader: 'ts',
      },
      outdir: 'out',
      entryNames: 'multi-answer-host',
      chunkNames: 'chunk-[hash]',
      splitting: true,
      format: 'esm',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      minify: true,
      write: false,
      bundle: true,
    });
    const assets = new Map(bundle.outputFiles.map((f) => ['/' + basename(f.path), f.contents]));
    const html =
      '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/multi-answer-host.css"></head><body><div id="root"></div><script type="module" src="/multi-answer-host.js"></script></body></html>';
    const server = createServer((req, res) => {
      if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(html);
        return;
      }
      const file = assets.get(req.url ?? '');
      if (!file) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', req.url?.endsWith('.css') ? 'text/css' : 'text/javascript');
      res.end(file);
    });
    let browser;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        headless: true,
      });
      const page = await browser.newPage({ viewport: { width: 900, height: 820 } });
      page.setDefaultTimeout(8000);
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(err.message));
      await page.goto('http://127.0.0.1:' + address.port);

      // (a) 3-round background wakeup renders 3 independent exchanges with all 3 replies visible at top-level.
      const completed = page.locator('.host-multi-completed');
      const completedExchanges = completed.locator('.flow-exchange');
      assert.equal(await completedExchanges.count(), 3);
      await completedExchanges.nth(0).getByText('第一轮正式回复：已派发后台任务').waitFor();
      await completedExchanges.nth(1).getByText('第二轮正式回复：子任务结果已汇总').waitFor();
      await completedExchanges.nth(2).getByText('第三轮正式回复：全量验收通过').waitFor();
      await completedExchanges
        .nth(0)
        .getByRole('button', { name: '已工作 31s', exact: true })
        .waitFor();
      await completedExchanges
        .nth(1)
        .getByRole('button', { name: '已工作 1m', exact: true })
        .waitFor();
      await completedExchanges
        .nth(2)
        .getByRole('button', { name: '已工作 30s', exact: true })
        .waitFor();
      // Expanding round 2 reveals only round 2's tool.
      await completedExchanges
        .nth(1)
        .getByRole('button', { name: '已工作 1m', exact: true })
        .click();
      await completedExchanges.nth(1).getByText('collect-batch').waitFor();
      assert.equal(await completedExchanges.nth(1).getByText('spawn-worker').count(), 0);

      // (b) Running round 2 keeps round 1's final_answer visible on top while only round 2 is live.
      const running = page.locator('.host-multi-running');
      const runningExchanges = running.locator('.flow-exchange');
      assert.equal(await runningExchanges.count(), 2);
      await runningExchanges.nth(0).getByText('首轮正式汇报：任务已启动').waitFor();
      await runningExchanges
        .nth(0)
        .getByRole('button', { name: '已工作 20s', exact: true })
        .waitFor();
      await runningExchanges
        .nth(1)
        .getByRole('button', { name: /正在工作.*已执行 1 步/ })
        .waitFor();
      assert.equal(await runningExchanges.nth(0).locator('.flow-work-spinner').count(), 0);
      assert.equal(await runningExchanges.nth(1).locator('.flow-work-spinner').count(), 1);

      // (c) Single round with commentary + tools + 1 final_answer stays 1 exchange with commentary folded.
      const single = page.locator('.host-single-commentary');
      assert.equal(await single.locator('.flow-exchange').count(), 1);
      await single.getByText('单轮最终结论：全部通过').waitFor();
      assert.equal(await single.getByText('中间旁白：先检查依赖').count(), 0);
      assert.equal(await single.getByText('无 phase 旁白：继续跑单测').count(), 0);
      await single.getByRole('button', { name: '已工作 15s', exact: true }).click();
      await single.getByText('中间旁白：先检查依赖').waitFor();
      await single.getByText('无 phase 旁白：继续跑单测').waitFor();

      // (d) Shared sourceMessageId text + visualization + card stay in 1 exchange.
      const shared = page.locator('.host-shared-viz');
      assert.equal(await shared.locator('.flow-exchange').count(), 1);
      await shared.getByText('共享源消息正文结论').waitFor();
      await shared.getByText('共享源消息图表').waitFor();
      await shared.getByText('附加卡片摘要').waitFor();

      // (e) Stepless/timeless split final_answers do not render empty "工作过程" buttons.
      const direct = page.locator('.host-direct-answers');
      assert.equal(await direct.locator('.flow-exchange').count(), 2);
      await direct.getByText('无工具第一段回复').waitFor();
      await direct.getByText('无工具第二段回复').waitFor();
      assert.equal(await direct.getByTestId('work-group').count(), 0);

      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      if (server.listening)
        await new Promise<void>((resolve, reject) =>
          server.close((e) => (e ? reject(e) : resolve())),
        );
    }
  },
);

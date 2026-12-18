import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const source = `
import {createElement,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {MessageFlow} from '@ai-pier/react';
import '@ai-pier/react/styles.css';
const tool=(id,name,actionKind)=>({id,turnId:'native',role:'tool',text:'',presentation:{kind:'tool',name,status:'completed',actionKind,command:actionKind?{text:'printf sample'}:undefined}});
const reply=(id,text,phase='commentary')=>({id,turnId:'native',role:'assistant',phase,text});
const start=[{id:'input',turnId:'native',role:'user',text:'Check the sample report'},reply('intro','Checking.'),tool('first','catalog.lookup'),
reply('report','## Stage report\\nThe catalog has two matching entries.'),tool('mcp1','catalog.lookup'),tool('mcp2','catalog.lookup'),
...Array.from({length:10},(_,i)=>tool('shell'+i,'shell','command')),
reply('summary','Validation completed. The sample report is ready.'),tool('last','catalog.verify')];
function Host(){
 const [messages,setMessages]=useState(start),[status,setStatus]=useState('running');
 return createElement('main',null,
 createElement('button',{onClick:()=>setMessages([...start,tool('added','catalog.latest'),reply('new','Additional check completed.')])},'Append update'),
 ...['completed','interrupted','incomplete'].map(s=>createElement('button',{key:s,onClick:()=>setStatus(s)},s)),
 createElement('button',{onClick:()=>setMessages([...start,reply('final','Final report.','final_answer')])},'Append final'),
 createElement(MessageFlow,{sessionId:'sample',agent:'codex',messages,active:true,turns:[{id:'native',status}]}));
}
createRoot(document.getElementById('root')).render(createElement(Host));
`;

test(
  'public replies stay outside collapsed work in native order on light/dark desktop and 390px screens',
  { timeout: 60_000 },
  async () => {
    const bundle = await build({
      stdin: {
        contents: source,
        sourcefile: 'visibility.ts',
        resolveDir: fileURLToPath(new URL('../packages/react', import.meta.url)),
        loader: 'ts',
      },
      outdir: 'out',
      entryNames: 'visibility',
      format: 'esm',
      jsx: 'automatic',
      bundle: true,
      define: { 'process.env.NODE_ENV': '"production"' },
      write: false,
    });
    const assets = new Map(bundle.outputFiles.map((f) => ['/' + basename(f.path), f.contents]));
    const server = createServer((req, res) => {
      if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html');
        res.end(
          '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/visibility.css"><style>body{margin:0}main{max-width:850px;margin:auto;padding:12px;box-sizing:border-box}</style></head><body><div id="root"></div><script type="module" src="/visibility.js"></script></body></html>',
        );
      } else {
        const body = assets.get(req.url ?? '');
        if (!body) {
          res.writeHead(404).end();
          return;
        }
        res.setHeader('Content-Type', req.url?.endsWith('.css') ? 'text/css' : 'text/javascript');
        res.end(body);
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    try {
      // One browser and one page at a time: never fan out UI test workers.
      for (const colorScheme of ['light', 'dark'] as const)
        for (const width of [1000, 390]) {
          const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme });
          page.setDefaultTimeout(8000);
          const errors: string[] = [];
          page.on('pageerror', (error) => errors.push(error.message));
          await page.goto('http://127.0.0.1:' + address.port);
          await page
            .locator('html')
            .evaluate((el, theme) => el.setAttribute('data-pier-theme', theme), colorScheme);
          const flow = page.locator('[data-pier-transcript]');
          await flow.getByText('The catalog has two matching entries.', { exact: true }).waitFor();
          const expectPublic = async () => {
            for (const id of ['intro', 'report', 'summary']) {
              const message = flow.locator('[data-message-id="' + id + '"]');
              assert.equal(await message.count(), 1);
              assert.equal(await message.isVisible(), true);
              assert.equal(await message.evaluate((el) => !!el.closest('.flow-work')), false);
            }
          };
          await expectPublic();
          assert.deepEqual(
            await flow
              .locator('.entry-assistant')
              .evaluateAll((els) => els.map((el) => el.getAttribute('data-message-id'))),
            ['intro', 'report', 'summary'],
          );
          const work = flow.getByTestId('work-group');
          assert.equal(await work.count(), 3);
          assert.equal(await work.locator('.flow-work-toggle[aria-expanded="false"]').count(), 3);
          assert.equal(await flow.locator('.flow-work-spinner').count(), 1);
          await work.nth(1).locator('.flow-work-toggle').click();
          await flow.getByText('catalog.lookup 2 次 · 运行 10 条命令', { exact: true }).waitFor();
          assert.equal(await work.nth(1).getByTestId('message').count(), 12);
          await expectPublic();
          await page.getByRole('button', { name: 'Append update', exact: true }).click();
          await flow.getByText('Additional check completed.', { exact: true }).waitFor();
          assert.equal(
            await work.nth(1).locator('.flow-work-toggle').getAttribute('aria-expanded'),
            'true',
          );
          await expectPublic();
          for (const status of ['completed', 'interrupted', 'incomplete']) {
            await page.getByRole('button', { name: status, exact: true }).click();
            await expectPublic();
            assert.equal(await flow.locator('.flow-work-spinner').count(), 0);
          }
          await page.getByRole('button', { name: 'Append final', exact: true }).click();
          await flow.getByText('Final report.', { exact: true }).waitFor();
          await expectPublic();
          assert.equal(await flow.locator('.flow-work .entry-assistant').count(), 0);
          assert.ok(
            await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
          );
          assert.deepEqual(errors, []);
          await page.close();
        }
    } finally {
      await browser.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);

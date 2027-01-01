import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';
import { peerFixture } from './peer-fixture.ts';

async function bundle(framework: 'react' | 'vue') {
  const component =
    framework === 'react'
      ? `
   import {createElement} from 'react';
   import {createRoot} from 'react-dom/client';
   createRoot(document.querySelector('main')).render(createElement(MessageFlow,props));`
      : `import {createApp,h} from 'vue';
   createApp({render:()=>h(MessageFlow,props)}).mount('main');`;
  const output = await build({
    stdin: {
      resolveDir: resolve('packages', framework),
      contents: `
     import { MessageFlow } from '@ai-pier/${framework}';
     import '@ai-pier/${framework}/styles.css';
     const props={
       sessionId:'target',messages:window.messages,
       onPreviewSession:(id)=>document.querySelector('output').textContent=id,
       onOpenMention:({sessionId})=>document.querySelector('output').textContent='mention:'+sessionId,
     };
     ${component}
   `,
    },
    alias: {
      ['@ai-pier/' + framework + '/styles.css']: resolve(
        framework === 'react' ? 'packages/react/src/flow.css' : 'packages/vue/styles.css',
      ),
      ['@ai-pier/' + framework]: resolve('packages', framework, 'src/index.ts'),
    },
    jsx: 'automatic',
    minify: true,
    bundle: true,
    write: false,
    outdir: 'dist/peer-host',
    define: {
      'process.env.NODE_ENV': '"production"',
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    },
  });
  return {
    css: output.outputFiles.find((f) => f.path.endsWith('.css'))!.text,
    js: output.outputFiles.find((f) => f.path.endsWith('.js'))!.text,
  };
}
const title = '项目主控 & Review ' + 'LongTitle'.repeat(14);
async function checkBubble(page: Page, source: string, ref: string) {
  const badge = page.getByTestId('message-peer');
  await badge.waitFor();
  assert.equal(await badge.getAttribute('data-session-id'), source);
  assert.equal(await badge.getAttribute('data-reply-mode'), 'send-back');
  assert.equal(await badge.locator('bdi').textContent(), title);
  assert.match(await badge.innerText(), /需回传|Reply requested/);
  const mention = page.getByTestId('message-mention');
  assert.equal(await mention.getAttribute('data-session-id'), ref);
  assert.equal(await mention.innerText(), '@Reference');
  assert.equal(await page.locator('.flow-user-words').textContent(), '请核对 @Reference');
  assert.doesNotMatch(
    (await page.locator('body').textContent()) ?? '',
    /pier-(peer-message|mentions)|replyMode=|session_send/,
  );
  const metrics = await page.locator('.flow-user-bubble').evaluate((el) => {
    const badge = el.querySelector<HTMLElement>('.flow-peer')!;
    const rect = badge.getBoundingClientRect();
    const bubble = el.getBoundingClientRect();
    const parent = el.closest('[data-pier-transcript]')!.getBoundingClientRect();
    return {
      fits:
        rect.left >= bubble.left - 1 &&
        rect.right <= bubble.right + 1 &&
        bubble.left >= parent.left - 1 &&
        bubble.right <= parent.right + 1 &&
        bubble.right <= innerWidth + 1 &&
        bubble.left >= -1,
      overflow: Math.max(
        badge.scrollWidth - badge.clientWidth,
        el.scrollWidth - el.clientWidth,
        document.documentElement.scrollWidth - innerWidth,
      ),
      color: getComputedStyle(badge).color,
      fill: getComputedStyle(el).backgroundColor,
    };
  });
  assert.ok(metrics.fits, JSON.stringify(metrics));
  assert.ok(metrics.overflow <= 1, JSON.stringify(metrics));
  assert.notEqual(metrics.color, metrics.fill);
  return metrics;
}

test(
  'Chromium shows clean, navigable peer and mention chips in Web, React and Vue at both widths and themes',
  { timeout: 120000 },
  async (t) => {
    const f = await peerFixture(t, true);
    await f.client.renameSession(f.source, title);
    await f.client.send(f.target, '请核对 @Reference', randomUUID(), {
      actor: 'agent',
      fromSessionId: f.source,
      replyMode: 'send-back',
      mentions: [{ sessionId: f.ref }],
    });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    try {
      for (const host of ['web', 'react', 'vue'] as const) {
        const assets = host === 'web' ? undefined : await bundle(host);
        for (const width of [1280, 390]) {
          const colors = new Set<string>();
          for (const theme of ['light', 'dark'] as const) {
            const page = await browser.newPage({
              viewport: { width, height: 844 },
              colorScheme: theme,
            });
            page.setDefaultTimeout(8000);
            const errors: string[] = [];
            page.on('pageerror', (error) => errors.push(error.message));
            try {
              if (assets) {
                await page.setContent(
                  `<!doctype html><html lang="zh" data-pier-theme="${theme}"><head><meta charset="utf-8"></head><body><main></main><output></output></body></html>`,
                );
                await page.addStyleTag({
                  content:
                    assets.css +
                    `
             [data-pier-theme=dark]{background:#12151a;--pier-text:#eef2fb;--pier-user-fill:#233550;--link-color:#a9ceff}`,
                });
                await page.evaluate((json) => {
                  Object.assign(window, { messages: JSON.parse(json) });
                }, JSON.stringify(f.history.target));
                await page.addScriptTag({ content: assets.js });
              } else {
                await page.addInitScript(
                  (value) => localStorage.setItem('ai-pier.theme', value),
                  theme,
                );
                await page.goto(
                  f.baseUrl +
                    '/#' +
                    new URLSearchParams({ token: f.hub.masterToken, session: f.target }),
                );
                await page.locator('html[data-theme=' + theme + ']').waitFor();
                await page.getByTestId('reply-input').waitFor();
                if (width === 1280) {
                  await page.getByRole('button', { name: '对话目录', exact: true }).click();
                } else {
                  await page.getByTestId('session-more-menu').click();
                  await page.getByTestId('thread-surface').waitFor();
                  await page
                    .getByTestId('thread-surface')
                    .getByRole('button', { name: /对话目录/ })
                    .click();
                }
                const outlineFirst = page.locator('.thread-outline button span').first();
                await outlineFirst.waitFor();
                assert.equal(await outlineFirst.textContent(), '请核对 @Reference');
                if (width === 1280) {
                  await page.keyboard.press('Escape');
                  await page
                    .getByTestId('conversation-navigator-drawer')
                    .waitFor({ state: 'hidden' });
                } else {
                  await page
                    .getByTestId('conversation-navigator-sheet')
                    .getByTestId('pier-sheet-close')
                    .click();
                  await page
                    .getByTestId('conversation-navigator-sheet')
                    .waitFor({ state: 'hidden' });
                }
              }
              const metrics = await checkBubble(page, f.source, f.ref);
              colors.add(metrics.fill);
              await page.getByTestId('message-peer').click();
              if (assets) {
                assert.equal(await page.locator('output').innerText(), f.source);
                await page.getByTestId('message-mention').click();
                assert.equal(await page.locator('output').innerText(), 'mention:' + f.ref);
              } else {
                const pane = page.getByTestId('pier-side-pane');
                await pane.getByText('Source preview content').waitFor();
              }
              assert.deepEqual(errors, []);
            } catch (error) {
              throw new Error(`${host} ${width}px ${theme} ${errors.join(' ')}`, { cause: error });
            } finally {
              await page.close();
            }
          }
          assert.equal(colors.size, 2, host + ' theme did not change the bubble');
        }
      }
    } finally {
      await browser.close();
    }
  },
);

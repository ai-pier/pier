import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierService } from '../packages/core/src/service.ts';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';

function boot(state: string) {
  const session: NativeSession = {
    nativeId: randomUUID(),
    cwd: state,
    title: '已发布的会话',
    updatedAt: '2026-05-01T00:00:00Z',
  };
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [session];
    },
    async lookup(id) {
      if (id !== session.nativeId) throw new Error('not found');
      return session;
    },
    async read() {
      return {
        session,
        access: { mode: 'read-only', reason: '测试历史' },
        messages: [{ id: 'body', role: 'assistant', text: '原会话正文' }],
      };
    },
    async send() {
      throw new Error('unexpected send');
    },
  };
  const journal = new SendJournal(state);
  const server = buildServer({
    journal,
    service: new PierService([{ adapter, source: state }], () => true),
    webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
  });
  return { journal, server };
}

test(
  'a background refresh 503 with a cached catalog shows a soft notice, not a blocking red banner',
  { timeout: 35000 },
  async () => {
    const state = await mkdtemp(join(tmpdir(), 'pier-catalog-banner-'));
    const { journal, server } = boot(state);
    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      browser = await chromium.launch({
        headless: true,
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(8000);
      await page.goto(url + '/?open=1#invite=' + journal.issueAccessLink());
      await page.getByTestId('session-row').filter({ hasText: '已发布的会话' }).waitFor();

      await page.route('**/api/sessions/refresh', (route) =>
        route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'catalog_unavailable', message: '会话目录尚未采集完成。' },
            requestId: 'req-banner-regression',
          }),
        }),
      );
      await page.getByRole('button', { name: '刷新', exact: true }).click();

      const notice = page.getByTestId('sidebar-notice');
      await notice.waitFor();
      assert.match(await notice.innerText(), /会话目录尚未采集完成/);
      assert.match(await notice.innerText(), /req-banner-regression/);
      assert.equal(await notice.getAttribute('role'), 'status');

      await page
        .locator('p[role="alert"].problem', { hasText: '会话目录尚未采集完成' })
        .waitFor({ state: 'detached' })
        .catch(() => {});
      assert.equal(
        await page.locator('p[role="alert"].problem').count(),
        0,
        'cached catalog must not render the site-wide red alert',
      );
      await page.getByTestId('session-row').filter({ hasText: '已发布的会话' }).waitFor();
    } finally {
      await browser?.close();
      await server.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);

test(
  'a first-load catalog 503 without any snapshot still shows the blocking red failure',
  { timeout: 35000 },
  async () => {
    const state = await mkdtemp(join(tmpdir(), 'pier-catalog-banner-empty-'));
    const { journal, server } = boot(state);
    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      browser = await chromium.launch({
        headless: true,
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(8000);
      await page.route('**/api/sessions**', (route) => {
        const requestUrl = new URL(route.request().url());
        if (requestUrl.pathname.endsWith('/sessions/refresh')) return route.continue();
        return route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'catalog_unavailable', message: '会话目录尚未采集完成。' },
            requestId: 'req-first-load',
          }),
        });
      });
      await page.goto(url + '/?open=1#invite=' + journal.issueAccessLink());
      const alert = page.getByRole('alert').filter({ hasText: '会话目录尚未采集完成' });
      await alert.waitFor();
      assert.match(await alert.innerText(), /req-first-load/);
      assert.equal(await page.getByTestId('sidebar-notice').count(), 0);
    } finally {
      await browser?.close();
      await server.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);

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
import { PierClient } from '../packages/sdk/src/index.ts';
import {
  PierError,
  type Adapter,
  type CatalogScan,
  type NativeChange,
  type NativeSession,
} from '../packages/core/src/index.ts';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test(
  'a restarted workspace opens the published directory while a native scan is held',
  { timeout: 35000 },
  async () => {
    const state = await mkdtemp(join(tmpdir(), 'pier-catalog-web-'));
    const original: NativeSession = {
      nativeId: randomUUID(),
      cwd: state,
      title: '已发布的会话',
      updatedAt: '2026-05-01T00:00:00Z',
    };
    const next: NativeSession = {
      ...original,
      nativeId: randomUUID(),
      title: '刷新发现的会话',
      updatedAt: '2026-05-02T00:00:00Z',
    };
    const scanStarted = gate(),
      scanBlocked = gate();
    let records = [original];
    const scans: Array<CatalogScan | undefined> = [];
    let holdNextScan = false;
    let changed: (hint: NativeChange) => void;
    const boot = async () => {
      const adapter: Adapter = {
        agent: 'codex',
        async observe(publish) {
          changed = publish;
          return () => {};
        },
        async list(_reportIssue, mode) {
          const captured = records.slice();
          scans.push(mode);
          if (holdNextScan) {
            holdNextScan = false;
            scanStarted.release();
            await scanBlocked.promise;
          }
          return captured;
        },
        async lookup(id) {
          const session = records.find(({ nativeId }) => nativeId === id);
          if (!session) throw new PierError('session_not_found', '会话不存在。', 404);
          return session;
        },
        async read(id) {
          const session = await this.lookup(id);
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
      const url = await server.listen({ host: '127.0.0.1', port: 0 });
      return { url, journal, server };
    };
    const initial = await boot();
    let workspace = initial;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      assert.equal(
        (await new PierClient({ baseUrl: initial.url, token: initial.journal.token }).list())
          .sessions.length,
        1,
      );
      assert.deepEqual(scans, ['reconcile']);
      await initial.server.close();
      holdNextScan = true;
      workspace = await boot();
      await scanStarted.promise;
      const pending = scans.length;
      assert.equal(scans.at(-1), 'indexed', 'a restart reuses the durable reconciliation time');
      browser = await chromium.launch({
        headless: true,
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      await page.goto(workspace.url + '/?open=1#invite=' + workspace.journal.issueAccessLink());
      await page.getByRole('searchbox', { name: '搜索会话' }).fill(original.title);
      await page.getByTestId('session-row').filter({ hasText: original.title }).click();
      await page.getByTestId('transcript').getByText('原会话正文', { exact: true }).waitFor();
      const unchangedCatalog = page.waitForResponse((response) => {
        const request = response.request();
        return (
          request.method() === 'GET' &&
          new URL(request.url()).pathname === '/api/sessions' &&
          response.status() === 304
        );
      });
      changed!({ nativeId: original.nativeId, scope: 'session' });
      const unchanged = await unchangedCatalog;
      assert.ok(unchanged.headers().etag);
      assert.equal(unchanged.request().headers()['if-none-match'], unchanged.headers().etag);
      await page.getByTestId('session-row').filter({ hasText: original.title }).waitFor();
      assert.equal(
        scans.length,
        pending,
        'browser startup must use the published directory without starting its own native scan',
      );

      records = [next];
      const requested = page.waitForRequest(
        (request) => request.method() === 'POST' && request.url().endsWith('/sessions/refresh'),
      );
      const published = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' && response.url().endsWith('/sessions/refresh'),
      );
      await page.getByRole('button', { name: '刷新', exact: true }).click();
      await requested;
      assert.equal(
        await page.getByRole('button', { name: '刷新中…', exact: true }).isDisabled(),
        true,
      );
      scanBlocked.release();
      const result = await published;
      assert.equal(result.status(), 200);
      assert.deepEqual(
        (await result.json()).sessions.map(({ title }: NativeSession) => title),
        [next.title],
      );
      await page.getByRole('searchbox', { name: '搜索会话' }).fill('');
      await page.getByTestId('session-row').filter({ hasText: next.title }).waitFor();
      assert.equal(
        await page.getByTestId('session-row').filter({ hasText: original.title }).count(),
        0,
      );
      assert.equal(
        scans[pending],
        'reconcile',
        'an explicit refresh is satisfied by reconciliation begun after the request',
      );
    } finally {
      scanBlocked.release();
      await browser?.close();
      await workspace.server.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);

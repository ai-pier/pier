import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierService } from '../packages/core/src/service.ts';

test(
  'Mac browser approval protects outside clients and remembers the approved local browser',
  { timeout: 30_000 },
  async () => {
    const state = await mkdtemp(join(tmpdir(), 'pier-approval-'));
    type Confirmation = { code: string; resolve(allowed: boolean): void };
    const prompts = new EventEmitter();
    let confirmation: Confirmation | undefined;
    const nextConfirmation = async () => (await once(prompts, 'confirm'))[0] as Confirmation;
    const localBrowserApproval = {
      available: () => true,
      confirm: (code: string, signal: AbortSignal) =>
        new Promise<boolean>((resolve, reject) => {
          confirmation = { code, resolve };
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          prompts.emit('confirm', confirmation);
        }),
    };
    const makeServer = () =>
      buildServer({
        service: new PierService(
          [
            {
              source: 'mac-fixture',
              adapter: {
                agent: 'codex',
                list: async () => [],
                lookup: async () => assert.fail('fixture has no sessions'),
                read: async () => assert.fail('fixture has no sessions'),
                send: async () => assert.fail('fixture has no sessions'),
              },
            },
          ],
          () => true,
        ),
        journal: new SendJournal(state),
        webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
        localBrowserApproval,
      });
    let app = makeServer();
    let browser;
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const port = Number(new URL(address).port);
      const request = (
        headers: Record<string, string> = {},
        path = '',
        body: object = { code: '123456' },
      ) =>
        fetch(address + '/api/access/local' + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify(body),
        });
      assert.equal((await fetch(address + '/api/sessions')).status, 401);
      assert.equal((await request()).status, 403);
      assert.equal(
        (await request({ origin: address, 'sec-fetch-site': 'cross-site' })).status,
        403,
      );
      assert.equal(
        (
          await request({
            host: 'outside.example',
            origin: 'http://outside.example',
            'sec-fetch-site': 'same-origin',
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await request(
            {
              origin: address,
              'sec-fetch-site': 'same-origin',
            },
            '/restore',
            { grant: 'A'.repeat(43) },
          )
        ).status,
        401,
      );
      assert.equal(confirmation, undefined);

      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        headless: true,
      });
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(address);
      const confirmButton = page.getByRole('button', { name: '在此 Mac 上确认' });
      const firstPrompt = nextConfirmation();
      await confirmButton.click();
      const declined = await firstPrompt;
      await page.getByText(/请在 Mac 弹窗中核对/).waitFor();
      const waiting = page.getByRole('button', { name: '等待在 Mac 上确认…' });
      assert.ok(await waiting.isDisabled());
      assert.equal(
        (await request({ origin: address, 'sec-fetch-site': 'same-origin' })).status,
        409,
      );
      assert.equal(await page.locator('.gate [role=status] strong').textContent(), declined.code);
      declined.resolve(false);
      await page.getByRole('alert').getByText('本次确认已取消或超时。').waitFor();
      assert.equal(await page.getByRole('searchbox', { name: '搜索会话' }).count(), 0);

      const secondPrompt = nextConfirmation();
      await confirmButton.click();
      const allowed = await secondPrompt;
      await page.getByText(/请在 Mac 弹窗中核对/).waitFor();
      assert.equal(
        (await request({ origin: address, 'sec-fetch-site': 'same-origin' })).status,
        409,
      );
      assert.notEqual(allowed, declined);
      assert.equal(await page.locator('.gate [role=status] strong').textContent(), allowed.code);
      allowed.resolve(true);
      await page.getByRole('searchbox', { name: '搜索会话' }).waitFor();
      assert.equal(page.url(), address + '/');
      const localStorageGrant = await page.evaluate(() =>
        localStorage.getItem('ai-pier.local-browser-grant'),
      );
      assert.equal(localStorageGrant, null);
      const refreshCookie = (await context.cookies(`${address}/api/access/session/refresh`)).find(
        (cookie) => cookie.name === 'pier_refresh',
      );
      assert.ok(refreshCookie && refreshCookie.httpOnly);
      const legacyGrantIssuer = new SendJournal(state);
      const legacyGrant = legacyGrantIssuer.issueBrowserGrant();
      legacyGrantIssuer.close();
      assert.equal(
        (
          await request(
            {
              host: 'outside.example',
              origin: 'http://outside.example',
              'sec-fetch-site': 'same-origin',
            },
            '/restore',
            { grant: legacyGrant },
          )
        ).status,
        403,
      );
      await page.close();

      await app.close();
      app = makeServer();
      await app.listen({ host: '127.0.0.1', port });
      confirmation = undefined;
      const reopened = await context.newPage();
      await reopened.goto(address);
      await reopened.getByRole('searchbox', { name: '搜索会话' }).waitFor();
      assert.equal(confirmation, undefined);

      const visitor = await browser.newPage();
      await visitor.goto(address);
      await visitor.getByRole('button', { name: '在此 Mac 上确认' }).waitFor();
      assert.equal(await visitor.getByRole('searchbox', { name: '搜索会话' }).count(), 0);

      const issuer = new SendJournal(state);
      const invite = issuer.issueAccessLink();
      issuer.close();
      const launched = await browser.newContext();
      const invited = await launched.newPage();
      await invited.goto(address + '/?open=1#invite=' + invite);
      await invited.getByRole('searchbox', { name: '搜索会话' }).waitFor();
      await invited.close();
      const otherTab = await launched.newPage();
      await otherTab.goto(address);
      await otherTab.getByRole('searchbox', { name: '搜索会话' }).waitFor();
      assert.equal(confirmation, undefined);
    } finally {
      await browser?.close();
      await app.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);

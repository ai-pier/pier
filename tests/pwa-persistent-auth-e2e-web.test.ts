import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { pierDatabase } from '../packages/core/src/local.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const webDist = fileURLToPath(new URL('../apps/web/dist/', import.meta.url));

function createFixtureService() {
  return new PierService(
    [
      {
        source: 'fixture',
        adapter: {
          agent: 'codex' as const,
          list: async () => [],
          lookup: async () => {
            throw new Error('no session');
          },
          read: async () => {
            throw new Error('no session');
          },
          send: async () => {
            throw new Error('no session');
          },
        },
      },
    ],
    () => true,
  );
}

test(
  'Chromium PWA E2E: #invite= persists via HttpOnly cookie across window close/reopen, rotates expired access tokens silently, survives 503 maintenance, migrates legacy localStorage, and clears on logout',
  { timeout: 90_000 },
  async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pier-pwa-auth-e2e-'));
    const journal = new SendJournal(stateDir);
    const app = buildServer({
      journal,
      service: createFixtureService(),
      webRoot: webDist,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(async () => {
      await browser.close();
      await app.close();
      await rm(stateDir, { recursive: true, force: true });
    });

    // --- Journey 1: #invite= login -> zero plaintext storage -> close window -> reopen PWA -> straight into Workspace -> logout -> back to AccessGate ---
    {
      const invite = journal.issueAccessLink();
      const context = await browser.newContext({ locale: 'zh-CN' });
      const pageErrors: string[] = [];

      const firstPage = await context.newPage();
      firstPage.on('pageerror', (err) => pageErrors.push(err.message));
      await firstPage.goto(`${address}/?open=1#invite=${invite}`);
      await firstPage.getByRole('searchbox', { name: '搜索会话' }).waitFor();

      // Verify zero plaintext credentials in sessionStorage / localStorage.
      const storageState = await firstPage.evaluate(() => ({
        sessionToken: sessionStorage.getItem('ai-pier.token'),
        passwordSession: localStorage.getItem('ai-pier.password-session'),
        browserGrant: localStorage.getItem('ai-pier.local-browser-grant'),
        hash: location.hash,
      }));
      assert.equal(storageState.sessionToken, null);
      assert.equal(storageState.passwordSession, null);
      assert.equal(storageState.browserGrant, null);
      assert.equal(storageState.hash, '');

      // Verify persistent HttpOnly pier_refresh cookie is scoped strictly to /api/access/session.
      const cookiesForApi = await context.cookies(`${address}/api/sessions`);
      assert.equal(
        cookiesForApi.find((c) => c.name === 'pier_refresh'),
        undefined,
        'pier_refresh must not be sent to general /api/* routes',
      );
      const cookiesBeforeClose = await context.cookies(`${address}/api/access/session/refresh`);
      const refreshCookie = cookiesBeforeClose.find((c) => c.name === 'pier_refresh');
      assert.ok(refreshCookie, 'pier_refresh cookie must be present after #invite= login');
      assert.equal(refreshCookie.httpOnly, true);
      assert.equal(refreshCookie.sameSite, 'Lax');
      assert.equal(refreshCookie.path, '/api/access/session');
      assert.notEqual(refreshCookie.value, journal.token);
      assert.ok(
        refreshCookie.expires > Date.now() / 1000 + 25 * 24 * 60 * 60,
        'pier_refresh must be a persistent 30-day cookie, not a session cookie',
      );

      // Simulate closing the PWA window completely (wipes JS heap + sessionStorage).
      await firstPage.close();

      // Simulate reopening PWA from Spotlight/launcher to bare origin (no #invite=, empty sessionStorage).
      const reopenedPage = await context.newPage();
      reopenedPage.on('pageerror', (err) => pageErrors.push(err.message));
      await reopenedPage.goto(`${address}/`);
      await reopenedPage.getByRole('searchbox', { name: '搜索会话' }).waitFor();
      assert.equal(await reopenedPage.getByLabel('工作区密码').count(), 0);
      assert.equal(
        await reopenedPage.evaluate(() => sessionStorage.getItem('ai-pier.token')),
        null,
      );

      // --- Journey 2: Short-lived Access Token expires mid-session -> silent refresh without dropping to AccessGate ---
      const rawDb = new DatabaseSync(join(stateDir, pierDatabase));
      rawDb
        .prepare('UPDATE web_sessions SET access_expires = ?, prev_access_expires = NULL')
        .run(Date.now() - 60_000);
      rawDb.close();

      let silentRefreshCalls = 0;
      reopenedPage.on('response', (res) => {
        if (res.url().endsWith('/api/access/session/refresh') && res.status() === 200) {
          silentRefreshCalls += 1;
        }
      });

      await reopenedPage.getByRole('button', { name: '设备', exact: true }).click();
      await reopenedPage.getByTestId('web-sessions-section').waitFor();
      assert.ok(
        silentRefreshCalls >= 1,
        'expired short-lived access token must trigger silent /api/access/session/refresh',
      );
      assert.equal(await reopenedPage.getByLabel('工作区密码').count(), 0);

      // --- Journey 3: Sign out revokes session, clears cookie, and reopening lands on AccessGate ---
      await reopenedPage.getByTestId('logout-current-session').click();
      await reopenedPage.getByLabel('工作区密码').waitFor();
      assert.equal(await reopenedPage.getByRole('searchbox', { name: '搜索会话' }).count(), 0);
      const cookiesAfterLogout = await context.cookies(`${address}/api/access/session/refresh`);
      assert.equal(
        cookiesAfterLogout.find((c) => c.name === 'pier_refresh'),
        undefined,
        'pier_refresh cookie must be cleared after logout',
      );
      await reopenedPage.close();

      const afterLogoutPage = await context.newPage();
      afterLogoutPage.on('pageerror', (err) => pageErrors.push(err.message));
      await afterLogoutPage.goto(`${address}/`);
      await afterLogoutPage.getByLabel('工作区密码').waitFor();
      assert.equal(await afterLogoutPage.getByRole('searchbox', { name: '搜索会话' }).count(), 0);
      assert.deepEqual(pageErrors, []);
      await context.close();
    }

    // --- Journey 4: Cold-start 503 maintenance preserves login state and auto-recovers into Workspace ---
    {
      const invite = journal.issueAccessLink();
      const context = await browser.newContext({ locale: 'zh-CN' });
      const loginPage = await context.newPage();
      await loginPage.goto(`${address}/#invite=${invite}`);
      await loginPage.getByRole('searchbox', { name: '搜索会话' }).waitFor();
      await loginPage.close();

      const maintPage = await context.newPage();
      let blockedOnce = false;
      await maintPage.route('**/api/access/session/refresh', async (route) => {
        if (!blockedOnce) {
          blockedOnce = true;
          await route.fulfill({
            status: 503,
            headers: {
              'content-type': 'application/json',
              'x-pier-maintenance': '1',
              'retry-after': '1',
            },
            body: JSON.stringify({
              error: { code: 'server_shutting_down', message: '服务升级重启中' },
            }),
          });
          return;
        }
        await route.continue();
      });

      await maintPage.goto(`${address}/`);
      await maintPage.getByTestId('auth-reconnecting-gate').waitFor();
      assert.equal(
        await maintPage.getByLabel('工作区密码').count(),
        0,
        '503 maintenance must never drop user to AccessGate',
      );
      // Cookie must still be intact and auto-recovery via /readyz enters Workspace automatically.
      const cookiesDuringMaint = await context.cookies(`${address}/api/access/session/refresh`);
      assert.ok(cookiesDuringMaint.some((c) => c.name === 'pier_refresh'));
      await maintPage.getByRole('searchbox', { name: '搜索会话' }).waitFor({ timeout: 15_000 });
      await context.close();
    }

    // --- Journey 5: Legacy localStorage['ai-pier.password-session'] & ['ai-pier.local-browser-grant'] seamless migration ---
    {
      const verifier = journal.passwordVerifier();
      assert.ok(verifier);
      const legacyPwToken = journal.issuePasswordSession(verifier);
      assert.ok(legacyPwToken);

      const pwCtx = await browser.newContext({ locale: 'zh-CN' });
      const pwPage = await pwCtx.newPage();
      await pwPage.addInitScript((tok) => {
        if (!sessionStorage.getItem('__seeded_legacy_pw')) {
          localStorage.setItem('ai-pier.password-session', tok);
          sessionStorage.setItem('__seeded_legacy_pw', '1');
        }
      }, legacyPwToken);
      await pwPage.goto(`${address}/`);
      await pwPage.getByRole('searchbox', { name: '搜索会话' }).waitFor();
      assert.equal(
        await pwPage.evaluate(() => localStorage.getItem('ai-pier.password-session')),
        null,
        'plaintext legacy password session must be removed immediately after migration',
      );
      assert.equal(
        journal.hasPasswordSession(legacyPwToken),
        false,
        'legacy password_sessions row must be consumed on one-time migration',
      );
      const migratedCookie = (await pwCtx.cookies(`${address}/api/access/session/refresh`)).find(
        (c) => c.name === 'pier_refresh',
      );
      assert.ok(migratedCookie && migratedCookie.httpOnly);
      await pwPage.close();
      // Subsequent reopen works via migrated HttpOnly cookie with empty storage.
      const pwReopen = await pwCtx.newPage();
      await pwReopen.goto(`${address}/`);
      await pwReopen.getByRole('searchbox', { name: '搜索会话' }).waitFor();
      await pwCtx.close();
    }

    {
      const legacyGrant = journal.issueBrowserGrant();
      const grantCtx = await browser.newContext({ locale: 'zh-CN' });
      const grantPage = await grantCtx.newPage();
      await grantPage.addInitScript((grant) => {
        if (!sessionStorage.getItem('__seeded_legacy_grant')) {
          localStorage.setItem('ai-pier.local-browser-grant', grant);
          sessionStorage.setItem('__seeded_legacy_grant', '1');
        }
      }, legacyGrant);
      await grantPage.goto(`${address}/`);
      await grantPage.getByRole('searchbox', { name: '搜索会话' }).waitFor();
      assert.equal(
        await grantPage.evaluate(() => localStorage.getItem('ai-pier.local-browser-grant')),
        null,
        'plaintext legacy browser grant must be removed immediately after migration',
      );
      assert.equal(
        journal.hasBrowserGrant(legacyGrant),
        false,
        'legacy browser_grants row must be consumed on one-time migration',
      );
      const migratedGrantCookie = (
        await grantCtx.cookies(`${address}/api/access/session/refresh`)
      ).find((c) => c.name === 'pier_refresh');
      assert.ok(migratedGrantCookie && migratedGrantCookie.httpOnly);
      await grantCtx.close();
    }
  },
);

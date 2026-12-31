import assert from 'node:assert/strict';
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
  'the generated password and browser authorization persist across restart',
  { timeout: 45_000 },
  async () => {
    const sources = [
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
    ];
    const state = await mkdtemp(join(tmpdir(), 'pier-password-'));
    let journal = new SendJournal(state);
    let app = buildServer({
      journal,
      service: new PierService(sources, () => true),
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    let browser;
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const port = Number(new URL(address).port);
      const master = journal.token;
      const invite = journal.issueAccessLink();
      const post = (path: string, data: object, headers: Record<string, string> = {}) =>
        fetch(address + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: address, ...headers },
          body: JSON.stringify(data),
        });
      assert.equal(
        (await (await fetch(address + '/api/access/password/status')).json()).enabled,
        true,
      );
      const initialPassword = journal.generatedPassword();
      assert.ok(initialPassword);
      const anotherJournal = new SendJournal(state);
      assert.equal(anotherJournal.generatedPassword(), initialPassword);
      anotherJournal.close();
      assert.equal(
        (await post('/api/access/password/login', { password: initialPassword })).status,
        200,
      );
      assert.equal((await fetch(address + '/api/access/password/generated')).status, 401);
      assert.equal(
        (
          await post(
            '/api/access/password/login',
            { password: 'password for tests' },
            { origin: 'https://evil.example' },
          )
        ).status,
        403,
      );
      const changePassword = await fetch(address + '/api/access/password', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          origin: address,
          authorization: 'Bearer ' + master,
        },
        body: JSON.stringify({ password: 'replacement password' }),
      });
      assert.equal(changePassword.status, 404);
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        headless: true,
      });
      const adminContext = await browser.newContext();
      const admin = await adminContext.newPage();
      await admin.goto(address + '/#invite=' + invite);
      await admin.getByRole('searchbox', { name: '搜索会话' }).waitFor();
      await admin.getByRole('button', { name: '设备', exact: true }).click();
      await admin.getByRole('button', { name: '查看自动生成的密码' }).click();
      await admin.getByText(initialPassword!, { exact: true }).waitFor();
      assert.equal(await admin.getByLabel('新密码').count(), 0);
      assert.equal(await admin.getByLabel('确认密码').count(), 0);
      assert.equal(await admin.getByRole('button', { name: '保存密码' }).count(), 0);
      assert.ok(!journal.passwordVerifier()!.includes(initialPassword));
      const visitorContext = await browser.newContext();
      const visitor = await visitorContext.newPage();
      await visitor.goto(address);
      await visitor.getByLabel('工作区密码').fill('incorrect password');
      await visitor.getByRole('button', { name: '登录', exact: true }).click();
      await visitor.getByRole('alert').getByText('密码不正确，请重新输入。').waitFor();
      await visitor.getByLabel('工作区密码').fill(initialPassword);
      await visitor.getByRole('button', { name: '登录', exact: true }).click();
      await visitor.getByRole('searchbox', { name: '搜索会话' }).waitFor();
      const storageAfterLogin = await visitor.evaluate(() => ({
        passwordSession: localStorage.getItem('ai-pier.password-session'),
        sessionToken: sessionStorage.getItem('ai-pier.token'),
      }));
      assert.equal(storageAfterLogin.passwordSession, null);
      assert.equal(storageAfterLogin.sessionToken, null);
      const refreshCookie = (
        await visitorContext.cookies(`${address}/api/access/session/refresh`)
      ).find((cookie) => cookie.name === 'pier_refresh');
      assert.ok(refreshCookie && refreshCookie.value !== master);
      assert.equal(refreshCookie.httpOnly, true);
      assert.equal(refreshCookie.path, '/api/access/session');
      await visitor.reload();
      await visitor.getByRole('searchbox', { name: '搜索会话' }).waitFor();
      await app.close();
      journal = new SendJournal(state);
      app = buildServer({
        journal,
        service: new PierService(sources, () => true),
        webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
      });
      await app.listen({ host: '127.0.0.1', port });
      assert.equal(journal.generatedPassword(), initialPassword);
      const secondTab = await visitorContext.newPage();
      await secondTab.goto(address);
      await secondTab.getByRole('searchbox', { name: '搜索会话' }).waitFor();
      assert.equal(
        (await post('/api/access/password/login', { password: initialPassword })).status,
        200,
      );
      for (let i = 0; i < 16; i++) journal.takePasswordAttempt();
      assert.equal(
        (await post('/api/access/password/login', { password: initialPassword })).status,
        429,
      );
    } finally {
      await browser?.close();
      await app.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);

import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { chromium } from 'playwright';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import type { Message, NativeSession } from '../packages/core/src/index.ts';
import { openSessionMenu } from './helpers/mobile-nav.ts';

const execFile = promisify(execFileCallback);
const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));

function createFixtureSessions() {
  const alpha: NativeSession = {
    nativeId: 'alpha-session',
    title: 'Alpha Public Demo',
    cwd: '/private/workspace/alpha-project',
    updatedAt: '2026-12-14T10:00:00.000Z',
    activity: { state: 'idle' },
  };
  const beta: NativeSession = {
    nativeId: 'beta-secret',
    title: 'Beta Private Roadmap',
    cwd: '/private/workspace/beta-secret',
    updatedAt: '2026-12-14T09:50:00.000Z',
    activity: { state: 'idle' },
  };
  const messagesById = new Map<string, Message[]>([
    [
      alpha.nativeId,
      [
        {
          id: 'm1',
          role: 'user',
          text: '请总结 Alpha 的核心方案',
          at: '2026-12-14T09:58:00.000Z',
        },
        {
          id: 'm2',
          role: 'assistant',
          text: 'Alpha 核心方案已完成，仅对外展示本会话结论。',
          at: '2026-12-14T09:59:00.000Z',
        },
      ],
    ],
    [
      beta.nativeId,
      [
        {
          id: 'b1',
          role: 'user',
          text: 'Beta 机密信息：绝不可被 Alpha 访客看到',
          at: '2026-12-14T09:49:00.000Z',
        },
      ],
    ],
  ]);
  const all = [alpha, beta];
  const sent: Array<{ nativeId: string; text: string }> = [];
  const bindings = [
    {
      source: 'codex.000000000000000000000001',
      adapter: {
        agent: 'codex' as const,
        list: async () => all,
        lookup: async (nativeId: string) => {
          const found = all.find((item) => item.nativeId === nativeId);
          if (!found) throw new Error('missing session');
          return found;
        },
        read: async (nativeId: string) => {
          const found = all.find((item) => item.nativeId === nativeId);
          if (!found) throw new Error('missing session');
          return {
            session: { ...found, pierMcp: 'read-write' as const },
            access: { mode: 'reply' as const },
            canReview: true,
            steerableTurnId: 'turn',
            queueableTurnId: 'turn',
            queuedMessages: [{ id: 'q', text: 'private draft', clientMessageId: 'm' }],
            pendingQuestions: [
              {
                key: 'private',
                turnId: 'turn',
                blocking: true,
                skip: 'decline' as const,
                questions: [{ id: 'name', title: 'Name?', allowCustom: true }],
              },
            ],
            canConfigureReply: true,
            acceptsImages: false,
            messages: messagesById.get(nativeId) ?? [],
          };
        },
        send: async (nativeId: string, text: string) => {
          sent.push({ nativeId, text });
          const list = messagesById.get(nativeId) ?? [];
          list.push({
            id: 'sent-' + list.length,
            role: 'user',
            text,
            at: new Date().toISOString(),
          });
          messagesById.set(nativeId, list);
          return {
            nativeId,
            turnId: 'turn-' + sent.length,
          };
        },
      },
    },
  ];
  return {
    bindings,
    sent,
  };
}

async function expectClientError(promise: Promise<unknown>, status: number, code?: string) {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof PierClientError, 'expected PierClientError, got ' + err);
    assert.equal(err.status, status);
    if (code) assert.equal(err.code, code);
    return true;
  });
}

test(
  'single-session password share enforces strict server-side isolation across SDK, HTTP, and SSE',
  { timeout: 45_000 },
  async () => {
    const fixture = createFixtureSessions();
    const state = await mkdtemp(join(tmpdir(), 'pier-share-api-'));
    let journal = new SendJournal(state);
    let app = buildServer({
      journal,
      service: new PierService(fixture.bindings, () => true),
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const owner = new PierClient({ baseUrl: address, token: journal.token });
      const anon = new PierClient({ baseUrl: address });
      const listed = (await owner.list()).sessions;
      const alphaId = listed.find((s) => s.nativeId === 'alpha-session')!.id;
      const betaId = listed.find((s) => s.nativeId === 'beta-secret')!.id;

      // Create an owner operation on beta so we can verify reply guests cannot probe other-session operations.
      const betaOpId = randomUUID();
      await owner.send(betaId, 'owner secret note', betaOpId);

      // Owner creates a read-only share for alpha.
      const readShare = await owner.createSessionShare(alphaId, {
        password: 'alpha-read-123',
        mode: 'read-only',
        ttlHours: 24,
      });
      assert.equal(readShare.sessionId, alphaId);
      assert.equal(readShare.mode, 'read-only');
      assert.ok(readShare.expiresAt);
      assert.equal('password' in readShare, false);

      // /share/:shareId redirects to /#share=:shareId
      const redirectRes = await fetch(address + '/share/' + readShare.id, { redirect: 'manual' });
      assert.equal(redirectRes.status, 302);
      assert.equal(redirectRes.headers.get('location'), '/#share=' + readShare.id);

      // Status endpoint exposes only mode & expiry, never sessionId or content.
      const status = await anon.shareStatus(readShare.id);
      assert.equal(status.available, true);
      assert.equal(status.mode, 'read-only');
      assert.equal('sessionId' in status, false);

      // Wrong password rejected; cross-site origin rejected.
      await expectClientError(
        anon.loginShare(readShare.id, 'wrong-password'),
        401,
        'invalid_password',
      );
      const crossSite = await fetch(address + '/api/shares/' + readShare.id + '/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.example',
        },
        body: JSON.stringify({ password: 'alpha-read-123' }),
      });
      assert.equal(crossSite.status, 403);

      // Correct password unlocks a strictly scoped guest token.
      const readAuth = await anon.loginShare(readShare.id, 'alpha-read-123');
      assert.equal(readAuth.sessionId, alphaId);
      assert.equal(readAuth.mode, 'read-only');
      assert.notEqual(readAuth.token, journal.token);

      const readGuest = new PierClient({ baseUrl: address, token: readAuth.token });
      const alphaDetail = await readGuest.read(alphaId);
      assert.equal(alphaDetail.session.title, 'Alpha Public Demo');
      assert.equal(alphaDetail.session.cwd, 'alpha-project');
      assert.equal(alphaDetail.session.pierMcp, undefined);
      assert.equal(alphaDetail.canReview, false);
      assert.equal(alphaDetail.pendingQuestions, undefined);
      assert.equal(alphaDetail.access.mode, 'read-only');
      assert.equal(alphaDetail.canConfigureReply, false);
      assert.equal(alphaDetail.acceptsImages, false);

      // Compact conversation endpoint works for target session and is sanitized.
      const compact = await readGuest.readConversation(alphaId, { turns: 2 });
      assert.equal(compact.changed, true);
      if (compact.changed) {
        assert.equal(compact.conversation.session.cwd, 'alpha-project');
        assert.equal(compact.conversation.access.mode, 'read-only');
      }

      // Scoped SSE stream for target session works.
      const scopedSse = new AbortController();
      const sseRes = await fetch(address + '/api/events?session=' + encodeURIComponent(alphaId), {
        headers: {
          authorization: 'Bearer ' + readAuth.token,
          accept: 'text/event-stream',
        },
        signal: scopedSse.signal,
      });
      assert.equal(sseRes.status, 200);
      scopedSse.abort();

      // Strict default-deny isolation checks for read-only guest.
      await expectClientError(readGuest.list(), 403, 'share_scope_denied');
      await expectClientError(readGuest.read(betaId), 403, 'share_scope_denied');
      await expectClientError(readGuest.readConversation(betaId), 403, 'share_scope_denied');
      await expectClientError(readGuest.find(''), 403, 'share_scope_denied');
      await expectClientError(readGuest.runtimes(), 403, 'share_scope_denied');
      await expectClientError(readGuest.listSessionShares(alphaId), 403, 'share_scope_denied');
      await expectClientError(readGuest.approvals(alphaId), 403, 'share_scope_denied');
      await expectClientError(
        readGuest.callAgentTool('sessions_find', { query: '' }),
        403,
        'share_scope_denied',
      );
      await expectClientError(
        readGuest.send(alphaId, 'blocked reply', randomUUID()),
        403,
        'share_scope_denied',
      );
      await expectClientError(readGuest.operation(betaOpId), 403, 'share_scope_denied');

      const globalSse = await fetch(address + '/api/events', {
        headers: {
          authorization: 'Bearer ' + readAuth.token,
          accept: 'text/event-stream',
        },
      });
      assert.equal(globalSse.status, 403);
      const otherSse = await fetch(address + '/api/events?session=' + encodeURIComponent(betaId), {
        headers: {
          authorization: 'Bearer ' + readAuth.token,
          accept: 'text/event-stream',
        },
      });
      assert.equal(otherSse.status, 403);

      // Reply-mode share allows replying to target session only, while staying isolated from everything else.
      const replyShare = await owner.createSessionShare(alphaId, {
        password: 'alpha-reply-456',
        mode: 'reply',
        ttlHours: null,
      });
      assert.equal(replyShare.expiresAt, null);
      const replyAuth = await anon.loginShare(replyShare.id, 'alpha-reply-456');
      assert.equal(replyAuth.mode, 'reply');
      const replyGuest = new PierClient({ baseUrl: address, token: replyAuth.token });
      await expectClientError(
        replyGuest.send(alphaId, 'Agent flag', randomUUID(), { actor: 'agent' }),
        403,
        'forbidden',
      );
      const guestReqId = randomUUID();
      await replyGuest.send(alphaId, 'guest follow-up question', guestReqId);
      assert.ok(fixture.sent.some((item) => item.text === 'guest follow-up question'));
      const guestOp = await replyGuest.operation(guestReqId);
      assert.equal(guestOp.sessionId, alphaId);

      // Reply guest is STILL blocked from catalog, beta, beta's operation, approvals, and share admin.
      await expectClientError(replyGuest.list(), 403, 'share_scope_denied');
      await expectClientError(replyGuest.read(betaId), 403, 'share_scope_denied');
      await expectClientError(
        replyGuest.send(betaId, 'cross-session injection', randomUUID()),
        403,
        'share_scope_denied',
      );
      await expectClientError(replyGuest.operation(betaOpId), 403, 'share_scope_denied');
      await expectClientError(replyGuest.approvals(alphaId), 403, 'share_scope_denied');
      const guestDetail = await replyGuest.read(alphaId);
      assert.equal(guestDetail.pendingQuestions, undefined);
      assert.equal(guestDetail.queuedMessages, undefined);
      assert.equal(guestDetail.steerableTurnId, undefined);
      assert.equal(guestDetail.queueableTurnId, undefined);
      await expectClientError(
        replyGuest.send(alphaId, 'later', randomUUID(), {
          delivery: { mode: 'queue', turnId: 'turn' },
        }),
        403,
        'share_scope_denied',
      );
      await expectClientError(
        replyGuest.answerQuestion(alphaId, { key: 'private', action: 'skip' }, randomUUID()),
        403,
        'share_scope_denied',
      );
      await expectClientError(replyGuest.listSessionShares(alphaId), 403, 'share_scope_denied');

      // Changing password immediately invalidates existing guest tokens.
      await owner.updateSessionSharePassword(alphaId, readShare.id, 'alpha-read-new');
      await expectClientError(readGuest.read(alphaId), 401);
      await expectClientError(
        anon.loginShare(readShare.id, 'alpha-read-123'),
        401,
        'invalid_password',
      );
      const refreshedAuth = await anon.loginShare(readShare.id, 'alpha-read-new');
      const refreshedGuest = new PierClient({ baseUrl: address, token: refreshedAuth.token });
      assert.equal((await refreshedGuest.read(alphaId)).session.id, alphaId);

      // Shares and guest sessions survive daemon restart.
      await app.close();
      journal = new SendJournal(state);
      app = buildServer({
        journal,
        service: new PierService(fixture.bindings, () => true),
        webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
      });
      const restartedAddress = await app.listen({ host: '127.0.0.1', port: 0 });
      const restartedPort = Number(new URL(restartedAddress).port);
      const guestAfterRestart = new PierClient({
        baseUrl: restartedAddress,
        token: refreshedAuth.token,
      });
      const anonAfterRestart = new PierClient({ baseUrl: restartedAddress });
      assert.equal((await guestAfterRestart.read(alphaId)).session.id, alphaId);

      // Revoking a share immediately kills guest access and marks status 404.
      const ownerAfterRestart = new PierClient({
        baseUrl: restartedAddress,
        token: journal.token,
      });
      await ownerAfterRestart.revokeSessionShare(alphaId, readShare.id);
      await expectClientError(guestAfterRestart.read(alphaId), 401);
      await expectClientError(anonAfterRestart.shareStatus(readShare.id), 404, 'share_not_found');

      // CLI `pier share` create / list / password / revoke works end-to-end.
      const cliEnv = {
        ...process.env,
        PIER_PORT: String(restartedPort),
        PIER_STATE_DIR: state,
      };
      const runCli = async (...args: string[]) => {
        const { stdout } = await execFile(process.execPath, [cliEntry, ...args], { env: cliEnv });
        return JSON.parse(stdout);
      };
      const cliCreated = await runCli(
        'share',
        'create',
        alphaId,
        '--mode',
        'read-only',
        '--ttl',
        '24',
      );
      assert.ok(
        typeof cliCreated.id === 'string' && cliCreated.url.endsWith('/#share=' + cliCreated.id),
      );
      assert.ok(typeof cliCreated.password === 'string' && cliCreated.password.length >= 12);
      const cliList = await runCli('share', 'list', alphaId);
      assert.ok(cliList.some((item: { id: string }) => item.id === cliCreated.id));
      // Base64url IDs may start with a dash. Keep opaque operands after the option terminator.
      const changePassword = (id: string) =>
        runCli('share', 'password', '--password', 'cli-new-pass', '--', alphaId, id);
      const revoke = (id: string) => runCli('share', 'revoke', '--', alphaId, id);
      for (const operation of [changePassword, revoke]) {
        await assert.rejects(operation('-' + 'A'.repeat(21)), {
          code: 1,
          stderr: /"code":"share_not_found"/,
        });
      }
      await changePassword(cliCreated.id);
      const cliAuth = await anonAfterRestart.loginShare(cliCreated.id, 'cli-new-pass');
      assert.equal(cliAuth.sessionId, alphaId);
      await revoke(cliCreated.id);
      await expectClientError(anonAfterRestart.shareStatus(cliCreated.id), 404, 'share_not_found');
    } finally {
      await app.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);

test(
  'browser end-to-end: owner shares one session with a password and guest sees only that session until revoked',
  { timeout: 60_000 },
  async () => {
    const fixture = createFixtureSessions();
    const state = await mkdtemp(join(tmpdir(), 'pier-share-web-'));
    const journal = new SendJournal(state);
    const app = buildServer({
      journal,
      service: new PierService(fixture.bindings, () => true),
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    let browser;
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const invite = journal.issueAccessLink();

      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        headless: true,
      });

      // Owner opens workspace, selects Alpha, opens Share dialog, and creates a password-protected share.
      const ownerContext = await browser.newContext();
      const ownerPage = await ownerContext.newPage();
      await ownerPage.goto(address + '/#invite=' + invite);
      await ownerPage.getByRole('searchbox', { name: '搜索会话' }).waitFor();
      await ownerPage.getByRole('button', { name: /Alpha Public Demo/ }).click();
      await ownerPage.getByTestId('thread-title').getByText('Alpha Public Demo').waitFor();
      await ownerPage
        .getByTestId('thread-alert')
        .locator('[data-activity="waiting-input"]')
        .waitFor();

      await openSessionMenu(ownerPage);
      await ownerPage.getByRole('button', { name: '分享会话' }).click();
      await ownerPage.getByRole('dialog', { name: '分享当前会话' }).waitFor();
      await ownerPage.getByLabel('访问密码（至少 6 位）').fill('share-pass-2026');
      await ownerPage.getByRole('button', { name: '生成分享链接' }).click();

      const shareUrlText = (await ownerPage.getByTestId('share-created-url').textContent())?.trim();
      assert.ok(shareUrlText && shareUrlText.includes('/#share='));

      // Guest opens the share link in a completely isolated browser context.
      const guestContext = await browser.newContext();
      const guestPage = await guestContext.newPage();
      await guestPage.goto(shareUrlText);
      await guestPage.getByRole('heading', { name: '输入密码查看分享会话' }).waitFor();
      assert.equal(await guestPage.getByRole('searchbox', { name: '搜索会话' }).count(), 0);
      assert.equal(await guestPage.getByText('Beta Private Roadmap').count(), 0);

      // Wrong password shows error.
      await guestPage.getByLabel('分享密码').fill('wrong-pass');
      await guestPage.getByRole('button', { name: '进入会话' }).click();
      await guestPage.getByRole('alert').getByText('分享密码不正确，请重新输入。').waitFor();

      // Correct password unlocks ONLY Alpha in read-only mode.
      await guestPage.getByLabel('分享密码').fill('share-pass-2026');
      await guestPage.getByRole('button', { name: '进入会话' }).click();
      await guestPage.getByTestId('thread-title').getByText('Alpha Public Demo').waitFor();
      await guestPage.getByText('Alpha 核心方案已完成，仅对外展示本会话结论。').waitFor();
      await guestPage.getByTestId('share-mode-tag').getByText('只读分享').waitFor();
      await guestPage.getByTestId('read-only').waitFor();
      await guestPage.getByLabel('对话目录', { exact: true }).first().click();
      const directory = guestPage.getByRole('navigation', { name: '对话目录' });
      assert.equal(await directory.evaluate((el) => getComputedStyle(el).position), 'absolute');
      await directory.getByText('请总结 Alpha 的核心方案').click();
      await directory.waitFor({ state: 'hidden' });

      // Confirm total UI isolation: no sidebar, no nav rail, no Beta session leakage.
      assert.equal(await guestPage.getByRole('searchbox', { name: '搜索会话' }).count(), 0);
      assert.equal(await guestPage.getByText('Beta Private Roadmap').count(), 0);
      assert.equal(await guestPage.getByText('/private/workspace/alpha-project').count(), 0);

      // Guest reload retains session via sessionStorage without leaking into workspace token keys.
      const guestStorageCheck = await guestPage.evaluate(() => ({
        ownerToken: sessionStorage.getItem('ai-pier.token'),
        ownerPasswordSession: localStorage.getItem('ai-pier.password-session'),
      }));
      assert.equal(guestStorageCheck.ownerToken, null);
      assert.equal(guestStorageCheck.ownerPasswordSession, null);

      await guestPage.reload();
      await guestPage.getByTestId('thread-title').getByText('Alpha Public Demo').waitFor();

      // Owner revokes the share; guest loses access immediately upon reload.
      await ownerPage.getByRole('button', { name: '撤销' }).click();
      await ownerPage.getByText('已撤销该分享链接，访客访问已立即终止。').waitFor();

      await guestPage.reload();
      await guestPage.getByRole('heading', { name: '分享链接不可用' }).waitFor();
      await guestPage.getByText('该分享链接无效、已过期或已被撤销。').waitFor();

      // Owner creates a reply-enabled share; guest can reply to Alpha while still isolated.
      await ownerPage.getByRole('radio', { name: /允许续聊/ }).click();
      await ownerPage.getByLabel('访问密码（至少 6 位）').fill('reply-pass-2026');
      await ownerPage.getByRole('button', { name: '生成分享链接' }).click();
      const replyShareUrl = (
        await ownerPage.getByTestId('share-created-url').textContent()
      )?.trim();
      assert.ok(replyShareUrl && replyShareUrl.includes('/#share='));

      const replyGuestPage = await (await browser.newContext()).newPage();
      await replyGuestPage.goto(replyShareUrl);
      await replyGuestPage.getByLabel('分享密码').fill('reply-pass-2026');
      await replyGuestPage.getByRole('button', { name: '进入会话' }).click();
      await replyGuestPage.getByTestId('share-mode-tag').getByText('可续聊分享').waitFor();
      assert.equal(await replyGuestPage.getByRole('searchbox', { name: '搜索会话' }).count(), 0);
      await replyGuestPage.getByRole('textbox').fill('来自访客的续聊问题');
      await replyGuestPage.getByRole('button', { name: '发送' }).click();
      await replyGuestPage.getByTestId('transcript').getByText('来自访客的续聊问题').waitFor();
      assert.ok(fixture.sent.some((item) => item.text === '来自访客的续聊问题'));
    } finally {
      await browser?.close();
      await app.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);

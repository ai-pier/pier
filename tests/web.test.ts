import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { editorValue } from './fixtures/editor.ts';
import { PierError } from '../packages/core/src/index.ts';
import type {
  Adapter,
  Approval,
  Decision,
  Message,
  NativeSession,
  NativeChange,
  NativeStreamUpdate,
  ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { openMobileCompose, openMobileSessionList, openSessionMenu } from './helpers/mobile-nav.ts';

async function observed(promise: Promise<void>, label: string) {
  const timer = AbortSignal.timeout(8000);
  let abort!: () => void;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        abort = () => reject(new Error('Missing native adapter event: ' + label));
        timer.addEventListener('abort', abort, { once: true });
      }),
    ]);
  } finally {
    timer.removeEventListener('abort', abort);
  }
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test(
  'Web switches native histories, keeps replies scoped, and opens on a phone',
  { timeout: 45_000 },
  async () => {
    // Same native ID in different sources: provider selection must travel with every lookup and send.
    const nativeId = 'f2345678-1234-4234-9234-123456789012';
    const project = '/tmp/pier-browser-project';
    const makeSession = (title: string, updatedAt: string): NativeSession => ({
      nativeId,
      cwd: project,
      title,
      updatedAt,
    });
    const claudeSession = makeSession('登录排查', '2026-05-02T10:00:00Z');
    const codexSession = makeSession('报表修改', '2026-05-01T10:00:00Z');
    const history: Message[] = [{ role: 'assistant', text: '报表已经分组。', id: 'c1' }];
    const sendProgress = gate();
    const finishSend = gate();
    const reading = gate();
    const finishRead = gate();
    const oldReadEnded = gate();
    const sent: string[] = [];
    const sentImages: number[] = [];
    const sentSettings: (ReplySettings | undefined)[] = [];
    let delayRead = true;
    let claudeState: 'unavailable' | 'occupied' | 'ready' = 'unavailable';
    let publishClaude: ((change: NativeChange) => void) | undefined;
    let publishCodex: ((change: NativeChange) => void) | undefined;
    let inflightRequestId: string | undefined;
    let publishStream: ((event: NativeStreamUpdate) => void) | undefined;
    const assistantId = 'aaaaaaaa-0000-4000-8000-000000000099';
    let inspections = 0;
    const decisions: Decision[] = [];
    let pending: Approval[] = [
      {
        key: 'r1',
        title: '更新报表',
        description: '修改 /tmp/pier-browser-project/report.json',
        choices: ['accept', 'decline'],
      },
      {
        key: 'r2',
        title: '读取配置',
        description: '读取 /tmp/pier-browser-project/config.json',
        choices: ['decline'],
      },
    ];
    const claude: Adapter = {
      agent: 'claude',
      async permissionModes() {
        return [{ id: 'acceptEdits', label: '自动接受编辑', description: '自动允许编辑' }];
      },
      async observe(publish) {
        publishClaude = publish;
        return () => {};
      },
      async list() {
        return [claudeSession];
      },
      async lookup(id) {
        assert.equal(id, nativeId);
        return claudeSession;
      },
      async read(id) {
        assert.equal(id, nativeId);
        return {
          session: claudeSession,
          access:
            claudeState === 'ready'
              ? { mode: 'reply' }
              : claudeState === 'occupied'
                ? {
                    mode: 'read-only',
                    reasonCode: 'session_in_use',
                    reason: '会话正在被原生客户端使用。',
                  }
                : { mode: 'read-only', reason: '原执行端未连接' },
          messages: [{ role: 'assistant', text: '登录记录在这里。', id: 'a1' }],
        };
      },
      async send() {
        throw new Error('read-only adapter received a write');
      },
    };
    const codex: Adapter = {
      supportsImageInput: true,
      agent: 'codex',
      async observe(publish) {
        publishCodex = publish;
        return () => {};
      },
      async list() {
        return [codexSession];
      },
      async lookup(id) {
        assert.equal(id, nativeId);
        return codexSession;
      },
      async inspectApprovals(id) {
        assert.equal(id, nativeId);
        inspections++;
        return pending;
      },
      async decideApproval(id, key, decision) {
        assert.equal(id, nativeId);
        const item = pending.find((card) => card.key === key);
        if (!item) throw new PierError('stale_request', '原会话已处理这项请求', 409);
        assert.ok(item.choices.includes(decision));
        decisions.push(decision);
        pending = pending.filter((card) => card.key !== key);
      },
      async read(id) {
        assert.equal(id, nativeId);
        if (delayRead) {
          delayRead = false;
          reading.resolve();
          await finishRead.promise;
          oldReadEnded.resolve();
        }
        return {
          canReview: true,
          canConfigureReply: true,
          lastReplyModel: 'original/model-id',
          session: codexSession,
          access: { mode: 'reply' },
          messages: history.slice(),
        };
      },
      async replyModels() {
        return {
          models: [
            {
              id: 'fixture-model',
              name: 'Fixture Model',
              efforts: [
                { id: 'medium', description: '' },
                { id: 'high', description: '' },
              ],
              defaultEffort: 'medium',
              acceptsImages: true,
            },
            { id: 'text-model', name: 'Text Model', efforts: [] },
          ],
        };
      },
      async permissionModes() {
        return [
          { id: 'ask-user', label: '请求批准', description: '由你审批' },
          { id: 'auto-review', label: '帮我批准', description: '自动评审' },
          {
            id: 'full-access',
            label: '完全访问',
            description: '无需逐项授权',
            requiresConfirmation: true,
          },
        ];
      },
      async send(id, text, images, settings, context) {
        assert.equal(id, nativeId);
        if (text === '验证失败后保留')
          throw new PierError('fixture_rejected', '原生客户端拒绝了消息', 409);
        if (text === '验证结果未知') throw new PierError('delivery_unknown', '未收到原生回执', 502);
        sent.push(text);
        sentImages.push(images?.length ?? 0);
        sentSettings.push(settings);
        inflightRequestId = context?.requestId;
        publishStream = context?.onStream;
        sendProgress.resolve();
        await finishSend.promise;
        if (!history.some((message) => message.id === 'c2'))
          history.push({ id: 'c2', role: 'user', text, sourceMessageId: context?.requestId });
        history.push({
          id: 'c3',
          sourceMessageId: assistantId,
          turnId: context?.requestId,
          role: 'assistant',
          text: '按月份完成分组。',
        });
        publishStream?.({ type: 'complete', messageId: 'fixture:0', sourceMessageId: assistantId });
        return { nativeId, turnId: 'turn-fixture' };
      },
    };
    const state = await mkdtemp(join(tmpdir(), 'pier-web-'));
    const journal = new SendJournal(state);
    const service = new PierService(
      [
        { adapter: claude, source: 'A' },
        { adapter: codex, source: 'B' },
      ],
      (s) => s.cwd === project,
    );
    const server = buildServer({
      journal,
      service,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    let browser;
    try {
      const address = await server.listen({ host: '127.0.0.1', port: 0 });
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        headless: true,
      });
      const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
      page.setDefaultTimeout(8000);
      const scriptErrors: string[] = [];
      page.on('pageerror', (e) => scriptErrors.push(e.message));
      await page.goto(address);
      await page.getByRole('heading', { name: '登录会话工作区' }).waitFor();
      await page.getByLabel('工作区密码').waitFor();
      assert.equal(await page.getByTestId('session-row').count(), 0);
      const invite = journal.issueAccessLink();
      const authorizedLink = address + '/?open=1#invite=' + invite;
      await page.goto(authorizedLink);
      const row = (title: string) => page.getByTestId('session-row').filter({ hasText: title });
      await page.getByTestId('home-composer').waitFor();
      await row('登录排查').click();
      await page.getByTestId('read-only').getByText('原执行端未连接').waitFor();
      assert.ok(!page.url().includes(journal.token));
      assert.ok(!page.url().includes(invite));
      assert.equal(new URL(page.url()).searchParams.has('open'), false);
      const secondTab = await browser.newPage();
      await secondTab.goto(authorizedLink);
      await secondTab
        .getByRole('alert')
        .getByText('这个授权链接已使用或已过期，请打开新的授权链接。')
        .waitFor();
      assert.equal(await secondTab.getByTestId('session-row').count(), 0);
      await secondTab.close();
      assert.equal(await page.getByTestId('reply-input').count(), 0);

      await row('报表修改').click();
      await observed(reading.promise, 'Codex read started');
      await row('登录排查').click();
      finishRead.resolve();
      await observed(oldReadEnded.promise, 'old read released');
      await page.getByText('登录记录在这里。', { exact: true }).waitFor();
      assert.equal(await page.getByTestId('thread-title').innerText(), '登录排查');
      const selectedSession = new URL(page.url()).hash;
      await openSessionMenu(page);
      await page.getByRole('link', { name: '用 Vue 版查看' }).click();
      await page.getByRole('heading', { name: '登录排查' }).waitFor();
      await page.getByText('登录记录在这里。', { exact: true }).waitFor();
      assert.equal(new URL(page.url()).pathname, '/vue/');
      assert.equal(new URL(page.url()).hash, selectedSession);
      await page.getByRole('link', { name: '前往工作区续聊' }).click();
      await page.getByTestId('thread-title').filter({ hasText: '登录排查' }).waitFor();
      assert.equal(new URL(page.url()).hash, selectedSession);

      assert.equal(await page.getByText('报表已经分组。', { exact: true }).count(), 0);

      await row('报表修改').click();
      const input = page.getByTestId('reply-input');
      await input.fill('按月份分组');
      const photo = {
        name: 'report.png',
        mimeType: 'image/png',
        buffer: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC',
          'base64',
        ),
      };
      await page.getByLabel('选择回复图片').setInputFiles(photo);
      await page.getByAltText('report.png', { exact: true }).waitFor();
      await page.reload();
      await page.getByAltText('report.png', { exact: true }).waitFor();
      await page.getByRole('button', { name: '移除 report.png' }).click();
      await page.getByAltText('report.png', { exact: true }).waitFor({ state: 'detached' });
      await page.getByLabel('选择回复图片').setInputFiles(photo);
      await page.getByAltText('report.png', { exact: true }).waitFor();
      await row('登录排查').click();
      await page.getByTestId('read-only').waitFor();
      await row('报表修改').click();
      assert.equal(await editorValue(input), '按月份分组');
      const picker = page.getByTestId('composer-exec-trigger');
      assert.match(await picker.innerText(), /original\/model-id/);
      await picker.click();
      const execPanel = page.getByTestId('execution-panel');
      await execPanel.getByText('上次使用的模型 · original/model-id', { exact: true }).waitFor();
      const search = execPanel.getByRole('searchbox', { name: '搜索模型' });
      await search.fill('Text');
      await search.press('ArrowDown');
      await page.keyboard.press('Enter');
      await execPanel.getByText('该模型没有可选的思考深度。').waitFor();
      await execPanel.getByRole('button', { name: '恢复沿用会话设置' }).click();
      assert.equal(
        await execPanel.getByRole('button', { name: 'Text Model' }).getAttribute('aria-pressed'),
        'false',
      );
      await search.fill('fixture-model');
      await execPanel.getByRole('button', { name: 'Fixture Model' }).click();
      await execPanel.getByRole('button', { name: '高', exact: true }).click();
      const permissions = execPanel.getByRole('menu', { name: '权限模式选项' });
      await permissions.getByRole('menuitemradio', { name: /帮我批准/ }).waitFor();
      await permissions.getByRole('menuitemradio', { name: /请求批准/ }).click();
      await page.keyboard.press('Escape');
      await execPanel.waitFor({ state: 'hidden' });
      assert.match(await picker.innerText(), /Fixture Model\s*高/);
      assert.match(await picker.innerText(), /请求批准/);
      const authorReply = page.waitForResponse(
        (res) => res.request().method() === 'POST' && res.url().endsWith('/messages'),
      );
      await page.getByTestId('send').click();
      await observed(sendProgress.promise, 'Codex send started');
      await page
        .getByTestId('submission-preview')
        .getByText('正在提交，等待原生会话确认')
        .waitFor();
      const waitingForReply = page
        .getByRole('status')
        .getByText('等待 Agent 回复…', { exact: true });
      assert.equal(
        await waitingForReply.count(),
        0,
        'a pending submission has no confirmed reply to wait for',
      );
      assert.equal(await page.getByText('等待本轮结果…', { exact: true }).count(), 0);
      assert.equal(await editorValue(input), '', 'submitted text leaves the input immediately');
      assert.equal(await input.isDisabled(), true);
      assert.equal(await input.getAttribute('placeholder'), '');
      assert.equal(await page.getByTestId('submission-preview').getByText('按月份分组').count(), 1);
      await page.getByTestId('submission-preview').getByAltText('report.png').waitFor();
      assert.ok(inflightRequestId && publishCodex);
      history.push({
        id: 'c2',
        role: 'user',
        text: '按月份分组',
        sourceMessageId: inflightRequestId,
      });
      publishCodex({ nativeId, scope: 'messages' });
      await page.getByTestId('transcript').getByText('按月份分组', { exact: true }).waitFor();
      await page.getByTestId('submission-preview').waitFor({ state: 'detached' });
      await waitingForReply.waitFor();
      await page.getByPlaceholder('可以先写下一条消息…').waitFor();
      assert.equal(await input.isEnabled(), true);
      assert.equal(
        await page.getByTestId('transcript').getByText('按月份分组', { exact: true }).count(),
        1,
      );
      assert.ok(publishStream);
      publishStream({ type: 'start', messageId: 'fixture:0' });
      publishStream({ type: 'delta', messageId: 'fixture:0', text: '按月份' });
      await page.getByTestId('transcript').getByText('按月份', { exact: true }).waitFor();
      await waitingForReply.waitFor({ state: 'detached' });
      await page.getByText('输出尚待原生记录确认').waitFor();
      publishStream({ type: 'delta', messageId: 'fixture:0', text: '完成分组。' });
      await page.getByTestId('transcript').getByText('按月份完成分组。', { exact: true }).waitFor();
      await row('登录排查').click();
      await page.getByTestId('read-only').waitFor();
      finishSend.resolve();
      assert.equal((await authorReply).status(), 200);
      assert.deepEqual(sent, ['按月份分组']);
      assert.deepEqual(sentImages, [1]);
      assert.deepEqual(sentSettings, [
        { model: 'fixture-model', effort: 'high', permissionMode: 'ask-user' },
      ]);
      assert.equal(await page.getByTestId('thread-title').innerText(), '登录排查');
      assert.equal(await page.getByText('按月份完成分组。', { exact: true }).count(), 0);

      await row('报表修改').click();
      await page.getByTestId('transcript').getByText('按月份完成分组。', { exact: true }).waitFor();
      assert.equal(await editorValue(input), '');
      assert.match(await picker.innerText(), /Fixture Model\s*高/);
      codexSession.activity = { state: 'waiting-approval' };
      await page.reload();
      await page.getByTestId('transcript').getByText('按月份完成分组。', { exact: true }).waitFor();
      assert.equal(await page.getByTestId('thread-title').innerText(), '报表修改');

      const inspect = page.getByTestId('inspect-approvals');
      await inspect.waitFor();
      assert.equal(inspections, 0);
      await page.getByTestId('thread-alert').click();
      assert.ok(await inspect.evaluate((el) => document.activeElement === el));
      await inspect.click();
      const modification = page.getByTestId('approval-card').filter({ hasText: '更新报表' });
      await modification
        .getByText('修改 /tmp/pier-browser-project/report.json', { exact: true })
        .waitFor();
      await page.getByTestId('thread-alert').click();
      assert.ok(await modification.evaluate((el) => el.contains(document.activeElement)));
      await modification.getByRole('button', { name: '允许这一次' }).click();
      await page
        .getByText('已将“允许这一次”的决定发回原会话。执行结果请看后续对话记录。', { exact: true })
        .waitFor();
      assert.deepEqual(decisions, ['accept']);
      const configRequest = page.getByTestId('approval-card').filter({ hasText: '读取配置' });
      assert.equal(await configRequest.getByRole('button', { name: '允许这一次' }).count(), 0);
      pending = []; // The original client handled this request after the Web client inspected it.
      await configRequest.getByRole('button', { name: '拒绝' }).click();
      await page.getByRole('alert').filter({ hasText: '原会话已处理这项请求' }).waitFor();
      assert.equal(await page.getByTestId('approval-card').count(), 0);
      assert.equal(inspections, 1);
      assert.deepEqual(decisions, ['accept']);

      await input.fill('验证失败后保留');
      await page.getByTestId('send').click();
      await page.getByRole('alert').filter({ hasText: '原生客户端拒绝了消息' }).waitFor();
      assert.equal(
        await editorValue(input),
        '验证失败后保留',
        'failed submissions restore the original draft',
      );
      assert.equal(await input.isEnabled(), true);
      await input.fill('验证结果未知');
      await page.getByTestId('send').click();
      const unknown = page.getByRole('alert').filter({ hasText: '未收到原生回执' });
      await unknown.waitFor();
      assert.equal(await editorValue(input), '验证结果未知');
      await page.reload();
      await unknown.waitFor();
      assert.equal(await editorValue(input), '验证结果未知');
      await unknown.getByRole('button', { name: '已核对未送达，重新编辑' }).click();
      assert.equal(await editorValue(input), '验证结果未知');
      assert.equal(sent.length, 1, 'confirming an unknown delivery does not resend automatically');

      claudeState = 'occupied';
      assert.ok(publishClaude);
      publishClaude({ nativeId, scope: 'session' });
      await row('登录排查').click();
      const draft = page.getByTestId('reply-input');
      await draft.waitFor();
      await page.getByText('会话正在使用中，可先写草稿和设置下一次续聊；恢复后手动发送').waitFor();
      assert.equal(await page.getByTestId('read-only').count(), 0);
      await draft.fill('等待之后继续');
      await page.getByTestId('composer-exec-trigger').click();
      await page.getByRole('menuitemradio', { name: /自动接受编辑/ }).click();
      await page.keyboard.press('Escape');
      assert.equal(await page.getByTestId('composer-exec-trigger').isEnabled(), true);
      assert.ok(
        (await page.getByTestId('composer-exec-trigger').textContent())?.includes('自动接受编辑'),
      );
      assert.equal(await page.getByTestId('send').isDisabled(), true);
      claudeState = 'ready';
      publishClaude({ nativeId, scope: 'session' });
      await page
        .getByText('会话正在使用中，可先写草稿和设置下一次续聊；恢复后手动发送')
        .waitFor({ state: 'detached' });
      assert.equal(await editorValue(draft), '等待之后继续');
      assert.equal(await page.getByTestId('send').isEnabled(), true);
      assert.equal(sent.length, 1, 'the draft was not sent automatically');

      codexSession.activity = { state: 'idle' };
      claudeSession.activity = { state: 'waiting-input' };
      publishClaude({ nativeId, scope: 'session' });
      publishCodex({ nativeId, scope: 'session' });
      const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await mobile.goto(address + '/#token=' + encodeURIComponent(journal.token));
      await openMobileCompose(mobile);
      await mobile.getByTestId('home-composer').waitFor();
      await openMobileSessionList(mobile);
      await mobile.getByTestId('sidebar-filter-toggle').click();
      await mobile.getByRole('button', { name: 'Codex', exact: true }).click();
      await mobile.getByTestId('sidebar-filter-toggle').click();
      await mobile.getByTestId('active-filter-chips').getByText('Codex', { exact: true }).waitFor();
      assert.equal(await mobile.getByTestId('session-row').count(), 1);
      await mobile.getByTestId('session-row').click();
      await mobile.getByTestId('reply-input').waitFor();
      assert.equal(await mobile.getByTestId('session-row').isVisible(), false);
      assert.ok(
        await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      );
      const header = mobile.locator('.thread-head');
      await header.locator('.thread-attention-count').filter({ hasText: /^1$/ }).waitFor();
      assert.equal(await header.locator('button:visible').count(), 3);
      await openSessionMenu(mobile);
      assert.equal(await mobile.locator('.session-context').isVisible(), false);
      await mobile.getByTestId('thread-provider-badge').click();
      await mobile.getByTestId('providers-dialog').waitFor();
      await mobile.goBack();
      await mobile.getByTestId('providers-dialog').waitFor({ state: 'hidden' });
      await mobile.getByRole('button', { name: '会话列表' }).click();
      await mobile.getByTestId('session-row').waitFor();
      assert.deepEqual(scriptErrors, []);
    } finally {
      finishRead.resolve();
      finishSend.resolve();
      await browser?.close();
      await server.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);

test(
  'Failed attention states can be dismissed individually or in bulk, survive metadata updatedAt drift, exclude paused/stale history, and sync across clients',
  { timeout: 60_000 },
  async () => {
    const state = await mkdtemp(join(tmpdir(), 'ai-pier-attention-'));
    const journal = new SendJournal(state);
    const now = Date.now();
    const recentFailAtA = new Date(now - 2 * 60 * 60 * 1000).toISOString();
    const recentFailAtB = new Date(now - 60 * 60 * 1000).toISOString();
    const pausedAt = new Date(now - 30 * 60 * 1000).toISOString();
    const staleFailAt = new Date(now - 5 * 24 * 60 * 60 * 1000).toISOString();

    const failedA = '11111111-1111-4111-8111-111111111111';
    const failedB = '22222222-2222-4222-8222-222222222222';
    const pausedC = '33333333-3333-4333-8333-333333333333';
    const staleD = '44444444-4444-4444-8444-444444444444';
    const sessionA: NativeSession = {
      nativeId: failedA,
      title: '近期失败任务 A',
      cwd: '/tmp/proj-a',
      updatedAt: recentFailAtA,
      activity: { state: 'failed', since: recentFailAtA },
    };
    const sessionB: NativeSession = {
      nativeId: failedB,
      title: '近期失败任务 B',
      cwd: '/tmp/proj-b',
      updatedAt: recentFailAtB,
      activity: { state: 'failed', since: recentFailAtB },
    };
    const sessionPaused: NativeSession = {
      nativeId: pausedC,
      title: '手动暂停任务 C',
      cwd: '/tmp/proj-c',
      updatedAt: pausedAt,
      activity: { state: 'interrupted', since: pausedAt },
    };
    const sessionStale: NativeSession = {
      nativeId: staleD,
      title: '陈旧失败任务 D',
      cwd: '/tmp/proj-d',
      updatedAt: staleFailAt,
      activity: { state: 'failed', since: staleFailAt },
    };
    const allSessions = [sessionA, sessionB, sessionPaused, sessionStale];
    const mcp = journal.sessionMcp('S', () => ({}));
    mcp.remember(failedA, 'read-write');
    const adapter: Adapter = {
      agent: 'codex',
      pierMcpAccess: (id) => mcp.access(id),
      async list() {
        return allSessions;
      },
      async lookup(id) {
        return allSessions.find((s) => s.nativeId === id) ?? sessionA;
      },
      async read(id) {
        const session = allSessions.find((s) => s.nativeId === id) ?? sessionA;
        return {
          session,
          messages: [{ id: 'm1', role: 'user', text: session.title }],
          access: { mode: 'reply' },
          acceptsImages: false,
        };
      },
      async send() {
        return { nativeId: failedA };
      },
    };
    const service = new PierService([{ adapter, source: 'S' }], () => true);
    const server = buildServer({
      service,
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    const address = await server.listen({ host: '127.0.0.1', port: 0 });
    let browser;
    try {
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
      await page.goto(address + '/#token=' + encodeURIComponent(journal.token));

      // Unified chronological list (no 协作会话 section split), with 可协作 tag
      assert.equal(await page.getByRole('region', { name: '协作会话' }).count(), 0);
      await page
        .getByTestId('session-row')
        .filter({ hasText: '近期失败任务 A' })
        .getByText('可协作', { exact: true })
        .waitFor();
      // Manually paused session still displays its own 已中断 badge in the full list
      await page
        .getByTestId('session-row')
        .filter({ hasText: '手动暂停任务 C' })
        .getByText('已中断', { exact: true })
        .waitFor();

      // Collapsible filter tray opens smoothly with custom SelectMenu options
      await page.getByTestId('sidebar-filter-toggle').click();
      await page.getByTestId('sidebar-group-select').click();
      await page.getByRole('option', { name: /按项目/ }).click();
      await page.getByRole('region', { name: 'proj-a' }).waitFor();
      await page.getByTestId('sidebar-group-select').click();
      await page.getByRole('option', { name: /按时间/ }).click();
      await page.getByTestId('sidebar-filter-toggle').click();

      // Attention triage counts ONLY the 2 recent failed sessions (excludes paused C & stale >72h D)
      const attentionTab = page.locator('.triage-tab', { hasText: '待介入' });
      await attentionTab.getByText('2', { exact: true }).waitFor();
      await attentionTab.click();
      await page.getByTestId('attention-clear-bar').waitFor();
      assert.equal(
        await page.getByTestId('session-row').filter({ hasText: '手动暂停任务 C' }).count(),
        0,
      );
      assert.equal(
        await page.getByTestId('session-row').filter({ hasText: '陈旧失败任务 D' }).count(),
        0,
      );

      // Dismiss one individually
      await page
        .locator('.session-item', { hasText: '近期失败任务 A' })
        .getByTestId('session-dismiss-btn')
        .click();
      await attentionTab.getByText('1', { exact: true }).waitFor();

      // Clear remaining failed item via one-click batch clear
      await page.getByTestId('attention-clear-all').click();
      await page.getByText('暂无待介入会话。', { exact: true }).waitFor();
      await page.getByTestId('attention-dismissed-foot').waitFor();

      // Simulate Codex writing thread_settings_applied metadata (updatedAt advances while activity.since stays unchanged!)
      sessionA.updatedAt = new Date(now + 10_000).toISOString();

      // Open a brand new browser context (simulating another device) -> dismissals persist AND survive updatedAt drift!
      const secondContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const phone = await secondContext.newPage();
      await phone.goto(address + '/#token=' + encodeURIComponent(journal.token));
      await openMobileSessionList(phone);
      await phone.getByTestId('session-row').first().waitFor();
      await phone.locator('.triage-tab', { hasText: '待介入' }).click();
      await phone.getByText('暂无待介入会话。', { exact: true }).waitFor();

      // Now simulate a genuinely NEW failure on sessionA (activity.since advances!) -> MUST resurface!
      const newerFailAt = new Date(now + 20_000).toISOString();
      sessionA.activity = { state: 'failed', since: newerFailAt };
      sessionA.updatedAt = newerFailAt;
      await phone.getByRole('button', { name: '刷新', exact: true }).click();
      await phone.locator('.triage-tab', { hasText: '待介入' }).getByText('1').waitFor();
      await phone.getByTestId('session-row').filter({ hasText: '近期失败任务 A' }).waitFor();

      // Restore brings both failed items back cleanly
      await phone.getByTestId('attention-restore-all').click();
      await phone.locator('.triage-tab', { hasText: '待介入' }).getByText('2').waitFor();
      await phone.getByTestId('session-row').filter({ hasText: '近期失败任务 A' }).click();
      await phone.getByTestId('thread-alert').click();
      await phone.getByTestId('thread-dismiss-attention').click();
      await phone.getByTestId('thread-alert').waitFor({ state: 'detached' });
      await phone.locator('.thread-attention-count').filter({ hasText: /^1$/ }).waitFor();
      await secondContext.close();
    } finally {
      await browser?.close();
      await server.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);

test(
  'Web Transcript and Vue preview auto-load earlier history on upward scroll with zero-jump anchoring, circuit-breaker retry, session isolation, and short-viewport fallback',
  { timeout: 60_000 },
  async () => {
    const state = await mkdtemp(join(tmpdir(), 'pier-auto-earlier-'));
    const journal = new SendJournal(state);

    function makeTurnMessages(prefix: string, from: number, to: number) {
      const messages: Message[] = [];
      const turns: { id: string; status: 'completed' }[] = [];
      for (let i = from; i <= to; i++) {
        const turnId = `${prefix}-t${i}`;
        turns.push({ id: turnId, status: 'completed' });
        messages.push(
          {
            id: `${prefix}-u${i}`,
            turnId,
            role: 'user',
            text: `${prefix} 问题 #${i}：用于验证向上滚动自动加载更早历史消息与锚定稳定性的长文本段落。`,
          },
          {
            id: `${prefix}-a${i}`,
            turnId,
            role: 'assistant',
            phase: 'final_answer',
            text: `${prefix} 回复 #${i}：这段详细说明包含多行内容，确保单页对话高度远超视口。\n\n- 校验项 ${i}.1：首屏停在底部且不误触发\n- 校验项 ${i}.2：上滚接近顶部无感拉取上一页\n- 校验项 ${i}.3：插入旧消息前后视口位置零跳动`,
          },
        );
      }
      return { messages, turns };
    }

    const longAId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const longBId = 'bbbbbbbb-2222-4222-8222-222222222222';
    const shortId = 'cccccccc-3333-4333-8333-333333333333';
    const sessionA: NativeSession = {
      nativeId: longAId,
      title: '长历史会话 A',
      cwd: '/tmp/auto-earlier',
      updatedAt: '2026-12-16T10:03:00Z',
    };
    const sessionB: NativeSession = {
      nativeId: longBId,
      title: '长历史会话 B',
      cwd: '/tmp/auto-earlier',
      updatedAt: '2026-12-16T10:02:00Z',
    };
    const sessionShort: NativeSession = {
      nativeId: shortId,
      title: '极短首屏会话 C',
      cwd: '/tmp/auto-earlier',
      updatedAt: '2026-12-16T10:01:00Z',
    };

    const pageA3 = makeTurnMessages('A', 21, 30);
    const pageA2 = makeTurnMessages('A', 11, 20);
    const pageA1 = makeTurnMessages('A', 1, 10);
    const pageB2 = makeTurnMessages('B', 11, 20);
    const pageB1 = makeTurnMessages('B', 1, 10);
    const pageShortLatest = makeTurnMessages('C', 2, 2);
    const pageShortEarlier = makeTurnMessages('C', 1, 1);

    const historyCalls: { nativeId: string; before: string }[] = [];
    let failNextHistoryFor: { nativeId: string; before: string } | null = null;
    let historyDelayMs = 0;

    const allSessions = [sessionA, sessionB, sessionShort];
    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return allSessions;
      },
      async lookup(id) {
        return allSessions.find((s) => s.nativeId === id) ?? sessionA;
      },
      async read(id) {
        if (id === longAId) {
          return {
            session: sessionA,
            access: { mode: 'reply' },
            messages: pageA3.messages,
            turns: pageA3.turns,
            history: { before: 'a-page-2' },
          };
        }
        if (id === longBId) {
          return {
            session: sessionB,
            access: { mode: 'reply' },
            messages: pageB2.messages,
            turns: pageB2.turns,
            history: { before: 'b-page-1' },
          };
        }
        return {
          session: sessionShort,
          access: { mode: 'reply' },
          messages: pageShortLatest.messages,
          turns: pageShortLatest.turns,
          history: { before: 'c-page-1' },
        };
      },
      async readHistory(id, options) {
        historyCalls.push({ nativeId: id, before: options.before });
        if (historyDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, historyDelayMs));
        }
        if (
          failNextHistoryFor &&
          failNextHistoryFor.nativeId === id &&
          failNextHistoryFor.before === options.before
        ) {
          failNextHistoryFor = null;
          throw new PierError('history_read_failed', '历史分页读取失败，请重试', 502);
        }
        if (id === longAId && options.before === 'a-page-2') {
          return {
            source: sessionA,
            messages: pageA2.messages,
            turns: pageA2.turns,
            history: { before: 'a-page-1' },
          };
        }
        if (id === longAId && options.before === 'a-page-1') {
          return {
            source: sessionA,
            messages: pageA1.messages,
            turns: pageA1.turns,
            history: {},
          };
        }
        if (id === longBId && options.before === 'b-page-1') {
          return {
            source: sessionB,
            messages: pageB1.messages,
            turns: pageB1.turns,
            history: {},
          };
        }
        return {
          source: sessionShort,
          messages: pageShortEarlier.messages,
          turns: pageShortEarlier.turns,
          history: {},
        };
      },
      async send(id) {
        return { nativeId: id };
      },
    };

    const service = new PierService([{ adapter, source: 'S' }], () => true);
    const server = buildServer({
      service,
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    let browser;
    try {
      const address = await server.listen({ host: '127.0.0.1', port: 0 });
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        headless: true,
      });
      const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
      page.setDefaultTimeout(10_000);
      const scriptErrors: string[] = [];
      page.on('pageerror', (err) => scriptErrors.push(err.message));

      await page.goto(address + '/#token=' + encodeURIComponent(journal.token));
      await page.getByTestId('session-row').filter({ hasText: '长历史会话 A' }).click();
      const transcript = page.getByTestId('transcript');
      await transcript.getByText('A 回复 #30', { exact: false }).waitFor();
      await page.waitForTimeout(250);

      // 1) Initial load lands at bottom with ZERO false loadEarlier calls.
      const initialMetrics = await transcript.evaluate((el) => ({
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        distFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
      }));
      assert.ok(initialMetrics.scrollHeight > initialMetrics.clientHeight + 400);
      assert.ok(
        initialMetrics.distFromBottom < 32,
        `expected initial viewport at bottom, got distFromBottom=${initialMetrics.distFromBottom}`,
      );
      assert.equal(historyCalls.length, 0, 'initial load must not trigger readHistory');

      // 2) Scroll up to <= 240px WITHOUT clicking any button -> auto-loads Page 2 with zero jump.
      await transcript.evaluate((el) => {
        el.scrollTop = 420;
      });
      await page.waitForTimeout(100);
      assert.equal(historyCalls.length, 0, 'scrolling above threshold (>240px) must not trigger');

      // Record first visible message rect just before crossing the 240px threshold.
      historyDelayMs = 80;
      const beforePage2 = await transcript.evaluate((el) => {
        el.scrollTop = 180;
        const edge = el.getBoundingClientRect().top;
        for (const node of el.querySelectorAll<HTMLElement>('[data-message-id]')) {
          const rect = node.getBoundingClientRect();
          if (rect.height && rect.bottom > edge && rect.top >= edge) {
            return { id: node.dataset.messageId!, offset: rect.top - edge };
          }
        }
        return null;
      });
      assert.ok(beforePage2, 'expected an anchor message near top before loading page 2');

      await transcript.getByText('A 问题 #11', { exact: false }).waitFor();
      // Wait for settle frame and verify NO runaway chain-loading into page 1.
      await page.waitForTimeout(200);
      assert.deepEqual(historyCalls, [{ nativeId: longAId, before: 'a-page-2' }]);

      const afterPage2Offset = await transcript.evaluate((el, id) => {
        const edge = el.getBoundingClientRect().top;
        const node = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
        return node ? node.getBoundingClientRect().top - edge : null;
      }, beforePage2.id);
      assert.ok(afterPage2Offset !== null, 'anchor message must remain rendered');
      assert.ok(
        Math.abs(afterPage2Offset - beforePage2.offset) <= 2,
        `expected zero-jump anchor restoration on page 2, before=${beforePage2.offset}, after=${afterPage2Offset}`,
      );

      // 3) Simulate failure on page 1 -> circuit-breaker pauses auto-load and renders Retry button.
      failNextHistoryFor = { nativeId: longAId, before: 'a-page-1' };
      historyDelayMs = 40;
      await transcript.evaluate((el) => {
        el.scrollTop = 140;
      });
      await page.getByTestId('transcript-history-retry').waitFor();
      await page.getByRole('alert').filter({ hasText: '历史分页读取失败，请重试' }).waitFor();
      assert.equal(historyCalls.length, 2);

      // Scrolling near top while paused must NOT auto-retry in a loop.
      await transcript.evaluate((el) => {
        el.scrollTop = 200;
      });
      await transcript.evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.waitForTimeout(200);
      assert.equal(historyCalls.length, 2, 'circuit breaker must prevent retry loop near top');

      // Click Retry (visible at top of viewport) -> recovers and loads Page 1 cleanly to start of history with zero jump.
      const beforePage1 = await transcript.evaluate((el) => {
        const edge = el.getBoundingClientRect().top;
        for (const node of el.querySelectorAll<HTMLElement>('[data-message-id]')) {
          const rect = node.getBoundingClientRect();
          if (rect.height && rect.bottom > edge && rect.top >= edge) {
            return { id: node.dataset.messageId!, offset: rect.top - edge };
          }
        }
        return null;
      });
      assert.ok(beforePage1);

      await page.getByTestId('transcript-history-retry').click();
      await transcript.getByText('A 问题 #1：', { exact: false }).waitFor();
      await page.getByTestId('transcript-history').waitFor({ state: 'detached' });
      assert.equal(historyCalls.length, 3);

      const afterPage1Offset = await transcript.evaluate((el, id) => {
        const edge = el.getBoundingClientRect().top;
        const node = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
        return node ? node.getBoundingClientRect().top - edge : null;
      }, beforePage1.id);
      assert.ok(afterPage1Offset !== null);
      assert.ok(
        Math.abs(afterPage1Offset - beforePage1.offset) <= 2,
        `expected zero-jump anchor on retry recovery, before=${beforePage1.offset}, after=${afterPage1Offset}`,
      );

      // 4) Scroll A to very top (scrollTop = 0), then switch to Session B -> B MUST open at bottom with 0 false triggers.
      await transcript.evaluate((el) => {
        el.scrollTop = 0;
      });
      const callsBeforeSwitch = historyCalls.length;
      await page.getByTestId('session-row').filter({ hasText: '长历史会话 B' }).click();
      await transcript.getByText('B 回复 #20', { exact: false }).waitFor();
      await page.waitForTimeout(250);
      assert.equal(
        historyCalls.length,
        callsBeforeSwitch,
        'switching from top-scrolled Session A to Session B must not trigger Session B readHistory',
      );
      const bDistFromBottom = await transcript.evaluate(
        (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
      );
      assert.ok(bDistFromBottom < 32, 'Session B must start anchored at bottom');

      // Verify scroll-away & scroll-back error recovery on Session B.
      failNextHistoryFor = { nativeId: longBId, before: 'b-page-1' };
      historyDelayMs = 30;
      await transcript.evaluate((el) => {
        el.scrollTop = 120;
      });
      await page.getByTestId('transcript-history-retry').waitFor();
      assert.equal(historyCalls.length, callsBeforeSwitch + 1);
      // Scroll away past 240px to re-arm, then scroll back up into <= 240px -> recovers automatically.
      await transcript.evaluate((el) => {
        el.scrollTop = 500;
      });
      await page.waitForTimeout(80);
      await transcript.evaluate((el) => {
        el.scrollTop = 100;
      });
      await transcript.getByText('B 问题 #1：', { exact: false }).waitFor();
      assert.equal(historyCalls.length, callsBeforeSwitch + 2);

      // 5) Short non-scrollable viewport fallback: 0 auto-loads on open, lightweight clickable button works.
      const callsBeforeShort = historyCalls.length;
      await page.getByTestId('session-row').filter({ hasText: '极短首屏会话 C' }).click();
      await transcript.getByText('C 回复 #2', { exact: false }).waitFor();
      await page.waitForTimeout(200);
      assert.equal(
        historyCalls.length,
        callsBeforeShort,
        'short non-scrollable session must not auto-trigger readHistory',
      );
      const fallbackTrigger = page.getByTestId('transcript-history-trigger');
      await fallbackTrigger.waitFor();
      assert.equal(
        await page.getByTestId('transcript-history').getAttribute('data-state'),
        'manual',
      );
      assert.equal(await fallbackTrigger.innerText(), '查看更早的消息');
      await fallbackTrigger.click();
      await transcript.getByText('C 问题 #1：', { exact: false }).waitFor();
      assert.equal(historyCalls.length, callsBeforeShort + 1);

      // 6) Verify Vue preview (/vue/) also auto-loads on upward scroll with zero jump & retry.
      const callsBeforeVue = historyCalls.length;
      await page.getByTestId('session-row').filter({ hasText: '长历史会话 A' }).click();
      await transcript.getByText('A 回复 #30', { exact: false }).waitFor();
      await openSessionMenu(page);
      await page.getByRole('link', { name: '用 Vue 版查看' }).click();
      const vueBody = page.getByTestId('vue-preview-transcript');
      await vueBody.getByText('A 回复 #30', { exact: false }).waitFor();
      await page.waitForTimeout(250);
      assert.equal(
        historyCalls.length,
        callsBeforeVue,
        'Vue preview must not trigger readHistory on initial bottom load',
      );
      const vueBefore = await vueBody.evaluate((el) => {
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
      assert.ok(vueBefore);
      await vueBody.getByText('A 问题 #11', { exact: false }).waitFor();
      await page.waitForTimeout(150);
      assert.equal(historyCalls.length, callsBeforeVue + 1);
      const vueAfterOffset = await vueBody.evaluate((el, id) => {
        const edge = el.getBoundingClientRect().top;
        const node = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
        return node ? node.getBoundingClientRect().top - edge : null;
      }, vueBefore.id);
      assert.ok(vueAfterOffset !== null);
      assert.ok(
        Math.abs(vueAfterOffset - vueBefore.offset) <= 2,
        `expected zero-jump anchor in Vue preview, before=${vueBefore.offset}, after=${vueAfterOffset}`,
      );

      assert.deepEqual(scriptErrors, []);
    } finally {
      await browser?.close();
      await server.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);

test(
  'Web Transcript displays same-turnId multi-round final_answer wakeups independently on top for completed and live turns',
  { timeout: 60_000 },
  async () => {
    const state = await mkdtemp(join(tmpdir(), 'pier-multi-answer-web-'));
    const journal = new SendJournal(state);
    const iso = (s: number) => new Date(Date.UTC(2026, 4, 2, 10) + s * 1000).toISOString();

    const completedId = '11111111-aaaa-4111-8111-111111111111';
    const runningId = '22222222-bbbb-4222-8222-222222222222';
    const completedSession: NativeSession = {
      nativeId: completedId,
      title: '多轮唤醒已完成会话',
      cwd: '/tmp/multi-answer',
      updatedAt: '2026-12-16T10:10:00Z',
      activity: { state: 'idle' },
    };
    const runningSession: NativeSession = {
      nativeId: runningId,
      title: '多轮唤醒进行中会话',
      cwd: '/tmp/multi-answer',
      updatedAt: '2026-12-16T10:09:00Z',
      activity: { state: 'running', since: iso(80) },
    };
    const sessions = [completedSession, runningSession];

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return sessions;
      },
      async lookup(id) {
        return sessions.find((s) => s.nativeId === id) ?? completedSession;
      },
      async read(id) {
        if (id === runningId) {
          return {
            session: runningSession,
            access: { mode: 'reply' },
            turns: [{ id: 'turn-live', status: 'running', startedAt: iso(0) }],
            messages: [
              {
                id: 'live-u',
                turnId: 'turn-live',
                sourceMessageId: 'step-0',
                role: 'user',
                text: '持续跟踪后台构建',
                at: iso(0),
              },
              {
                id: 'live-t1',
                turnId: 'turn-live',
                role: 'tool',
                text: 'start-build',
                at: iso(1),
                completedAt: iso(24),
                presentation: { kind: 'tool', name: 'start-build', status: 'completed' },
              },
              {
                id: 'live-a1',
                turnId: 'turn-live',
                sourceMessageId: 'step-2',
                role: 'assistant',
                phase: 'final_answer',
                text: '阶段一正式回复：构建已启动，等待子任务回传',
                at: iso(25),
              },
              {
                id: 'live-t2',
                turnId: 'turn-live',
                role: 'tool',
                text: 'collect-logs',
                at: iso(80),
                presentation: { kind: 'tool', name: 'collect-logs', status: 'running' },
              },
            ],
          };
        }
        return {
          session: completedSession,
          access: { mode: 'reply' },
          turns: [{ id: 'turn-wake', status: 'completed', durationMs: 230_000 }],
          messages: [
            {
              id: 'wake-u',
              turnId: 'turn-wake',
              sourceMessageId: 'step-0',
              role: 'user',
              text: '派发三轮后台验证任务',
              at: iso(0),
            },
            {
              id: 'wake-t1',
              turnId: 'turn-wake',
              role: 'tool',
              text: 'dispatch-jobs',
              at: iso(2),
              completedAt: iso(29),
              presentation: { kind: 'tool', name: 'dispatch-jobs', status: 'completed' },
            },
            {
              id: 'wake-a1',
              turnId: 'turn-wake',
              sourceMessageId: 'step-2',
              role: 'assistant',
              phase: 'final_answer',
              text: '正式回复 1：已派发全部后台检查',
              at: iso(31),
            },
            {
              id: 'wake-t2',
              turnId: 'turn-wake',
              role: 'tool',
              text: 'summarize-worker-a',
              at: iso(90),
              completedAt: iso(148),
              presentation: { kind: 'tool', name: 'summarize-worker-a', status: 'completed' },
            },
            {
              id: 'wake-a2',
              turnId: 'turn-wake',
              sourceMessageId: 'step-4',
              role: 'assistant',
              phase: 'final_answer',
              text: '正式回复 2：第一批构建与测试通过',
              at: iso(150),
            },
            {
              id: 'wake-t3',
              turnId: 'turn-wake',
              role: 'tool',
              text: 'final-gate',
              at: iso(200),
              completedAt: iso(228),
              presentation: { kind: 'tool', name: 'final-gate', status: 'completed' },
            },
            {
              id: 'wake-a3',
              turnId: 'turn-wake',
              sourceMessageId: 'step-6',
              role: 'assistant',
              phase: 'final_answer',
              text: '正式回复 3：全部门禁已通过，可交付',
              at: iso(230),
            },
          ],
        };
      },
      async send() {
        return { nativeId: completedId };
      },
    };

    const service = new PierService([{ source: 'multi-answer-test', adapter }], () => true);
    const server = buildServer({
      service,
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    let browser;
    try {
      const origin = await server.listen({ host: '127.0.0.1', port: 0 });
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
      page.setDefaultTimeout(9000);
      const scriptErrors: string[] = [];
      page.on('pageerror', (err) => scriptErrors.push(err.message));

      await page.goto(origin + '/#token=' + encodeURIComponent(journal.token));
      await page.getByTestId('session-row').filter({ hasText: '多轮唤醒已完成会话' }).click();
      const transcript = page.getByTestId('transcript');
      await transcript.getByText('正式回复 3：全部门禁已通过，可交付').waitFor();
      // All 3 formal replies must be directly visible at top-level without expanding any disclosure.
      const exchanges = transcript.locator('.flow-exchange');
      assert.equal(await exchanges.count(), 3);
      await exchanges.nth(0).getByText('正式回复 1：已派发全部后台检查').waitFor();
      await exchanges.nth(1).getByText('正式回复 2：第一批构建与测试通过').waitFor();
      await exchanges.nth(2).getByText('正式回复 3：全部门禁已通过，可交付').waitFor();
      await exchanges.nth(0).getByRole('button', { name: '已工作 31s', exact: true }).waitFor();
      await exchanges.nth(1).getByRole('button', { name: '已工作 1m', exact: true }).waitFor();
      await exchanges.nth(2).getByRole('button', { name: '已工作 30s', exact: true }).waitFor();

      // Switch to live second-round wakeup session: reply 1 stays visible on top, round 2 shows live work.
      await page.getByTestId('session-row').filter({ hasText: '多轮唤醒进行中会话' }).click();
      await transcript.getByText('阶段一正式回复：构建已启动，等待子任务回传').waitFor();
      assert.equal(await exchanges.count(), 2);
      await exchanges.nth(0).getByRole('button', { name: '已工作 25s', exact: true }).waitFor();
      await exchanges
        .nth(1)
        .getByRole('button', { name: /正在工作.*已执行 1 步/ })
        .waitFor();

      assert.deepEqual(scriptErrors, []);
    } finally {
      await browser?.close();
      await server.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);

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
    let appliedReplySelection: ReplySettings | undefined;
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
          lastReplyModel: appliedReplySelection?.model ?? 'original/model-id',
          ...(appliedReplySelection && { replySelection: appliedReplySelection }),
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
        if (settings) appliedReplySelection = { ...appliedReplySelection, ...settings };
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
      await page.getByTestId('composer-access-notice').getByText('原执行端未连接').waitFor();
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
      assert.equal(await page.getByTestId('read-only').count(), 0);
      assert.equal(await page.getByTestId('reply-input').isEditable(), true);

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
      await page.getByLabel('选择图片或文件').setInputFiles(photo);
      await page.getByAltText('report.png', { exact: true }).waitFor();
      await page.reload();
      await page.getByAltText('report.png', { exact: true }).waitFor();
      await page.getByRole('button', { name: '移除 report.png' }).click();
      await page.getByAltText('report.png', { exact: true }).waitFor({ state: 'detached' });
      await page.getByLabel('选择图片或文件').setInputFiles(photo);
      await page.getByAltText('report.png', { exact: true }).waitFor();
      await row('登录排查').click();
      await page.getByTestId('composer-access-notice').waitFor();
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
      await page.getByTestId('submission-preview').getByText('发送中…').waitFor();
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
      assert.equal(await input.isDisabled(), false, 'personal workbench editor stays editable');
      assert.equal(await page.getByTestId('send').isDisabled(), true);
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
      await page.getByText('正在同步记录…').waitFor();
      publishStream({ type: 'delta', messageId: 'fixture:0', text: '完成分组。' });
      await page.getByTestId('transcript').getByText('按月份完成分组。', { exact: true }).waitFor();
      await row('登录排查').click();
      await page.getByTestId('composer-access-notice').waitFor();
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
      codexSession.activity = { state: 'idle' };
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
      await page.getByTestId('composer-delivery-pill').filter({ hasText: '仅排队' }).waitFor();
      assert.equal(await page.getByTestId('read-only').count(), 0);
      await draft.fill('等待之后继续');
      await page.getByTestId('composer-exec-trigger').click();
      await page.getByRole('menuitemradio', { name: /自动接受编辑/ }).click();
      await page.keyboard.press('Escape');
      assert.equal(await page.getByTestId('composer-exec-trigger').isEnabled(), true);
      assert.ok(
        (await page.getByTestId('composer-exec-trigger').textContent())?.includes('自动接受编辑'),
      );
      assert.equal(await page.getByTestId('send').isEnabled(), true);
      claudeState = 'ready';
      publishClaude({ nativeId, scope: 'session' });
      await page.getByText('会话正在使用中，仍可继续输入或尝试发送').waitFor({ state: 'detached' });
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
      await header.getByTestId('conversation-nav-trigger').waitFor();
      assert.equal(await header.locator('button:visible').count(), 4);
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

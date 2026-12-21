import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Locator } from 'playwright';
import { pickPierSelectOption, readPierSelectValue } from './helpers/pier-select.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  PierError,
  type Adapter,
  type Detail,
  type Message,
  type NativeChange,
  type NativeSession,
} from '../packages/core/src/index.ts';

type Turn = NonNullable<Detail['turns']>[number];
import { PierService } from '../packages/core/src/service.ts';
import { createMattersNextPlugin } from '../plugins/matters-next/src/index.ts';
import { editorValue } from './fixtures/editor.ts';
import { openMobileCompose, openMobileSessionList, openSessionMenu } from './helpers/mobile-nav.ts';

async function openEnvPanel(home: Locator) {
  const panel = home.getByTestId('home-env-panel');
  if (!(await panel.isVisible())) {
    await home.getByTestId('home-env-summary').click();
    await panel.waitFor({ state: 'visible' });
  }
  return panel;
}

async function closeEnvPanel(home: Locator) {
  const panel = home.getByTestId('home-env-panel');
  if (await panel.isVisible()) {
    await panel.getByRole('button', { name: '关闭', exact: true }).click();
    await panel.waitFor({ state: 'hidden' });
  }
}

async function setHomeCwd(home: Locator, cwd: string) {
  const panel = await openEnvPanel(home);
  const input = panel.getByTestId('new-session-cwd-input');
  await input.fill(cwd);
  await input.press('Escape');
  await closeEnvPanel(home);
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      LC_ALL: 'C',
      GIT_AUTHOR_NAME: 'Pier Test',
      GIT_AUTHOR_EMAIL: 'test@pier.local',
      GIT_COMMITTER_NAME: 'Pier Test',
      GIT_COMMITTER_EMAIL: 'test@pier.local',
    },
  }).trim();
}

interface StoredSession {
  session: NativeSession;
  messages: Message[];
  turns: Turn[];
}

function createFakeWorkspace(defaultCwd: string) {
  const sessions = new Map<string, StoredSession>();
  const createdCalls: Array<{ cwd: string; text: string; requestId?: string }> = [];
  let publish: ((change: NativeChange) => void) | undefined;
  let failNextDetailFor: string | null = null;
  let failNextCreatedDetail = false;
  let failNextCreate = false;
  let seq = 1;

  function addSession(opts: {
    nativeId?: string;
    title: string;
    cwd?: string;
    messages?: Message[];
    turns?: Turn[];
  }) {
    const nativeId = opts.nativeId ?? randomUUID();
    const now = new Date(Date.now() + seq++ * 1000).toISOString();
    const record: StoredSession = {
      session: {
        nativeId,
        title: opts.title,
        cwd: opts.cwd ?? defaultCwd,
        updatedAt: now,
        activity: { state: 'idle' },
      },
      messages: opts.messages ?? [
        { id: `u-${seq}`, turnId: `t-${seq}`, role: 'user', text: opts.title, at: now },
        { id: `a-${seq}`, turnId: `t-${seq}`, role: 'assistant', text: '已就绪。', at: now },
      ],
      turns: opts.turns ?? [{ id: `t-${seq}`, status: 'completed' }],
    };
    sessions.set(nativeId, record);
    return record;
  }

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportsImageInput: true,
    async permissionModes() {
      return [
        { id: 'full-access', label: '完全访问', description: '可直接读写' },
        { id: 'read-only', label: '只读模式', description: '仅读取和审查' },
      ];
    },
    async list() {
      return [...sessions.values()].map((r) => r.session);
    },
    async lookup(nativeId) {
      const rec = sessions.get(nativeId);
      if (!rec) throw new PierError('session_not_found', '会话不存在', 404);
      return rec.session;
    },
    async read(nativeId) {
      if (failNextDetailFor === nativeId) {
        failNextDetailFor = null;
        throw new PierError('fixture_detail_failed', '详情读取失败模拟', 502);
      }
      const rec = sessions.get(nativeId);
      if (!rec) throw new PierError('session_not_found', '会话不存在', 404);
      return {
        session: rec.session,
        messages: [...rec.messages],
        turns: [...rec.turns],
        access: { mode: 'reply' },
        replySelection: { permissionMode: 'full-access' },
      };
    },
    async create(cwd, text, _images, _settings, context) {
      if (failNextCreate) {
        failNextCreate = false;
        throw new PierError('fixture_create_failed', '创建失败模拟', 502);
      }
      const nativeId = randomUUID();
      createdCalls.push({ cwd, text, requestId: context?.requestId });
      const now = new Date(Date.now() + seq++ * 1000).toISOString();
      const turnId = `turn-create-${seq}`;
      const plainTitle = text.replace(/<pier-matter>[\s\S]*?<\/pier-matter>/g, '').trim();
      const record: StoredSession = {
        session: {
          nativeId,
          title: plainTitle.slice(0, 40) || '新会话',
          cwd,
          updatedAt: now,
          activity: { state: 'idle' },
        },
        messages: [
          {
            id: `u-${seq}`,
            turnId,
            role: 'user',
            text,
            at: now,
            sourceMessageId: context?.requestId,
          },
          {
            id: `a-${seq}`,
            turnId,
            role: 'assistant',
            text: '收到，已开始处理。',
            at: now,
          },
        ],
        turns: [{ id: turnId, status: 'completed' }],
      };
      sessions.set(nativeId, record);
      if (failNextCreatedDetail) {
        failNextCreatedDetail = false;
        failNextDetailFor = nativeId;
      }
      publish?.({ nativeId, scope: 'session' });
      return { nativeId, turnId };
    },
    async send(nativeId, text, _images, _settings, context) {
      const rec = sessions.get(nativeId);
      if (!rec) throw new PierError('session_not_found', '会话不存在', 404);
      const now = new Date(Date.now() + seq++ * 1000).toISOString();
      const turnId = `turn-send-${seq}`;
      rec.messages.push(
        {
          id: `u-${seq}`,
          turnId,
          role: 'user',
          text,
          at: now,
          sourceMessageId: context?.requestId,
        },
        {
          id: `a-${seq}`,
          turnId,
          role: 'assistant',
          text: '已按最新要求完成修改并通过检查。',
          at: now,
        },
      );
      rec.turns.push({ id: turnId, status: 'completed' });
      rec.session = { ...rec.session, updatedAt: now, activity: { state: 'idle' } };
      publish?.({ nativeId, scope: 'messages' });
      return { nativeId, turnId, clientMessageId: context?.requestId };
    },
    async observe(listener) {
      publish = listener;
      return () => {
        publish = undefined;
      };
    },
  };

  return {
    adapter,
    sessions,
    createdCalls,
    addSession,
    setFailNextCreatedDetail(flag: boolean) {
      failNextCreatedDetail = flag;
    },
    setFailNextCreate(flag: boolean) {
      failNextCreate = flag;
    },
    emitIdle(nativeId: string) {
      publish?.({ nativeId, scope: 'messages' });
    },
  };
}

test(
  'Version 2 minimal Home Composer works on desktop & mobile, preserves MarkdownEditor, toggles home.attention, hands off smoothly without resending on detail failure, and respects deep links',
  { timeout: 60_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-mn-home-'));
    const projectDir = join(state, 'demo-project');
    mkdirSync(projectDir, { recursive: true });
    t.after(() => rm(state, { recursive: true, force: true }));

    const fake = createFakeWorkspace(projectDir);
    const leadRec = fake.addSession({ title: '主控会话' });
    const workerRec = fake.addSession({ title: '待介入子会话' });

    const service = new PierService(
      [{ adapter: fake.adapter, source: 'mn-home-fixture' }],
      () => true,
    );
    const listed = (await service.list()).sessions;
    const leadId = listed.find((s) => s.nativeId === leadRec.session.nativeId)!.id;
    const workerId = listed.find((s) => s.nativeId === workerRec.session.nativeId)!.id;

    const journal = new SendJournal(state);
    const plugin = createMattersNextPlugin({ worktreeBase: join(state, 'worktrees') });
    const server = buildServer({
      journal,
      service,
      plugins: [plugin],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => server.close());
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const auth = { authorization: 'Bearer ' + journal.token };

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1280, height: 860 },
    });
    page.setDefaultTimeout(9000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // 1. Desktop landing on root -> directly shows Version 2 minimal Home Composer (no auto-select, no modal, no MCP checkbox, no device pill)
    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const home = page.getByTestId('home-composer');
    await home.waitFor();
    await home.getByRole('heading', { level: 1, name: '接下来推进什么？' }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal(await page.getByRole('checkbox', { name: /接入跨设备会话/ }).count(), 0);
    assert.equal(await page.getByTestId('new-session-device-select').count(), 0);
    // Pure whitespace above title when no urgent items exist
    assert.equal(await page.getByTestId('mn-home-attention').count(), 0);
    // Default home environment summary shows 自动归组
    await home.getByTestId('home-env-summary').getByText('自动归组', { exact: true }).waitFor();

    // 2. PR #3 MarkdownEditor works smoothly in Home Composer (live preview + smart list Enter does not submit)
    await home.locator('[data-markdown-editor="true"]').waitFor();
    const promptInput = home.getByLabel('首条消息');
    assert.equal(
      await promptInput.getAttribute('placeholder'),
      '输入问题、想法或任务，@ 可带入已有会话…',
    );
    await promptInput.click();
    await promptInput.pressSequentially('- 第一项');
    await promptInput.press('Enter');
    assert.equal(await editorValue(promptInput), '• 第一项\n- ');
    assert.equal(fake.createdCalls.length, 0, 'smart list Enter must not submit');

    // 3. Session deep-link stays on the target session
    await page.goto(`${base}/#session=${encodeURIComponent(leadId)}`);
    await page.getByTestId('thread-title').filter({ hasText: '主控会话' }).waitFor();
    assert.equal(await page.getByTestId('home-composer').count(), 0);

    // 4. First message submit: single create(), smooth preview handoff, and detail read failure stays on target session without resending
    await page.getByTestId('sidebar-new-chat').click();
    await home.waitFor();
    fake.setFailNextCreatedDetail(true);
    await setHomeCwd(home, projectDir);
    await promptInput.click();
    await promptInput.fill('验证首句平滑过渡且详情失败绝不重发');
    await home.getByTestId('home-send').click();

    // Stays on the newly created session, shows detail error alert + submission preview, and NEVER resends create()
    await page.getByRole('alert').filter({ hasText: '详情读取失败模拟' }).waitFor();
    await page
      .getByTestId('submission-preview')
      .getByText('验证首句平滑过渡且详情失败绝不重发')
      .waitFor();
    assert.ok(new URL(page.url()).hash.includes('session='));
    assert.equal(fake.createdCalls.length, 1, 'must call create exactly once');

    // Clicking Refresh recovers detail cleanly without resending
    await page.locator('.detail-error').getByRole('button', { name: '刷新' }).click();
    await page.getByTestId('transcript').getByText('验证首句平滑过渡且详情失败绝不重发').waitFor();
    assert.equal(fake.createdCalls.length, 1, 'refreshing failed detail must never resend create');

    // 5. Creating a needs-human delegation makes home.attention appear and jump straight to the waiting session
    const createdMatter = (
      await server.inject({
        method: 'POST',
        url: '/api/matters-next/matters',
        headers: auth,
        payload: { title: 'AI Pier' },
      })
    ).json().matter;
    await server.inject({
      method: 'POST',
      url: `/api/matters-next/sessions/${encodeURIComponent(leadId)}/assign`,
      headers: auth,
      payload: { matterId: createdMatter.id, role: 'coordinator', contextMode: 'collaborate' },
    });
    const del = (
      await server.inject({
        method: 'POST',
        url: '/api/matters-next/delegations',
        headers: auth,
        payload: {
          matterId: createdMatter.id,
          supervisorSessionId: leadId,
          childSessionId: workerId,
          goal: '确认快捷键方案',
        },
      })
    ).json().delegation;
    const escRes = await server.inject({
      method: 'POST',
      url: `/api/matters-next/delegations/${encodeURIComponent(del.id)}/review`,
      headers: auth,
      payload: {
        callerSessionId: leadId,
        reviewRev: del.reviewRev,
        decision: 'escalate',
        summary: '请确认 Cmd+K 归属方案',
        options: ['方案 A：优先回首页', '方案 B：优先聚焦搜索'],
        findings: [
          {
            level: 'blocking',
            title: '快捷键行为存在产品二选一分歧',
            location: 'apps/web/src/Sidebar.tsx:183',
            triggerPath: '在插件页按 Cmd+K 时需确认默认聚焦目标',
            fix: '确认后统一绑定全局快捷键分发优先级',
          },
        ],
      },
    });
    assert.equal(escRes.statusCode, 200);
    assert.equal(escRes.json().delegation.status, 'needs-human');

    await page.getByTestId('sidebar-new-chat').click();
    const attnBtn = page.getByTestId('mn-home-attention');
    await attnBtn.waitFor();
    assert.match((await attnBtn.textContent()) ?? '', /有 1 件事等你确认/);
    await attnBtn.click();
    await page.getByTestId('thread-title').filter({ hasText: '待介入子会话' }).waitFor();
    const needsHumanBanner = page.getByTestId('mn-thread-banner');
    await needsHumanBanner.getByTestId('mn-delegation-status').getByText('待介入').waitFor();
    await needsHumanBanner
      .getByTestId('mn-escalation-reason')
      .getByText('请确认 Cmd+K 归属方案')
      .waitFor();
    await needsHumanBanner
      .getByTestId('mn-blocking-list')
      .getByText('快捷键行为存在产品二选一分歧')
      .waitFor();
    await needsHumanBanner.getByTestId('mn-btn-resume').waitFor();
    await needsHumanBanner.getByTestId('mn-btn-takeover').waitFor();
    await needsHumanBanner.getByTestId('mn-btn-cancel').waitFor();

    // 6. Mobile 390x844 (light & dark): the list root pushes the Home Composer with zero overflow, back returns to the list
    const mobile = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
    });
    mobile.setDefaultTimeout(9000);
    t.after(() => mobile.close());
    await mobile.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await openMobileCompose(mobile);
    await mobile.getByTestId('home-composer').waitFor();
    await mobile.getByTestId('mn-home-attention').waitFor();
    assert.ok(
      await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      'mobile light home composer has zero horizontal overflow',
    );
    // The theme action lives in the mobile More page; leave Compose, switch, then re-enter it in dark.
    await openMobileSessionList(mobile);
    await mobile.getByTestId('mobile-tab-more').click();
    await mobile.getByTestId('mobile-more-page').waitFor();
    await mobile.getByRole('button', { name: '切换到深色模式' }).click();
    await mobile.getByTestId('mobile-tab-console').click();
    await mobile.locator('.app-frame[data-mobile-layer="list"]').waitFor();
    await openMobileCompose(mobile);
    await mobile.getByTestId('home-composer').waitFor();
    assert.ok(
      await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      'mobile dark home composer has zero horizontal overflow',
    );
    await openMobileSessionList(mobile);
    await mobile.getByTestId('mn-matter-tree').waitFor();
    await mobile.getByTestId('session-row').filter({ hasText: '主控会话' }).click();
    await mobile.getByTestId('thread-title').filter({ hasText: '主控会话' }).waitFor();
    assert.ok(
      await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      'mobile dark thread has zero horizontal overflow',
    );

    assert.deepEqual(pageErrors, [], 'zero uncaught page errors');
  },
);

test(
  'matters-next 4-state sidebar, 2-choice manual worker creation, thread.top takeover/resume, revising blocking list, completed collapsible suggestions, and worktree safe cleanup',
  { timeout: 60_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-mn-ui-'));
    const repoDir = join(state, 'sample-repo');
    mkdirSync(repoDir, { recursive: true });
    t.after(() => rm(state, { recursive: true, force: true }));

    // Initialize a real Git repo so dispatched worker gets a real managed worktree.
    git(repoDir, 'init');
    git(repoDir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    writeFileSync(join(repoDir, 'README.md'), '# Sample\n');
    git(repoDir, 'add', 'README.md');
    git(repoDir, 'commit', '-m', 'init');

    const fake = createFakeWorkspace(repoDir);
    const leadRec = fake.addSession({ title: '主控 · 核心体验', cwd: repoDir });
    const revisingRec = fake.addSession({ title: '修订中子会话', cwd: repoDir });
    const filedRec = fake.addSession({ title: '仅归类备忘', cwd: repoDir });
    const standaloneRec = fake.addSession({ title: '独立调研会话', cwd: repoDir });

    const service = new PierService(
      [{ adapter: fake.adapter, source: 'mn-ui-fixture' }],
      () => true,
    );
    const listed = (await service.list()).sessions;
    const leadId = listed.find((s) => s.nativeId === leadRec.session.nativeId)!.id;
    const revisingId = listed.find((s) => s.nativeId === revisingRec.session.nativeId)!.id;
    const filedId = listed.find((s) => s.nativeId === filedRec.session.nativeId)!.id;
    const standaloneId = listed.find((s) => s.nativeId === standaloneRec.session.nativeId)!.id;

    const journal = new SendJournal(state);
    const plugin = createMattersNextPlugin({ worktreeBase: join(state, 'worktrees') });
    const server = buildServer({
      journal,
      service,
      plugins: [plugin],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => server.close());
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const auth = { authorization: 'Bearer ' + journal.token };

    // Seed matter, coordinator, organize-only session, revising delegation, and dispatched worktree delegation.
    const matter = (
      await server.inject({
        method: 'POST',
        url: '/api/matters-next/matters',
        headers: auth,
        payload: { title: 'AI Pier' },
      })
    ).json().matter;
    await server.inject({
      method: 'POST',
      url: `/api/matters-next/sessions/${encodeURIComponent(leadId)}/assign`,
      headers: auth,
      payload: { matterId: matter.id, role: 'coordinator', contextMode: 'collaborate' },
    });
    await server.inject({
      method: 'POST',
      url: `/api/matters-next/sessions/${encodeURIComponent(filedId)}/assign`,
      headers: auth,
      payload: { matterId: matter.id, role: 'member', contextMode: 'organize' },
    });

    // 1. Revising delegation: create -> enters reviewing -> revise with blocking finding -> autoRounds = 1 (active/revising)
    const revDel = (
      await server.inject({
        method: 'POST',
        url: '/api/matters-next/delegations',
        headers: auth,
        payload: {
          matterId: matter.id,
          supervisorSessionId: leadId,
          childSessionId: revisingId,
          goal: '修补边界校验',
        },
      })
    ).json().delegation;
    assert.equal(revDel.status, 'reviewing');
    const afterRevise = (
      await server.inject({
        method: 'POST',
        url: `/api/matters-next/delegations/${encodeURIComponent(revDel.id)}/review`,
        headers: auth,
        payload: {
          callerSessionId: leadId,
          reviewRev: revDel.reviewRev,
          decision: 'revise',
          summary: '空路径输入仍会崩溃，需要修复。',
          findings: [
            {
              level: 'blocking',
              title: '空目录提交触发未捕获异常',
              location: 'src/form.ts:42',
              triggerPath: '清空工作目录后直接按 Enter 提交',
              fix: '在 submit 前拦截空路径并展示校验提示',
            },
          ],
        },
      })
    ).json().delegation;
    assert.equal(afterRevise.autoRounds, 1);

    // 2. Dispatched worktree delegation -> completed with optional suggestion + unmerged commit in worktree
    const dispatched = (
      await server.inject({
        method: 'POST',
        url: '/api/matters-next/dispatch',
        headers: auth,
        payload: {
          matterId: matter.id,
          supervisorSessionId: leadId,
          goal: '完成工作副本隔离功能',
          cwd: repoDir,
          mode: 'work',
          worktree: 'auto',
        },
      })
    ).json();
    const wtDel = dispatched.delegation;
    assert.equal(wtDel.worktreeManaged, true);
    assert.ok(wtDel.worktreePath && wtDel.worktreeBranch?.startsWith('pier/'));
    // Add an unmerged commit inside the managed worktree.
    writeFileSync(join(wtDel.worktreePath, 'feature.txt'), 'done\n');
    git(wtDel.worktreePath, 'add', 'feature.txt');
    git(wtDel.worktreePath, 'commit', '-m', 'add feature');

    // Accept the worktree delegation with 1 optional suggestion.
    const accepted = (
      await server.inject({
        method: 'POST',
        url: `/api/matters-next/delegations/${encodeURIComponent(wtDel.id)}/review`,
        headers: auth,
        payload: {
          callerSessionId: leadId,
          reviewRev: wtDel.reviewRev,
          decision: 'accept',
          summary: '核心功能已达标，验收通过。',
          findings: [
            {
              level: 'suggestion',
              title: '可将常量提取到顶部配置块',
              location: 'src/worktree.ts:12',
              triggerPath: '后续扩展多仓库策略时更易维护',
              fix: '提取 DEFAULT_PREFIX 常量',
            },
          ],
        },
      })
    ).json().delegation;
    assert.equal(accepted.status, 'completed');

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1280, height: 860 },
    });
    page.setDefaultTimeout(9000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const tree = page.getByTestId('mn-matter-tree');
    await tree.waitFor();

    // Verify 4-state sidebar terminology (no legacy 成员 / 协作子会话)
    const sidebarText = (await page.locator('.sidebar').textContent()) ?? '';
    assert.ok(sidebarText.includes('AI Pier'));
    assert.ok(sidebarText.includes('主控'));
    assert.ok(sidebarText.includes('仅归类'));
    assert.ok(sidebarText.includes('独立调研会话'));
    assert.equal(sidebarText.includes('协作子会话'), false);
    assert.equal(sidebarText.includes('成员'), false);

    // 3. Revising thread banner: blocking findings list + explicit Take over -> Resume
    await page.getByTestId('session-row').filter({ hasText: '修订中子会话' }).click();
    const banner = page.getByTestId('mn-thread-banner');
    await banner.waitFor();
    assert.match(
      (await banner.getByTestId('mn-delegation-status').textContent()) ?? '',
      /第 1\/20 轮/,
    );
    await banner.getByTestId('mn-blocking-toggle').click();
    const blockingList = banner.getByTestId('mn-blocking-list');
    await blockingList.getByText('空目录提交触发未捕获异常').waitFor();
    await blockingList.getByText(/清空工作目录后直接按 Enter 提交/).waitFor();

    await page.getByTestId('mn-header-matter').getByText('托管中', { exact: true }).waitFor();
    await banner.getByTestId('mn-btn-takeover').click();
    await banner
      .getByTestId('mn-delegation-status')
      .getByText('已人工接管', { exact: true })
      .waitFor();
    await page.getByTestId('mn-header-matter').getByText('已接管', { exact: true }).waitFor();
    await banner.getByTestId('mn-btn-resume').click();
    await banner.getByTestId('mn-btn-takeover').waitFor();
    await page.getByTestId('mn-header-matter').getByText('托管中', { exact: true }).waitFor();

    // 4. Completed worktree session: collapsed optional suggestion + worktree cleanup rejection -> merge -> cleanup success
    await page.getByTestId(`mn-history-toggle-${matter.id}`).click();
    await page.getByTestId('session-row').filter({ hasText: '完成工作副本隔离功能' }).click();
    await banner.getByTestId('mn-delegation-status').getByText('已验收', { exact: true }).waitFor();
    await page.getByTestId('mn-header-matter').getByText('已验收', { exact: true }).waitFor();
    assert.equal(await banner.getByTestId('mn-suggestions-list').count(), 0);
    await banner.getByTestId('mn-suggestions-toggle').getByText('查看 1 条可选优化建议').waitFor();
    await banner.getByTestId('mn-suggestions-toggle').click();
    await banner.getByTestId('mn-suggestions-list').getByText('可将常量提取到顶部配置块').waitFor();

    await banner.getByTestId('mn-worktree-badge').getByText(wtDel.worktreeBranch).waitFor();
    // Unmerged commit -> cleanup rejected with clear error message
    await banner.getByTestId('mn-btn-cleanup-worktree').click();
    await banner
      .getByTestId('mn-worktree-error')
      .getByText(/尚未合入/)
      .waitFor();
    assert.equal(existsSync(wtDel.worktreePath), true);

    // Merge into main -> cleanup succeeds and removes worktree
    git(repoDir, 'merge', '--ff-only', wtDel.worktreeBranch);
    await banner.getByTestId('mn-btn-cleanup-worktree').click();
    await banner.getByTestId('mn-worktree-cleaned').waitFor();
    assert.equal(existsSync(wtDel.worktreePath), false);

    // 5. MatterDrawer 2-choice manual worker creation -> Home Composer context pill + auto-extracted goal -> single-tx binding & delegation
    await page.getByTestId(`mn-matter-new-${matter.id}`).click();
    const drawer = page.getByTestId('mn-drawer');
    await drawer.waitFor();
    await drawer.getByTestId('mn-choice-coordinator').waitFor();
    await drawer.getByTestId('mn-choice-worker').click();
    assert.equal(await readPierSelectValue(drawer.getByTestId('mn-supervisor-select')), leadId);
    await drawer.getByTestId('mn-start-session-btn').click();
    await drawer.waitFor({ state: 'detached' });

    const home = page.getByTestId('home-composer');
    await home.waitFor();
    assert.match(
      (await home.getByTestId('home-env-summary').textContent()) ?? '',
      /AI Pier · 由「主控 · 核心体验」托管/,
    );
    await setHomeCwd(home, repoDir);
    const promptInput = home.getByLabel('首条消息');
    await promptInput.click();
    await promptInput.fill('修补移动端导航抽屉滚动穿透\n补充 Playwright 回归断言');
    // Auto-extracted editable goal matches first sentence!
    const workerEnvPanel = await openEnvPanel(home);
    assert.equal(
      await workerEnvPanel.getByTestId('mn-home-goal-input').inputValue(),
      '修补移动端导航抽屉滚动穿透',
    );
    await closeEnvPanel(home);
    await home.getByTestId('home-send').click();

    // Lands directly in the new delegated thread with active/reviewing delegation banner!
    await page.getByTestId('mn-thread-banner').waitFor();
    assert.match(
      (await page.getByTestId('mn-thread-banner').textContent()) ?? '',
      /主控 · 核心体验/,
    );

    const delegations = (
      await server.inject({ url: '/api/matters-next/delegations', headers: auth })
    ).json().delegations as Array<{ goal: string; supervisorSessionId: string }>;
    assert.ok(
      delegations.some(
        (d) => d.goal === '修补移动端导航抽屉滚动穿透' && d.supervisorSessionId === leadId,
      ),
      'manual worker creation binds and creates delegation in one transaction',
    );

    // Ensure standalone session remained standalone
    const standaloneCheck = await server.inject({
      url: `/api/matters-next/sessions/${encodeURIComponent(standaloneId)}/context`,
      headers: auth,
    });
    assert.equal(standaloneCheck.statusCode, 404);

    assert.deepEqual(pageErrors, [], 'zero uncaught page errors');
  },
);

test(
  'matters-next settings.plugin persists auto-group toggle, granularity, and cascading dispatchProfiles, and drawer supports bootstrap',
  { timeout: 45_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-mn-settings-'));
    const projectDir = join(state, 'proj');
    mkdirSync(projectDir, { recursive: true });
    t.after(() => rm(state, { recursive: true, force: true }));

    const fake = createFakeWorkspace(projectDir);
    fake.addSession({ title: '种子会话', cwd: projectDir });

    let codexCatalogCalls = 0;
    const codexAdapter: Adapter = {
      ...fake.adapter,
      async createModels() {
        codexCatalogCalls += 1;
        return {
          controls: { model: true, effort: true },
          models: [
            {
              id: 'gpt-5-codex',
              name: 'GPT-5 Codex',
              efforts: [
                { id: 'low', description: '' },
                { id: 'medium', description: '' },
                { id: 'high', description: '' },
                { id: 'xhigh', description: '' },
              ],
              defaultEffort: 'medium',
            },
            {
              id: 'gpt-5-mini',
              name: 'GPT-5 Mini',
              efforts: [
                { id: 'low', description: '' },
                { id: 'medium', description: '' },
              ],
              defaultEffort: 'low',
            },
          ],
        };
      },
    };

    const claudeAdapter: Adapter = {
      agent: 'claude',
      async createModels() {
        return {
          controls: { model: true, effort: true },
          current: { model: 'claude-opus' },
          models: [
            {
              id: 'claude-opus',
              name: 'Claude Opus',
              isDefault: true,
              efforts: [
                { id: 'medium', description: '' },
                { id: 'high', description: '' },
                { id: 'max', description: '' },
              ],
              defaultEffort: 'high',
            },
            {
              id: 'claude-haiku',
              name: 'Claude Haiku',
              efforts: [],
            },
          ],
        };
      },
      async create() {
        return { nativeId: randomUUID() };
      },
      async list() {
        return [];
      },
      async lookup() {
        throw new PierError('session_not_found', 'missing', 404);
      },
      async read() {
        throw new PierError('session_not_found', 'missing', 404);
      },
      async send() {
        return { nativeId: 'x' };
      },
    };

    const fallbackAdapter: Adapter = {
      agent: 'acp-custom',
      async create() {
        return { nativeId: randomUUID() };
      },
      async list() {
        return [];
      },
      async lookup() {
        throw new PierError('session_not_found', 'missing', 404);
      },
      async read() {
        throw new PierError('session_not_found', 'missing', 404);
      },
      async send() {
        return { nativeId: 'x' };
      },
    };

    let flakyCalls = 0;
    const flakyAdapter: Adapter = {
      agent: 'flaky-rt',
      async createModels() {
        flakyCalls += 1;
        if (flakyCalls === 1) {
          throw new PierError('model_catalog_unavailable', '临时探测超时', 502);
        }
        return {
          controls: { model: true, effort: true },
          models: [
            {
              id: 'flaky-pro',
              name: 'Flaky Pro',
              efforts: [{ id: 'high', description: '' }],
            },
          ],
        };
      },
      async create() {
        return { nativeId: randomUUID() };
      },
      async list() {
        return [];
      },
      async lookup() {
        throw new PierError('session_not_found', 'missing', 404);
      },
      async read() {
        throw new PierError('session_not_found', 'missing', 404);
      },
      async send() {
        return { nativeId: 'x' };
      },
    };

    const service = new PierService(
      [
        { adapter: codexAdapter, source: 'mn-settings-codex', label: 'Codex' },
        { adapter: claudeAdapter, source: 'mn-settings-claude', label: 'Claude Code' },
        { adapter: fallbackAdapter, source: 'mn-settings-acp', label: 'Custom ACP' },
        { adapter: flakyAdapter, source: 'mn-settings-flaky', label: 'Flaky Runtime' },
      ],
      () => true,
    );
    const journal = new SendJournal(state);
    const plugin = createMattersNextPlugin({ worktreeBase: join(state, 'worktrees') });
    const server = buildServer({
      journal,
      service,
      plugins: [plugin],
      pluginManagement: async () => ({
        sources: [],
        restartRequired: false,
        plugins: [
          {
            id: 'matters-next',
            name: 'Matters Next',
            version: '0.1.0',
            installed: true,
            enabled: true,
            originKind: 'official',
            active: true,
            managed: true,
            official: true,
            hasServer: true,
            hasWeb: true,
          },
        ],
      }),
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => server.close());
    const base = await server.listen({ host: '127.0.0.1', port: 0 });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1280, height: 860 },
    });
    page.setDefaultTimeout(9000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // 1. Open Plugins -> Configure Matters Next
    await page.goto(`${base}/?view=plugins#token=${encodeURIComponent(journal.token)}`);
    const nextRow = page.getByTestId('plugin-matters-next');
    await nextRow.waitFor();
    await nextRow.getByRole('button', { name: '配置', exact: true }).click();

    const panel = page.getByTestId('mn-settings-panel');
    await panel.waitFor();
    const autoSwitch = panel.getByTestId('mn-setting-auto-group');
    assert.equal(await autoSwitch.getAttribute('aria-checked'), 'true');

    // Toggle OFF, switch to requirement granularity
    await autoSwitch.click();
    assert.equal(await autoSwitch.getAttribute('aria-checked'), 'false');
    await panel.getByText('按独立需求拆分').click();

    // Initially with runtime = "" (inherit lead), model & effort selects are disabled
    const reviewAgent = panel.getByTestId('mn-profile-review-agent');
    const reviewModel = panel.getByTestId('mn-profile-review-model');
    const reviewEffort = panel.getByTestId('mn-profile-review-effort');
    assert.equal(await reviewModel.isDisabled(), true);
    assert.equal(await reviewEffort.isDisabled(), true);

    // Select Codex -> model dropdown populates, effort stays disabled until a model is picked
    await pickPierSelectOption(page, reviewAgent, 'codex');
    await page.waitForFunction(
      () =>
        !document.querySelector<HTMLButtonElement>('[data-testid="mn-profile-review-model"]')
          ?.disabled,
    );
    assert.equal(await reviewEffort.isDisabled(), true);

    // Select gpt-5-codex -> effort enables with low/medium/high/xhigh
    await pickPierSelectOption(page, reviewModel, 'gpt-5-codex');
    assert.equal(await reviewEffort.isDisabled(), false);
    await pickPierSelectOption(page, reviewEffort, 'xhigh');
    assert.equal(await readPierSelectValue(reviewEffort), 'xhigh');

    // Switching to gpt-5-mini clears unsupported effort ('xhigh')
    await pickPierSelectOption(page, reviewModel, 'gpt-5-mini');
    assert.equal(await readPierSelectValue(reviewEffort), '');

    // Picking a shared effort ('medium') preserves it when switching back to gpt-5-codex
    await pickPierSelectOption(page, reviewEffort, 'medium');
    await pickPierSelectOption(page, reviewModel, 'gpt-5-codex');
    assert.equal(await readPierSelectValue(reviewEffort), 'medium');
    await pickPierSelectOption(page, reviewEffort, 'high');

    // Plan mode -> Claude Code: distinct models & haiku disables effort, opus enables max
    const planAgent = panel.getByTestId('mn-profile-plan-agent');
    const planModel = panel.getByTestId('mn-profile-plan-model');
    const planEffort = panel.getByTestId('mn-profile-plan-effort');
    await pickPierSelectOption(page, planAgent, 'claude');
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLButtonElement>('[data-testid="mn-profile-plan-model"]');
      return Boolean(el && el.getAttribute('role') === 'combobox' && !el.disabled);
    });
    await pickPierSelectOption(page, planModel, 'claude-haiku');
    assert.equal(await planEffort.isDisabled(), true);
    await pickPierSelectOption(page, planModel, 'claude-opus');
    assert.equal(await planEffort.isDisabled(), false);
    await pickPierSelectOption(page, planEffort, 'max');

    // Work mode:
    // (a) Select Codex -> reuses cached catalog (no second fetch)
    // (b) Select Custom ACP (409 reply_settings_unavailable) -> disabled selects + managed hint
    // (c) Select Flaky Runtime (502 -> manual fallback + Retry -> recovers cascading dropdown)
    // (d) Select Codex -> Custom model ID entry (for proxy-only models) -> Save & persist
    const workAgent = panel.getByTestId('mn-profile-work-agent');
    const workModel = panel.getByTestId('mn-profile-work-model');
    const workEffort = panel.getByTestId('mn-profile-work-effort');
    const callsBeforeShared = codexCatalogCalls;
    await pickPierSelectOption(page, workAgent, 'codex');
    assert.equal(await workModel.isDisabled(), false);
    assert.equal(codexCatalogCalls, callsBeforeShared, 'reuses cached codex model catalog');

    await pickPierSelectOption(page, workAgent, 'acp-custom');
    await panel.getByTestId('mn-profile-work-hint').waitFor();
    assert.equal(await workModel.getAttribute('role'), 'combobox');
    assert.equal(await workModel.isDisabled(), true);
    assert.equal(await workEffort.isDisabled(), true);
    assert.equal(await panel.getByTestId('mn-profile-work-retry').count(), 0);

    await pickPierSelectOption(page, workAgent, 'flaky-rt');
    await panel.getByTestId('mn-profile-work-retry').waitFor();
    assert.equal(await workModel.evaluate((el) => el.tagName), 'INPUT');
    await panel.getByTestId('mn-profile-work-retry').click();
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLButtonElement>('[data-testid="mn-profile-work-model"]');
      return el?.getAttribute('role') === 'combobox' && !el.disabled;
    });
    await pickPierSelectOption(page, workModel, 'flaky-pro');
    assert.equal(await workEffort.isDisabled(), false);

    // Custom/proxy model ID entry on a runtime that returns native models
    await pickPierSelectOption(page, workAgent, 'codex');
    await pickPierSelectOption(page, workModel, '__custom_model__');
    assert.equal(await workModel.evaluate((el) => el.tagName), 'INPUT');
    await workModel.fill('proxy-gpt-5.4');
    await workEffort.fill('xhigh');
    // Switching back to the dropdown preserves the custom value as a visible option
    await panel.getByTestId('mn-profile-work-use-list').click();
    assert.equal(await workModel.getAttribute('role'), 'combobox');
    assert.equal(await readPierSelectValue(workModel), 'proxy-gpt-5.4');

    await panel.getByTestId('mn-settings-save').click();
    await panel.getByTestId('mn-settings-saved').waitFor();

    // Reload and verify cascading dropdown + custom model persistence
    await page.reload();
    await page
      .getByTestId('plugin-matters-next')
      .getByRole('button', { name: '配置', exact: true })
      .click();
    await panel.waitFor();
    await page.waitForFunction(() => {
      const w = document.querySelector<HTMLButtonElement>('[data-testid="mn-profile-work-model"]');
      const m = document.querySelector<HTMLButtonElement>(
        '[data-testid="mn-profile-review-model"]',
      );
      const p = document.querySelector<HTMLButtonElement>('[data-testid="mn-profile-plan-model"]');
      return Boolean(w && !w.disabled && m && !m.disabled && p && !p.disabled);
    });
    assert.equal(
      await panel.getByTestId('mn-setting-auto-group').getAttribute('aria-checked'),
      'false',
    );
    assert.equal(
      await panel.locator('input[name="mn-granularity"][value="requirement"]').isChecked(),
      true,
    );
    assert.equal(await readPierSelectValue(panel.getByTestId('mn-profile-work-agent')), 'codex');
    assert.equal(
      await readPierSelectValue(panel.getByTestId('mn-profile-work-model')),
      'proxy-gpt-5.4',
    );
    assert.equal(await panel.getByTestId('mn-profile-work-effort').inputValue(), 'xhigh');
    assert.equal(await readPierSelectValue(panel.getByTestId('mn-profile-review-agent')), 'codex');
    assert.equal(
      await readPierSelectValue(panel.getByTestId('mn-profile-review-model')),
      'gpt-5-codex',
    );
    assert.equal(await readPierSelectValue(panel.getByTestId('mn-profile-review-effort')), 'high');
    assert.equal(await readPierSelectValue(panel.getByTestId('mn-profile-plan-agent')), 'claude');
    assert.equal(
      await readPierSelectValue(panel.getByTestId('mn-profile-plan-model')),
      'claude-opus',
    );
    assert.equal(await readPierSelectValue(panel.getByTestId('mn-profile-plan-effort')), 'max');

    // Verify true dark mode (via workspace theme switch) & 390px mobile layout produce zero overflow
    await page.getByRole('button', { name: '切换到深色模式' }).click();
    assert.equal(
      await page.evaluate(() => document.documentElement.dataset.theme),
      'dark',
      'dark theme switch applies data-theme="dark"',
    );
    await page.setViewportSize({ width: 390, height: 844 });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(overflow <= 1, `expected zero horizontal overflow on 390px mobile, got ${overflow}`);
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.getByRole('button', { name: '切换到浅色模式' }).click();

    // 2. Test one-shot bootstrap creation via MatterDrawer
    await page.getByRole('tab', { name: '会话工作台' }).click();
    await page.getByTestId('mn-create-matter-btn').click();
    const drawer = page.getByTestId('mn-drawer');
    await drawer.waitFor();
    await drawer.getByTestId('mn-create-title').fill('新项目事项');
    await drawer.getByTestId('mn-bootstrap-launch-toggle').check();
    await drawer.getByTestId('mn-bootstrap-cwd').fill(projectDir);
    await drawer.getByTestId('mn-bootstrap-prompt').fill('启动新项目主控目标');
    await drawer.getByTestId('mn-create-submit').click();
    await drawer.waitFor({ state: 'detached' });
    await page.getByTestId('mn-header-matter').getByText('新项目事项').waitFor();
    await page.getByTestId('mn-header-matter').getByText('主控').waitFor();
    assert.equal(await page.getByTestId('mn-thread-banner').count(), 0);

    assert.deepEqual(pageErrors, [], 'zero uncaught page errors');
  },
);

test(
  'regression guards: MCP revocation on standalone switch, draft preservation on matter attach, unique memory keys, manual supervisor pick, and restricted runtime switch',
  { timeout: 60_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-mn-guards-'));
    const projectDir = join(state, 'proj');
    const projectDirB = join(state, 'proj-b');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(projectDirB, { recursive: true });
    t.after(() => rm(state, { recursive: true, force: true }));

    const fake = createFakeWorkspace(projectDir);
    const leadARec = fake.addSession({ title: '主控 A', cwd: projectDir });
    const leadBRec = fake.addSession({ title: '主控 B', cwd: projectDir });
    const leadCRec = fake.addSession({ title: '主控 C', cwd: projectDir });

    const claudePlanSession: NativeSession = {
      nativeId: 'claude-plan-1',
      title: 'Claude 只读方案会话',
      cwd: projectDirB,
      updatedAt: new Date(Date.now() + 99_000).toISOString(),
      activity: { state: 'idle' },
    };
    const claudeAdapter: Adapter = {
      agent: 'claude',
      async permissionModes() {
        return [
          { id: 'plan', label: '规划模式', description: '只读规划' },
          { id: 'bypassPermissions', label: '完全访问', description: '无需确认' },
        ];
      },
      async list() {
        return [claudePlanSession];
      },
      async lookup(id) {
        if (id !== claudePlanSession.nativeId)
          throw new PierError('session_not_found', 'missing', 404);
        return claudePlanSession;
      },
      async read() {
        return {
          session: claudePlanSession,
          access: { mode: 'reply' },
          messages: [{ id: 'cp1', role: 'user', text: '先做只读方案' }],
          replySelection: { permissionMode: 'plan' },
        };
      },
      async send(id) {
        return { nativeId: id };
      },
    };

    const service = new PierService(
      [
        { adapter: fake.adapter, source: 'codex-guard', label: 'Codex' },
        { adapter: claudeAdapter, source: 'claude-guard', label: 'Claude Code' },
      ],
      () => true,
    );
    const listed = (await service.list()).sessions;
    const leadAId = listed.find((s) => s.nativeId === leadARec.session.nativeId)!.id;
    const leadBId = listed.find((s) => s.nativeId === leadBRec.session.nativeId)!.id;
    const leadCId = listed.find((s) => s.nativeId === leadCRec.session.nativeId)!.id;
    const claudeId = listed.find((s) => s.nativeId === claudePlanSession.nativeId)!.id;

    const journal = new SendJournal(state);
    const plugin = createMattersNextPlugin({ worktreeBase: join(state, 'worktrees') });
    const server = buildServer({
      journal,
      service,
      plugins: [plugin],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => server.close());
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const auth = { authorization: 'Bearer ' + journal.token };

    const matter = (
      await server.inject({
        method: 'POST',
        url: '/api/matters-next/matters',
        headers: auth,
        payload: { title: 'Guard Matter' },
      })
    ).json().matter;
    for (const id of [leadAId, leadBId, leadCId]) {
      await server.inject({
        method: 'POST',
        url: `/api/matters-next/sessions/${encodeURIComponent(id)}/assign`,
        headers: auth,
        payload: { matterId: matter.id, role: 'coordinator', contextMode: 'collaborate' },
      });
    }

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1280, height: 860 },
    });
    page.setDefaultTimeout(9000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      localStorage.setItem('ai-pier.last-permission.codex', 'full-access');
    });
    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);

    // 1. Selecting a matter enables MCP, then switching back to Standalone revokes pierMcp before submit
    const home = page.getByTestId('home-composer');
    await home.waitFor();
    const scopeEnvPanel = await openEnvPanel(home);
    await scopeEnvPanel.getByTestId('mn-home-scope-pill').click();
    await page.getByTestId(`mn-scope-matter-${matter.id}`).click();
    await page.getByTestId('mn-scope-standalone').click();
    const scopeCwdInput = scopeEnvPanel.getByTestId('new-session-cwd-input');
    await scopeCwdInput.fill(projectDir);
    await scopeCwdInput.press('Escape');
    await closeEnvPanel(home);
    const promptInput = home.getByLabel('首条消息');
    await promptInput.click();
    await promptInput.fill('独立对话不应获得 MCP 权限');
    const createReq = page.waitForRequest(
      (req) => req.method() === 'POST' && req.url().endsWith('/api/sessions'),
    );
    await home.getByTestId('home-send').click();
    const standaloneBody = (await createReq).postDataJSON();
    assert.equal(
      standaloneBody.pierMcp,
      undefined,
      'switching back to standalone must revoke pierMcp',
    );

    // 2. Creating a matter from Home and continuing into composer preserves typed draft text
    await page.getByTestId('sidebar-new-chat').click();
    await home.waitFor();
    await promptInput.click();
    await promptInput.fill('尚未提交的首页草稿');
    const createEnvPanel = await openEnvPanel(home);
    await createEnvPanel.getByTestId('mn-home-scope-pill').click();
    await page.getByRole('button', { name: '＋ 新建事项…' }).click();
    const drawer = page.getByTestId('mn-drawer');
    await drawer.waitFor();
    await drawer.getByTestId('mn-create-title').fill('Draft Preserve Matter');
    await drawer.getByTestId('mn-create-submit').click();
    await drawer.getByTestId('mn-start-session-btn').click();
    await drawer.waitFor({ state: 'detached' });
    assert.equal(await editorValue(promptInput), '尚未提交的首页草稿');

    // 3. Unique memory keys: "API 设计" and "API 测试" without manual keys must not overwrite each other
    await page.getByTestId(`mn-matter-detail-${matter.id}`).click();
    await drawer.waitFor();
    for (const [title, content] of [
      ['API 设计', '接口契约草案'],
      ['API 测试', '回归验证清单'],
    ]) {
      await drawer.getByPlaceholder('例如：架构约定').fill(title);
      await drawer.getByPlaceholder('关键结论、约束或参考信息…').fill(content);
      await drawer.getByRole('button', { name: '保存记忆' }).click();
      await drawer.getByText(content, { exact: true }).waitFor();
    }
    await drawer.getByText('接口契约草案', { exact: true }).waitFor();
    await drawer.getByText('回归验证清单', { exact: true }).waitFor();
    await drawer.getByRole('button', { name: '关闭' }).click();

    // 4. Manual supervisor selection in MatterDrawer stays on B when defaultSupervisorId is A
    await page.getByTestId('session-row').filter({ hasText: '主控 A' }).click();
    await page.getByTestId('mn-header-matter').click();
    await page.getByTestId('mn-header-new-chat').click();
    await drawer.waitFor();
    const supSelect = drawer.getByTestId('mn-supervisor-select');
    assert.equal(await readPierSelectValue(supSelect), leadAId);
    await pickPierSelectOption(page, supSelect, leadBId);
    assert.equal(await readPierSelectValue(supSelect), leadBId);
    await drawer.getByTestId('mn-start-session-btn').click();
    await home.waitFor();
    assert.match(
      (await home.getByTestId('home-env-summary').textContent()) ?? '',
      /Guard Matter · 由「主控 B」托管/,
    );

    // 5. Switching runtime from a plan-mode Claude session to Codex inherits read-only, never remembered full-access
    await page.goto(`${base}/#session=${encodeURIComponent(claudeId)}`);
    await page.getByTestId('composer-exec-trigger').waitFor();
    await page.getByTestId('composer-exec-trigger').click();
    await page.getByTestId('exec-runtime-codex').click();
    await home.waitFor();
    await home.getByTestId('new-session-exec-trigger').getByText('只读模式').waitFor();

    // 6. Explicit goal from MatterDrawer is NOT overwritten by pre-existing Home prompt,
    //    and switching supervisor in Home popover preserves both goal & acceptanceCriteria
    await page.getByTestId('sidebar-new-chat').click();
    await home.waitFor();
    await setHomeCwd(home, projectDir);
    await promptInput.click();
    await promptInput.fill('核对登录流程');
    await page.getByTestId(`mn-matter-new-${matter.id}`).click();
    await drawer.waitFor();
    await drawer.getByTestId('mn-worker-goal').fill('提交回归报告');
    await drawer.getByTestId('mn-worker-acceptance').fill('附 Playwright 证据');
    // Record the first committed value, before a later effect could mask an incorrect goal.
    const firstGoal = await home.evaluateHandle((element) => {
      const result = { value: '' };
      const observer = new MutationObserver(() => {
        const input = element.querySelector<HTMLInputElement>('[data-testid="mn-home-goal-input"]');
        if (!input) return;
        result.value = input.value;
        observer.disconnect();
      });
      observer.observe(element, { childList: true, subtree: true });
      return result;
    });
    await drawer.getByTestId('mn-start-session-btn').click();
    await drawer.waitFor({ state: 'detached' });
    assert.equal(await editorValue(promptInput), '核对登录流程');
    const goalEnvPanel = await openEnvPanel(home);
    assert.equal(
      await goalEnvPanel.getByTestId('mn-home-goal-input').inputValue(),
      '提交回归报告',
      'explicit drawer goal must not be overwritten by pre-existing Home prompt',
    );
    assert.equal((await firstGoal.jsonValue()).value, '提交回归报告', 'first visible goal');
    await firstGoal.dispose();
    await goalEnvPanel.getByTestId('mn-home-scope-pill').click();
    await pickPierSelectOption(
      page,
      goalEnvPanel.getByTestId('mn-home-scope-lead-select'),
      leadBId,
    );
    await closeEnvPanel(home);
    const delegatedCreateRes = page.waitForResponse(
      (res) => res.request().method() === 'POST' && res.url().endsWith('/api/sessions') && res.ok(),
    );
    await home.getByTestId('home-send').click();
    const delegatedBody = (await delegatedCreateRes).request().postDataJSON();
    await home.waitFor({ state: 'detached' });
    assert.equal(delegatedBody.pluginData?.['matters-next']?.goal, '提交回归报告');
    assert.equal(
      delegatedBody.pluginData?.['matters-next']?.acceptanceCriteria,
      '附 Playwright 证据',
    );
    assert.equal(delegatedBody.pluginData?.['matters-next']?.supervisorSessionId, leadBId);

    // 7. Plugin openNewSession from a plan-mode lead inherits source permission & cwd instead of remembered full-access,
    //    and Home in-place matter attachment keeps inherited read-only permission + caps pierMcp to 'read'
    await server.inject({
      method: 'POST',
      url: `/api/matters-next/sessions/${encodeURIComponent(claudeId)}/assign`,
      headers: auth,
      payload: { matterId: matter.id, role: 'coordinator', contextMode: 'collaborate' },
    });
    await page.goto(`${base}/#session=${encodeURIComponent(claudeId)}`);
    await page.getByTestId('message').getByText('先做只读方案').waitFor();
    await page.getByTestId('composer-exec-trigger').getByText('Claude Code').waitFor();
    await page.getByTestId('sidebar-new-chat').click();
    await home.waitFor();
    await home.getByTestId('new-session-exec-trigger').getByText('只读模式').waitFor();
    // Attach matter in-place from Home -> must preserve inherited read-only (never reset to remembered full-access)
    await page.getByTestId(`mn-matter-new-${matter.id}`).click();
    await drawer.waitFor();
    await drawer.getByTestId('mn-start-session-btn').click();
    await drawer.waitFor({ state: 'detached' });
    await home.getByTestId('new-session-exec-trigger').getByText('只读模式').waitFor();
    await promptInput.click();
    await promptInput.fill('只读审查任务');
    const roEnvPanel = await openEnvPanel(home);
    await roEnvPanel.getByTestId('mn-home-goal-input').waitFor();
    assert.equal(await roEnvPanel.getByTestId('mn-home-goal-input').inputValue(), '只读审查任务');
    await closeEnvPanel(home);
    // Clearing prompt also clears auto-extracted goal instead of leaving stale text
    await promptInput.fill('');
    await openEnvPanel(home);
    assert.equal(await roEnvPanel.getByTestId('mn-home-goal-input').inputValue(), '');
    await closeEnvPanel(home);
    await promptInput.fill('只读审查任务');
    const readOnlyRes = page.waitForResponse(
      (res) => res.request().method() === 'POST' && res.url().endsWith('/api/sessions') && res.ok(),
    );
    await home.getByTestId('home-send').click();
    const readOnlyBody = (await readOnlyRes).request().postDataJSON();
    await home.waitFor({ state: 'detached' });
    assert.equal(readOnlyBody.cwd, projectDirB);
    assert.equal(readOnlyBody.settings?.permissionMode, 'read-only');
    assert.equal(readOnlyBody.pierMcp, 'read', 'read-only delegated task must cap pierMcp to read');

    // 7b. Right-hand SidePane preview of Lead B (proj-b, read-only) while main pane shows Lead A (proj, full-access)
    //     must inherit Lead B's directory and read-only permission, never Lead A's
    await page.goto(`${base}/#session=${encodeURIComponent(leadAId)}`);
    await page.getByTestId('composer-exec-trigger').waitFor();
    await page.getByTestId('compose-mention-btn').click();
    await page.getByTestId('mention-popover').getByText('Claude 只读方案会话').click();
    await page.locator('[title="预览「Claude 只读方案会话」"]').click();
    const sidePane = page.getByTestId('pier-side-pane');
    await sidePane.getByTestId('composer-exec-trigger').waitFor();
    // The preview has its own container and its own session context.
    const priorSize = await sidePane.evaluate((el) => {
      const previous = { width: el.style.width, transition: el.style.transition };
      el.style.transition = 'none';
      el.style.width = '340px';
      return previous;
    });
    const previewHeader = sidePane.locator('.thread-head[data-density=stacked]');
    await previewHeader.waitFor();
    assert.equal(await previewHeader.getByTestId('mn-header-matter').count(), 0);
    assert.ok(
      await previewHeader.evaluate(
        (el) => el.clientWidth <= 340 && el.scrollWidth <= el.clientWidth,
      ),
    );
    await sidePane.evaluate((el, previous) => {
      Object.assign(el.style, previous);
    }, priorSize);
    await page.setViewportSize({ width: 900, height: 860 });
    await openSessionMenu(page, sidePane);
    const context = page.locator('[data-pier-header-density=menu]');
    await context.getByTestId('mn-header-matter').click();
    await context.getByTestId('mn-header-matter-menu').waitFor();
    await page.keyboard.press('Escape');
    await context.getByTestId('mn-header-matter-menu').waitFor({ state: 'hidden' });
    await context.getByTestId('mn-header-matter').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await page.getByTestId('session-menu').waitFor({ state: 'hidden' });
    await sidePane.waitFor();
    await page.setViewportSize({ width: 1280, height: 860 });
    await openSessionMenu(page, sidePane);
    await context.getByTestId('mn-header-matter').click();
    await context.getByTestId('mn-header-new-chat').click();
    await drawer.waitFor();
    await drawer.getByTestId('mn-start-session-btn').click();
    await home.waitFor();
    const previewEnvPanel = await openEnvPanel(home);
    assert.equal(
      await previewEnvPanel.getByTestId('new-session-cwd-input').inputValue(),
      projectDirB,
    );
    await closeEnvPanel(home);
    await home.getByTestId('new-session-exec-trigger').getByText('只读模式').waitFor();
    await promptInput.click();
    await promptInput.fill('右栏预览发起只读任务');
    const sidePaneRes = page.waitForResponse(
      (res) => res.request().method() === 'POST' && res.url().endsWith('/api/sessions') && res.ok(),
    );
    await home.getByTestId('home-send').click();
    const sidePaneBody = (await sidePaneRes).request().postDataJSON();
    await home.waitFor({ state: 'detached' });
    assert.equal(sidePaneBody.cwd, projectDirB);
    assert.equal(sidePaneBody.settings?.permissionMode, 'read-only');
    assert.equal(sidePaneBody.pierMcp, 'read');

    // 8. Coordinator acting as delegated child is deduplicated in sidebar tree,
    //    and reassigning it to another matter as filed-only isolates old matter's completed status
    const coordDelRes = await server.inject({
      method: 'POST',
      url: '/api/matters-next/delegations',
      headers: auth,
      payload: {
        matterId: matter.id,
        supervisorSessionId: leadAId,
        childSessionId: leadCId,
        goal: '双身份验证',
      },
    });
    assert.equal(coordDelRes.statusCode, 200);
    const coordDel = coordDelRes.json().delegation;
    assert.equal(coordDel.status, 'reviewing');
    await page.reload();
    await page.getByTestId('mn-matter-tree').waitFor();
    await page.waitForFunction(
      (sid) =>
        document.querySelectorAll(`[data-testid="mn-matter-tree"] [data-session-id="${sid}"]`)
          .length === 1,
      leadCId,
    );
    const reviewRes = await server.inject({
      method: 'POST',
      url: `/api/matters-next/delegations/${encodeURIComponent(coordDel.id)}/review`,
      headers: auth,
      payload: {
        callerSessionId: leadAId,
        reviewRev: coordDel.reviewRev,
        decision: 'accept',
        summary: '验收通过',
      },
    });
    assert.equal(reviewRes.statusCode, 200);
    const otherMatter = (
      await server.inject({
        method: 'POST',
        url: '/api/matters-next/matters',
        headers: auth,
        payload: { title: 'Isolated Matter B' },
      })
    ).json().matter;
    const reassignRes = await server.inject({
      method: 'POST',
      url: `/api/matters-next/sessions/${encodeURIComponent(leadCId)}/assign`,
      headers: auth,
      payload: { matterId: otherMatter.id, role: 'member', contextMode: 'organize' },
    });
    assert.equal(reassignRes.statusCode, 200);
    await page.goto(`${base}/#session=${encodeURIComponent(leadCId)}`);
    await page.reload();
    const headerMatter = page.getByTestId('mn-header-matter');
    await headerMatter.waitFor();
    assert.match((await headerMatter.textContent()) ?? '', /Isolated Matter B/);
    assert.match((await headerMatter.textContent()) ?? '', /仅归类/);
    assert.doesNotMatch((await headerMatter.textContent()) ?? '', /已验收/);
    assert.equal(await page.getByTestId('mn-thread-banner').count(), 0);

    // 9. Unsent Home Composer draft (text + @mention + image) survives navigating to another session and returning,
    //    editing after a failed submit invalidates the stale snapshot, and submitting clears the draft cleanly
    await page.getByTestId('sidebar-new-chat').click();
    await home.waitFor();
    await setHomeCwd(home, projectDir);
    await promptInput.click();
    await promptInput.fill('首次提交会失败的旧草稿');
    fake.setFailNextCreate(true);
    await home.getByTestId('home-send').click();
    await home.getByRole('alert').filter({ hasText: '创建失败模拟' }).waitFor();
    // Edit draft after failure -> stale pendingCreation must be invalidated so returning keeps the new text
    await promptInput.click();
    await promptInput.fill('跨会话切换后仍应保留的首页草稿');
    await home.getByTestId('new-session-mention-btn').click();
    await page.getByTestId('mention-popover').getByText('主控 A').click();
    await home.locator('input[type="file"]').setInputFiles({
      name: 'draft-shot.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ),
    });
    await home.locator('.new-session-photos').getByText('draft-shot.png').waitFor();
    // Navigate away to an existing session (unmounting Home Composer)
    await page.locator(`[data-testid="session-row"][data-session-id="${leadBId}"]`).click();
    await page.getByTestId('thread-title').filter({ hasText: '主控 B' }).waitFor();
    assert.equal(await page.getByTestId('home-composer').count(), 0);
    // Return via ＋ 新对话 -> edited text (not stale failed text), @mention chip, and image are all preserved
    await page.getByTestId('sidebar-new-chat').click();
    await home.waitFor();
    assert.match(await editorValue(promptInput), /跨会话切换后仍应保留的首页草稿/);
    assert.doesNotMatch(await editorValue(promptInput), /首次提交会失败的旧草稿/);
    await home.locator('.mention-chip').filter({ hasText: '主控 A' }).waitFor();
    await home.locator('.new-session-photos').getByText('draft-shot.png').waitFor();
    // Submitting sends preserved text, @mention, and image, then clears the draft cleanly
    const draftCreateReq = page.waitForRequest(
      (req) => req.method() === 'POST' && req.url().endsWith('/api/sessions'),
    );
    await home.getByTestId('home-send').click();
    const draftBody = (await draftCreateReq).postDataJSON();
    assert.match(draftBody.text, /跨会话切换后仍应保留的首页草稿/);
    assert.equal(draftBody.mentions?.length, 1);
    assert.equal(draftBody.images?.length, 1);
    await page.getByTestId('transcript').waitFor();
    await page.getByTestId('sidebar-new-chat').click();
    await home.waitFor();
    assert.equal(await editorValue(promptInput), '');
    assert.equal(await home.locator('.mention-chip').count(), 0);
    assert.equal(await home.locator('.new-session-photos').count(), 0);

    assert.deepEqual(pageErrors, [], 'zero uncaught page errors');
  },
);

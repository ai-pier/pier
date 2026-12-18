import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, context } from 'esbuild';
import { chromium, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  type Adapter,
  type Message,
  type NativeChange,
  type NativeSession,
  type TurnSummary,
} from '../packages/core/src/index.ts';
import { selectLatestPlan } from '../packages/core/src/timeline.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';

async function checkComposer(page: Page, size: 'desktop' | 'mobile', theme: 'light' | 'dark') {
  await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme);
  await page.evaluate(async () => {
    await Promise.allSettled(
      document
        .getAnimations()
        .filter((a) => a instanceof CSSTransition)
        .map((a) => a.finished),
    );
  });
  const [dock, bar, clock, editor, current, scroll] = await Promise.all([
    page.getByTestId('plan-dock').boundingBox(),
    page.locator('[data-running-bar]').boundingBox(),
    page.locator('[data-running-bar] .flow-running-clock').boundingBox(),
    page.locator('.composer form').boundingBox(),
    page
      .getByTestId('plan-dock-panel')
      .locator('.flow-plan-item[data-plan-status="in_progress"]')
      .boundingBox(),
    page.locator('.flow-plan-dock-scroll').boundingBox(),
  ]);
  assert.ok(dock && bar && clock && editor && current && scroll);
  assert.ok(
    current.y >= scroll.y - 1 && current.y + current.height <= scroll.y + scroll.height + 1,
  );
  assert.ok(dock.y + dock.height <= bar.y + 1 && bar.y + bar.height <= editor.y + 1);
  assert.ok(editor.y + editor.height <= page.viewportSize()!.height + 1);
  assert.ok(clock.x + clock.width <= bar.x + bar.width + 1);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.screenshot({ path: resolve('dist/plan-dock-' + size + '-' + theme + '.png') });
}

function createStepsHarness() {
  const now = new Date().toISOString();
  const phase = new Date(Date.now() - 14_000).toISOString();
  const mainId = '11111111-1111-4111-8111-111111111111';
  const doneId = '22222222-2222-4222-8222-222222222222';
  const docOnlyId = '33333333-3333-4333-8333-333333333333';
  const longId = '44444444-4444-4444-8444-444444444444';

  const sessions = new Map<string, NativeSession>([
    [
      mainId,
      {
        nativeId: mainId,
        title: '双位步骤清单主会话',
        cwd: '/tmp/pier-steps-project',
        updatedAt: now,
        activity: { state: 'running', since: now, focus: { text: '检查步骤清单', since: phase } },
      },
    ],
    [
      doneId,
      {
        nativeId: doneId,
        title: '全完成运行中会话',
        cwd: '/tmp/pier-steps-project',
        updatedAt: now,
        activity: { state: 'running', since: now },
      },
    ],
    [
      docOnlyId,
      {
        nativeId: docOnlyId,
        title: '纯文档计划会话',
        cwd: '/tmp/pier-steps-project',
        updatedAt: now,
        activity: { state: 'running', since: now },
      },
    ],
    [
      longId,
      {
        nativeId: longId,
        title: '长清单移动端验证会话',
        cwd: '/tmp/pier-steps-project',
        updatedAt: now,
        activity: {
          state: 'running',
          since: now,
          focus: { text: 'Recovering and verifying local v0.14.2…', since: phase },
        },
      },
    ],
  ]);

  const fillerHistory: Message[] = Array.from({ length: 10 }, (_, idx) => [
    {
      id: `hist-u-${idx}`,
      turnId: `hist-${idx}`,
      role: 'user' as const,
      text: `历史问题 #${idx + 1}`,
    },
    {
      id: `hist-a-${idx}`,
      turnId: `hist-${idx}`,
      role: 'assistant' as const,
      phase: 'final_answer' as const,
      text: `历史结论 #${idx + 1}：\n\n第一行用于撑开滚动高度。\n第二行用于测试回到底部按钮位置。`,
    },
  ]).flat();

  const mainMessages: Message[] = [
    ...fillerHistory,
    { id: 'm-u1', turnId: 't-main', role: 'user', text: '实现双位联动步骤清单', at: now },
    {
      id: 'm-c1',
      turnId: 't-main',
      role: 'tool',
      text: '',
      presentation: {
        kind: 'tool',
        name: 'shell',
        actionKind: 'command',
        status: 'completed',
        command: { text: 'git status' },
      },
    },
    {
      id: 'm-c2',
      turnId: 't-main',
      role: 'tool',
      text: '',
      presentation: {
        kind: 'tool',
        name: 'shell',
        actionKind: 'command',
        status: 'completed',
        command: { text: 'pnpm typecheck' },
      },
    },
    {
      id: 'm-plan-1',
      turnId: 't-main',
      role: 'assistant',
      text: '',
      presentation: {
        kind: 'plan',
        steps: [
          { text: '历史步骤一：分析时间线分组逻辑', status: 'in_progress' },
          { text: '历史步骤二：设计 PlanDock 组件', status: 'todo' },
          { text: '历史步骤三：补齐端到端验证', status: 'pending' },
        ],
      },
    },
    {
      id: 'm-r1',
      turnId: 't-main',
      role: 'tool',
      text: '',
      presentation: {
        kind: 'tool',
        name: 'Read',
        actionKind: 'read',
        readPath: 'packages/core/src/timeline.ts',
        status: 'completed',
      },
    },
    {
      id: 'm-r2',
      turnId: 't-main',
      role: 'tool',
      text: '',
      presentation: {
        kind: 'tool',
        name: 'Read',
        actionKind: 'read',
        readPath: 'packages/react/src/flow/Steps.tsx',
        status: 'completed',
      },
    },
    {
      id: 'm-plan-2',
      turnId: 't-main',
      role: 'assistant',
      text: '已完成核心排查，参考 [设计文档](file:///tmp/pier-steps-project/design.md)，进入**双位联动**实现阶段\n\n| 模块 | 状态 |\n| --- | --- |\n| PlanDock | 就绪 |',
      presentation: {
        kind: 'plan',
        steps: [
          { text: '修复 groupWorkSteps 不再吞并 plan', status: 'done' },
          { text: '跳过旧版实验性开关', status: 'skipped' },
          { text: '构建输入框上方 PlanDock 组件', status: 'inProgress' },
          { text: '验证失败状态告警样式', status: 'failed' },
          { text: '取消废弃的临时任务', status: 'canceled' },
          { text: '收尾并执行串行回归测试', status: 'pending' },
        ],
      },
    },
    {
      id: 'm-doc-plan',
      turnId: 't-main',
      role: 'assistant',
      text: '## 架构设计方案\n\n纯 Markdown 提案文档保持原有大卡片渲染，不进入 PlanDock。',
      presentation: { kind: 'plan' },
    },
    {
      id: 'm-c3',
      turnId: 't-main',
      role: 'tool',
      text: '',
      presentation: {
        kind: 'tool',
        name: 'shell',
        actionKind: 'command',
        status: 'running',
        command: { text: 'pnpm build' },
      },
    },
  ];

  const messagesById = new Map<string, Message[]>([
    [mainId, mainMessages],
    [
      doneId,
      [
        { id: 'd-u1', turnId: 't-done', role: 'user', text: '收尾发布检查', at: now },
        {
          id: 'd-plan',
          turnId: 't-done',
          role: 'assistant',
          text: '',
          presentation: {
            kind: 'plan',
            steps: [
              { text: '构建全部工作区产物', status: 'completed' },
              { text: '运行格式检查', status: 'done' },
            ],
          },
        },
      ],
    ],
    [
      docOnlyId,
      [
        { id: 'doc-u1', turnId: 't-doc', role: 'user', text: '先出纯文档计划', at: now },
        {
          id: 'doc-p1',
          turnId: 't-doc',
          role: 'assistant',
          text: '## 仅文档计划\n\n无结构化步骤，不应显示在 PlanDock。',
          presentation: { kind: 'plan', steps: [] },
        },
      ],
    ],
    [
      longId,
      [
        {
          id: 'l-u1',
          turnId: 't-long',
          role: 'user',
          text: '验证移动端 390px 窄屏长步骤列表滚动与深浅色主题',
          at: now,
        },
        {
          id: 'l-plan',
          turnId: 't-long',
          role: 'assistant',
          text: '参考 [移动端规格](file:///tmp/pier-steps-project/mobile-spec.md)',
          presentation: {
            kind: 'plan',
            steps: Array.from({ length: 10 }, (_, idx) => ({
              text:
                idx === 3
                  ? '正在实现超长步骤文案包含内联标识 packages/react/src/PlanDock.tsx 与移动端窄屏自动换行检查'
                  : `移动端验证步骤 #${idx + 1}：核对容器宽度、滚动区与状态徽章排版`,
              status: idx < 3 ? 'completed' : idx === 3 ? 'in_progress' : 'pending',
            })),
          },
        },
      ],
    ],
  ]);

  const turnsById = new Map<string, TurnSummary[]>([
    [
      mainId,
      [
        ...Array.from({ length: 10 }, (_, idx) => ({
          id: `hist-${idx}`,
          status: 'completed' as const,
        })),
        { id: 't-main', status: 'running', startedAt: now },
      ],
    ],
    [doneId, [{ id: 't-done', status: 'running', startedAt: now }]],
    [docOnlyId, [{ id: 't-doc', status: 'running', startedAt: now }]],
    [longId, [{ id: 't-long', status: 'running', startedAt: now }]],
  ]);

  let publish: ((change: NativeChange) => void) | undefined;

  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const found = sessions.get(nativeId);
      if (!found) throw new Error('missing session: ' + nativeId);
      return found;
    },
    async read(nativeId, options) {
      const session = sessions.get(nativeId);
      if (!session) throw new Error('missing session: ' + nativeId);
      if (nativeId === longId && options?.recentTurns) {
        // Only the source has the previous exchange. This page contains no checklist.
        return {
          session,
          access: { mode: 'reply' },
          latestPlan: selectLatestPlan(messagesById.get(nativeId)!),
          messages: [{ id: 'latest', turnId: 'tail', role: 'user', text: '继续验证移动端布局' }],
          history: { before: 'older' },
          turns: [{ id: 'tail', status: 'running', startedAt: now }],
        };
      }
      return {
        session,
        access: { mode: 'reply' },
        messages: [...(messagesById.get(nativeId) ?? [])],
        turns: [...(turnsById.get(nativeId) ?? [])],
      };
    },
    async send(nativeId) {
      return { nativeId };
    },
    async observe(listener) {
      publish = listener;
      return () => {
        publish = undefined;
      };
    },
  };

  function changeFocus() {
    const session = sessions.get(mainId)!;
    sessions.set(mainId, {
      ...session,
      activity: {
        state: 'running',
        since: now,
        focus: { text: '验证本地构建与样式', since: new Date().toISOString() },
      },
    });
    publish?.({ nativeId: mainId, scope: 'messages' });
  }

  function completeMainTurn() {
    const s = sessions.get(mainId)!;
    sessions.set(mainId, {
      ...s,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    });
    const list = messagesById.get(mainId)!;
    const runningCmd = list.find((m) => m.id === 'm-c3');
    if (runningCmd?.presentation?.kind === 'tool') {
      runningCmd.presentation = { ...runningCmd.presentation, status: 'completed' };
    }
    list.push({
      id: 'm-final',
      turnId: 't-main',
      role: 'assistant',
      phase: 'final_answer',
      text: '本轮已完成全部交付。',
    });
    const turns = turnsById.get(mainId)!;
    turns[turns.length - 1] = { id: 't-main', status: 'completed', durationMs: 12_000 };
    publish?.({ nativeId: mainId, scope: 'session' });
    publish?.({ nativeId: mainId, scope: 'messages' });
  }

  return { adapter, mainId, doneId, docOnlyId, longId, completeMainTurn, changeFocus };
}

test(
  'Web app renders structured steps exclusively in PlanDock, merges adjacent tool runs across hidden step snapshots, preserves document plans in work trace, resets on session switch, and retains unfinished PlanDock on idle',
  { timeout: 60_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-steps-web-'));
    t.after(() => rm(state, { recursive: true, force: true }));
    const fixture = createStepsHarness();
    const service = new PierService(
      [{ adapter: fixture.adapter, source: 'steps-fixture' }],
      () => true,
    );
    const listed = (await service.list()).sessions;
    const byNative = (nativeId: string) => listed.find((s) => s.nativeId === nativeId)!.id;
    const mainPublicId = byNative(fixture.mainId);
    const donePublicId = byNative(fixture.doneId);
    const docPublicId = byNative(fixture.docOnlyId);
    const journal = new SendJournal(state);
    const server = buildServer({
      journal,
      service,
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
    page.setDefaultTimeout(8000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(
      `${base}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(mainPublicId)}`,
    );

    // 1. PlanDock appears above RunningBar, default collapsed with count + current in_progress step.
    const dock = page.getByTestId('plan-dock');
    await dock.waitFor();
    assert.equal(await dock.getAttribute('data-expanded'), 'false');
    assert.equal(await page.getByTestId('plan-dock-count').innerText(), '1/6');
    assert.equal(
      await page.getByTestId('plan-dock-current').innerText(),
      '构建输入框上方 PlanDock 组件',
    );
    assert.ok(await page.getByTestId('plan-dock-panel').isHidden());

    const runningBar = page.locator('[data-running-bar]');
    await runningBar.getByText('检查步骤清单').waitFor();
    const clock = runningBar.locator('.flow-running-clock');
    const initialSeconds = parseInt(await clock.innerText());
    assert.ok(initialSeconds >= 14);
    await page.waitForFunction(
      (start) => parseInt(document.querySelector('.flow-running-clock')?.textContent ?? '') > start,
      initialSeconds,
    );
    fixture.changeFocus();
    await runningBar.getByText('验证本地构建与样式').waitFor();
    assert.ok(parseInt(await runningBar.locator('.flow-running-clock').innerText()) < 10);
    const [dockBox, runningBox] = await Promise.all([dock.boundingBox(), runningBar.boundingBox()]);
    assert.ok(dockBox && runningBox);
    assert.ok(
      dockBox.y + dockBox.height <= runningBox.y + 1,
      `PlanDock must sit above RunningBar (dock bottom=${dockBox.y + dockBox.height}, running top=${runningBox.y})`,
    );

    // 2. Click PlanDock to expand -> shows progress bar, note, clickable file link, and all 6 statuses + live spinner.
    await page.getByTestId('plan-dock-toggle').click();
    assert.equal(await dock.getAttribute('data-expanded'), 'true');
    const panel = page.getByTestId('plan-dock-panel');
    await panel.waitFor();
    await panel.getByRole('progressbar').waitFor();
    await panel.getByText('已完成核心排查，参考', { exact: false }).waitFor();
    await panel.getByRole('cell', { name: '就绪', exact: true }).waitFor();
    const noteFileChip = panel.getByTestId('file-link-chip');
    assert.equal(await noteFileChip.count(), 1);
    assert.equal(
      await noteFileChip.getAttribute('data-file-path'),
      '/tmp/pier-steps-project/design.md',
    );
    await noteFileChip.click();
    await page.getByTestId('pier-side-pane').waitFor();
    await page.getByTestId('pier-side-pane').getByTestId('side-pane-close').click();
    await page.getByTestId('pier-side-pane').waitFor({ state: 'detached' });
    assert.equal(await panel.locator('.flow-plan-item').count(), 6);
    assert.equal(await panel.locator('.flow-plan-item[data-plan-status="completed"]').count(), 1);
    assert.equal(await panel.locator('.flow-plan-item[data-plan-status="skipped"]').count(), 1);
    assert.equal(await panel.locator('.flow-plan-item[data-plan-status="in_progress"]').count(), 1);
    assert.equal(await panel.locator('.flow-plan-item[data-plan-status="failed"]').count(), 1);
    assert.equal(await panel.locator('.flow-plan-item[data-plan-status="cancelled"]').count(), 1);
    assert.equal(await panel.locator('.flow-plan-item[data-plan-status="pending"]').count(), 1);
    assert.equal(await panel.locator('.flow-plan-spinner').count(), 1);

    await checkComposer(page, 'desktop', 'light');
    await checkComposer(page, 'desktop', 'dark');

    // Scroll transcript upward to reveal .jump-latest -> must NOT overlap expanded PlanDock.
    const transcript = page.getByTestId('transcript');
    await transcript.evaluate((el) => {
      el.scrollTop = 0;
    });
    const jumpBtn = page.locator('.jump-latest');
    await jumpBtn.waitFor();
    const [jumpBox, expandedDockBox] = await Promise.all([
      jumpBtn.boundingBox(),
      dock.boundingBox(),
    ]);
    assert.ok(jumpBox && expandedDockBox);
    assert.ok(
      jumpBox.y + jumpBox.height <= expandedDockBox.y + 1,
      `jump-latest must stay above expanded PlanDock (jump bottom=${jumpBox.y + jumpBox.height}, dock top=${expandedDockBox.y})`,
    );

    // Collapse PlanDock back.
    await page.getByTestId('plan-dock-toggle').press('Enter');
    assert.equal(await dock.getAttribute('data-expanded'), 'false');
    await panel.waitFor({ state: 'hidden' });

    // 3. Timeline work disclosure: structured steps snapshots are omitted from work trace so adjacent
    // commands/reads merge cleanly, while pure Markdown document plans remain as standalone cards.
    const liveWork = page.getByTestId('work-group').last();
    await liveWork.getByRole('button', { name: /正在工作/ }).click();

    assert.equal(await liveWork.getByTestId('plan-compact').count(), 0);
    assert.equal(
      await liveWork.locator('[data-testid="plan"][data-plan-variant="steps"]').count(),
      0,
    );
    assert.equal(await liveWork.getByText('步骤清单', { exact: true }).count(), 0);
    assert.equal(await liveWork.getByText('更新步骤', { exact: true }).count(), 0);

    // m-c1, m-c2, m-r1, m-r2 merge into one contiguous actions group because m-plan-1 is omitted.
    const mergedActions = liveWork.locator('.flow-command-run').first();
    await mergedActions
      .locator('.flow-action-heading')
      .filter({ hasText: '运行 2 条命令 · 读取 2 个文件' })
      .waitFor();

    const docCard = liveWork.locator('[data-testid="plan"][data-plan-variant="document"]');
    assert.equal(await docCard.count(), 1);
    assert.equal(
      await docCard.evaluate((el) => el.closest('.flow-command-run') === null),
      true,
      'document plan must not be swallowed into an actions group',
    );
    await docCard.getByText('计划', { exact: true }).waitFor();
    await docCard.getByRole('heading', { name: '架构设计方案' }).waitFor();
    assert.equal(await docCard.locator('.flow-plan-progress').count(), 0);

    // 4. Switching sessions resets PlanDock expanded state; steps-only session hides empty work-group;
    // all-done session displays "全部步骤已完成"; doc-only session hides PlanDock and keeps doc card.
    await page.getByTestId('plan-dock-toggle').click();
    assert.equal(await dock.getAttribute('data-expanded'), 'true');
    await page.goto(
      `${base}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(donePublicId)}`,
    );
    await dock.waitFor();
    assert.equal(await dock.getAttribute('data-expanded'), 'false');
    assert.equal(await page.getByTestId('plan-dock-count').innerText(), '2/2');
    assert.equal(await page.getByTestId('plan-dock-current').innerText(), '全部步骤已完成');
    assert.equal(await page.getByTestId('work-group').count(), 0);

    await page.goto(
      `${base}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(docPublicId)}`,
    );
    const docOnlyWork = page.getByTestId('work-group');
    await docOnlyWork.waitFor();
    assert.equal(await page.getByTestId('plan-dock').count(), 0);
    await docOnlyWork.getByRole('button', { name: /正在工作/ }).click();
    await docOnlyWork
      .locator('[data-testid="plan"][data-plan-variant="document"]')
      .getByRole('heading', { name: '仅文档计划' })
      .waitFor();

    // 5. Return to main session and finish the turn with unfinished work -> running indicators stop
    // while PlanDock stays visible, and completed work trace still omits structured steps.
    await page.goto(
      `${base}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(mainPublicId)}`,
    );
    await dock.waitFor();
    fixture.completeMainTurn();
    await runningBar.waitFor({ state: 'detached' });
    assert.ok(await dock.isVisible());
    await page.getByTestId('plan-dock-toggle').click();
    await panel.waitFor();
    assert.equal(await dock.locator('.flow-plan-spinner').count(), 0);
    await page.getByText('本轮已完成全部交付。').waitFor();
    const completedWork = page.getByTestId('work-group').last();
    await completedWork.getByRole('button', { name: /已工作/ }).click();
    assert.equal(await completedWork.getByTestId('plan-compact').count(), 0);
    assert.equal(
      await completedWork.locator('[data-testid="plan"][data-plan-variant="steps"]').count(),
      0,
    );
    assert.equal(
      await completedWork.locator('[data-testid="plan"][data-plan-variant="document"]').count(),
      1,
    );

    assert.deepEqual(pageErrors, []);
  },
);

test(
  'Mobile 390x844 layout, light/dark themes, long scrollable PlanDock, and read-only SharedSessionPage render cleanly with zero horizontal overflow',
  { timeout: 60_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-steps-mobile-'));
    t.after(() => rm(state, { recursive: true, force: true }));
    const fixture = createStepsHarness();
    const service = new PierService(
      [{ adapter: fixture.adapter, source: 'steps-mobile-fixture' }],
      () => true,
    );
    const listed = (await service.list()).sessions;
    const longPublicId = listed.find((s) => s.nativeId === fixture.longId)!.id;
    const journal = new SendJournal(state);
    const server = buildServer({
      journal,
      service,
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => server.close());
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const owner = new PierClient({ baseUrl: base, token: journal.token });
    const share = await owner.createSessionShare(longPublicId, {
      password: 'steps-share-password',
      mode: 'read-only',
      ttlHours: 24,
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
    });
    page.setDefaultTimeout(8000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(
      `${base}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(longPublicId)}`,
    );

    const dock = page.getByTestId('plan-dock');
    await dock.waitFor();
    assert.equal(await page.getByTestId('work-group').count(), 0);
    assert.equal(await page.getByTestId('plan').count(), 0);
    assert.equal(await page.getByTestId('plan-compact').count(), 0);
    const toggle = page.getByTestId('plan-dock-toggle');
    const toggleBox = await toggle.boundingBox();
    assert.ok(
      toggleBox && toggleBox.height >= 36,
      `mobile PlanDock toggle height=${toggleBox?.height}`,
    );

    // Zero horizontal overflow in collapsed state.
    const collapsedOverflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - window.innerWidth,
      dock:
        (document.querySelector('[data-testid="plan-dock"]')?.scrollWidth ?? 0) -
        (document.querySelector('[data-testid="plan-dock"]')?.clientWidth ?? 0),
    }));
    assert.ok(
      collapsedOverflow.doc <= 1,
      `unexpected page horizontal overflow: ${collapsedOverflow.doc}`,
    );
    assert.ok(
      collapsedOverflow.dock <= 1,
      `unexpected dock horizontal overflow: ${collapsedOverflow.dock}`,
    );

    // Expand 10-step list -> bounded internal scroll + zero horizontal overflow in light & dark themes.
    await toggle.click();
    const panel = page.getByTestId('plan-dock-panel');
    await panel.waitFor();
    const scrollMetrics = await panel.locator('.flow-plan-dock-scroll').evaluate((el) => ({
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    assert.ok(
      scrollMetrics.clientHeight <= 262,
      `expected bounded dock height, got ${scrollMetrics.clientHeight}`,
    );
    assert.ok(
      scrollMetrics.scrollHeight > scrollMetrics.clientHeight,
      '10-step list should scroll vertically inside PlanDock',
    );
    assert.ok(
      scrollMetrics.scrollWidth <= scrollMetrics.clientWidth + 2,
      `unexpected horizontal overflow inside PlanDock scroll (${scrollMetrics.scrollWidth} > ${scrollMetrics.clientWidth})`,
    );

    await page
      .locator('[data-running-bar]')
      .getByText('Recovering and verifying local v0.14.2…')
      .waitFor();
    await checkComposer(page, 'mobile', 'light');
    const lightBg = await dock.evaluate((el) => getComputedStyle(el).backgroundColor);
    await checkComposer(page, 'mobile', 'dark');
    const darkBg = await dock.evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.notEqual(darkBg, lightBg, 'PlanDock surface must adapt to dark theme tokens');
    assert.notEqual(
      darkBg,
      'rgb(255, 255, 255)',
      'PlanDock must not keep hardcoded white in dark mode',
    );

    const darkOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    assert.ok(darkOverflow <= 1, `unexpected dark-mode horizontal overflow: ${darkOverflow}`);

    // Read-only SharedSessionPage displays PlanDock without interactive file chips when no onOpenFile handler is wired.
    const sharePage = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
    });
    sharePage.setDefaultTimeout(8000);
    sharePage.on('pageerror', (err) => pageErrors.push(err.message));
    await sharePage.goto(`${base}/share/${share.id}`);
    await sharePage.locator('#share-password').fill('steps-share-password');
    await sharePage.getByRole('button', { name: '进入会话' }).click();
    await sharePage.getByTestId('read-only').waitFor();
    const sharedDock = sharePage.getByTestId('plan-dock');
    await sharedDock.waitFor();
    await sharePage
      .locator('[data-running-bar]')
      .getByText('Recovering and verifying local v0.14.2…')
      .waitFor();
    assert.equal(await sharePage.getByTestId('plan-dock-count').innerText(), '3/10');
    await sharePage.getByTestId('plan-dock-toggle').click();
    const sharedPanel = sharePage.getByTestId('plan-dock-panel');
    await sharedPanel.waitFor();
    assert.equal(await sharedPanel.getByTestId('file-link-chip').count(), 0);
    assert.equal(await sharePage.getByTestId('work-group').count(), 0);
    assert.equal(await sharePage.getByTestId('plan').count(), 0);
    assert.equal(await sharePage.getByTestId('plan-compact').count(), 0);
    const shareOverflow = await sharePage.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    assert.ok(shareOverflow <= 1, `unexpected share page overflow: ${shareOverflow}`);
    await sharePage.close();

    assert.deepEqual(pageErrors, []);
  },
);

test(
  'React PierSessionEmbed and Vue PlanDock / WorkSteps render structured steps only in PlanDock and omit them from work traces',
  { timeout: 60_000 },
  async (t) => {
    // Part A: React PierSessionEmbed with running structured plan
    const reactSource = `
import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PierSessionEmbed } from '@ai-pier/react';
import '@ai-pier/react/styles.css';

const baseMessages = [
  { id: 'u1', turnId: 't1', role: 'user', text: 'Run checks' },
  {
    id: 'd-table',
    turnId: 't1',
    role: 'assistant',
    text: '## Table Plan\\n\\n| Item | Status |\\n| --- | --- |\\n| DockLink | FinalRow |',
    presentation: { kind: 'plan' },
  },
  {
    id: 'p1',
    turnId: 't1',
    role: 'assistant',
    text: '',
    presentation: { kind: 'plan', steps: [{ text: 'First pass', status: 'in_progress' }] },
  },
  {
    id: 'p2',
    turnId: 't1',
    role: 'assistant',
    text: 'See [spec.md](file:///repo/spec.md)',
    presentation: {
      kind: 'plan',
      steps: [
        { text: 'First pass', status: 'completed' },
        { text: 'Second pass', status: 'in_progress' },
      ],
    },
  },
];

let listener;
let state = 'running';
const client = {
  async read(id) {
    return {
      session: { id, nativeId: id, agent: 'codex', cwd: '/repo', title: 'Embed Plan', updatedAt: '2026-12-16T00:00:00Z', activity: { state } },
      access: { mode: 'read-only', reason: 'test' },
      acceptsImages: false,
      messages: baseMessages,
      turns: [{ id: 't1', status: state === 'running' ? 'running' : 'completed' }],
    };
  },
  async readLive() { return { sessionId: 'embed-plan', version: { epoch: 'e', sequence: 0 }, messages: [] }; },
  async readToolBody() { throw new Error('unused'); },
  async approvals() { return []; },
  async decide() {},
  async interrupt() {},
  async send() { return { nativeId: 'x' }; },
  subscribe(cb) { listener = cb; return () => { listener = undefined; }; },
  async image() { throw new Error('unused'); },
  async html() { throw new Error('unused'); },
};

function App() {
  const [openedPath, setOpenedPath] = useState('');
  return createElement('div', { style: { maxWidth: '640px', margin: '12px auto' } },
    createElement('output', { 'data-testid': 'embed-opened-file' }, openedPath),
    createElement('button', {
      type: 'button',
      onClick: () => {
        state = 'idle';
        listener?.({ sessionId: 'embed-plan', type: 'session.activity' });
      },
    }, 'Finish Embed Turn'),
    createElement(PierSessionEmbed, {
      client,
      sessionId: 'embed-plan',
      mode: 'read-only',
      locale: 'en',
      onOpenFile: (ref) => setOpenedPath(ref.path),
    }),
  );
}
createRoot(document.getElementById('root')).render(createElement(App));
`;
    const reactDir = fileURLToPath(new URL('../packages/react', import.meta.url));
    const reactBundle = await build({
      stdin: {
        contents: reactSource,
        sourcefile: 'embed-plan.ts',
        resolveDir: reactDir,
        loader: 'ts',
      },
      outdir: 'out',
      entryNames: 'embed-plan',
      format: 'esm',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      minify: true,
      write: false,
      bundle: true,
    });
    const reactAssets = new Map(
      reactBundle.outputFiles.map((f) => ['/' + basename(f.path), f.contents]),
    );
    const reactServer = createServer((req, res) => {
      if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(
          '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/embed-plan.css"></head><body><div id="root"></div><script type="module" src="/embed-plan.js"></script></body></html>',
        );
        return;
      }
      const file = reactAssets.get(req.url ?? '');
      if (!file) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', req.url?.endsWith('.css') ? 'text/css' : 'text/javascript');
      res.end(file);
    });
    await new Promise<void>((resolveListen, reject) => {
      reactServer.once('error', reject);
      reactServer.listen(0, '127.0.0.1', resolveListen);
    });
    t.after(() => new Promise<void>((r) => reactServer.close(() => r())));
    const reactAddr = reactServer.address();
    assert.ok(reactAddr && typeof reactAddr === 'object');

    // Part B: Vue PlanDock + WorkSteps reactive test
    const vueTemp = await mkdtemp(join(tmpdir(), 'pier-vue-plan-'));
    t.after(() => rm(vueTemp, { recursive: true, force: true }));
    await writeFile(
      join(vueTemp, 'index.html'),
      '<!doctype html><html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="/host.css"><main id="app"></main><script type="module" src="/host.js"></script></html>',
    );
    const vueSource = `
import { createApp, defineComponent, h, ref } from 'vue';
import { PlanDock, RunningBar, WorkSteps } from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';

const App = defineComponent({
  setup() {
    const active = ref(true);
    const openedFile = ref('');
    const focus = ref({ text: '正在核对步骤', since: new Date(Date.now() - 15_000).toISOString() });
    const messages = ref([
      { id: 'u1', turnId: 't1', role: 'user', text: 'Vue steps' },
      {
        id: 'vr1',
        turnId: 't1',
        role: 'tool',
        text: '',
        presentation: { kind: 'tool', name: 'Read', actionKind: 'read', readPath: 'a.ts', status: 'completed' },
      },
      {
        id: 'vp1',
        turnId: 't1',
        role: 'assistant',
        text: '',
        presentation: { kind: 'plan', steps: [{ text: 'Vue 旧快照', status: 'in_progress' }] },
      },
      {
        id: 'vr2',
        turnId: 't1',
        role: 'tool',
        text: '',
        presentation: { kind: 'tool', name: 'Read', actionKind: 'read', readPath: 'b.ts', status: 'completed' },
      },
      {
        id: 'vdoc',
        turnId: 't1',
        role: 'assistant',
        text: '## Vue 文档计划\\n\\n| 模块 | 状态 |\\n| --- | --- |\\n| VueTable | 末行完整 |',
        presentation: { kind: 'plan' },
      },
      {
        id: 'vp2',
        turnId: 't1',
        role: 'assistant',
        text: '详见 [vue-plan.md](file:///repo/vue-plan.md)',
        presentation: {
          kind: 'plan',
          steps: [
            { text: 'Vue 步骤一', status: 'completed' },
            { text: 'Vue 步骤二', status: 'in_progress' },
          ],
        },
      },
    ]);
    return () => h('div', { style: { maxWidth: '640px', margin: '12px auto' } }, [
      h('output', { 'data-testid': 'vue-opened-file' }, openedFile.value),
      h('button', { type: 'button', onClick: () => {
        messages.value[5].presentation.steps[1].status = 'skipped';
        focus.value.text = '检查跳过项';
      } }, '跳过第二步'),
      h('button', { type: 'button', onClick: () => {
        messages.value[5].presentation.steps[1].status = 'completed';
      } }, '全部完成'),
      h('button', { type: 'button', onClick: () => { active.value = false; } }, '结束轮次'),
      h(WorkSteps, { messages: messages.value.slice(1), live: active.value }),
      h(RunningBar, { activity: { state: active.value ? 'running' : 'idle', focus: focus.value } }),
      h(PlanDock, {
        sessionId: 'vue-plan',
        messages: messages.value,
        latestPlan: {
          messageId: 'vp2',
          exchangeId: 'u1',
          text: '详见 [vue-plan.md](file:///repo/vue-plan.md)',
          turnId: 't1',
          steps: messages.value[5].presentation.steps,
        },
        turns: [{ id: 't1', status: active.value ? 'running' : 'completed' }],
        active: active.value,
        onOpenFile: (ref) => {
          openedFile.value = ref.path;
        },
      }),
    ]);
  },
});
createApp(App).mount('#app');
`;
    const vueDir = fileURLToPath(new URL('../packages/vue', import.meta.url));
    const vueServer = await context({
      stdin: { contents: vueSource, resolveDir: vueDir, loader: 'ts' },
      outfile: join(vueTemp, 'host.js'),
      bundle: true,
      format: 'esm',
      jsx: 'automatic',
      define: {
        'process.env.NODE_ENV': '"production"',
        __VUE_OPTIONS_API__: 'true',
        __VUE_PROD_DEVTOOLS__: 'false',
        __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
      },
    });
    t.after(() => vueServer.dispose());
    const { port: vuePort } = await vueServer.serve({
      host: '127.0.0.1',
      port: 0,
      servedir: vueTemp,
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const errors: string[] = [];

    // Verify React PierSessionEmbed
    const reactPage = await browser.newPage({ viewport: { width: 800, height: 700 } });
    reactPage.setDefaultTimeout(8000);
    reactPage.on('pageerror', (err) => errors.push(err.message));
    await reactPage.goto('http://127.0.0.1:' + reactAddr.port);
    const embedDock = reactPage.getByTestId('plan-dock');
    await embedDock.waitFor();
    assert.equal(await reactPage.getByTestId('plan-dock-count').innerText(), '1/2');
    assert.equal(await reactPage.getByTestId('plan-dock-current').innerText(), 'Second pass');
    assert.equal(await reactPage.getByTestId('plan-compact').count(), 0);
    assert.equal(
      await reactPage.locator('[data-testid="plan"][data-plan-variant="steps"]').count(),
      0,
    );
    // Expand running work trace -> completed doc plan before trailing hidden steps renders its final table row immediately.
    await reactPage.getByTestId('work-group').locator('button').click();
    await reactPage
      .locator('[data-testid="plan"][data-plan-variant="document"]')
      .getByRole('cell', { name: 'FinalRow', exact: true })
      .waitFor();
    // Expand PlanDock -> clickable file:// chip invokes PierSessionEmbed onOpenFile.
    await reactPage.getByTestId('plan-dock-toggle').click();
    const embedPanel = reactPage.getByTestId('plan-dock-panel');
    await embedPanel.waitFor();
    await embedPanel.getByTestId('file-link-chip').click();
    assert.equal(await reactPage.getByTestId('embed-opened-file').innerText(), '/repo/spec.md');
    await reactPage.getByRole('button', { name: 'Finish Embed Turn' }).click();
    await reactPage.locator('[data-running-bar]').waitFor({ state: 'detached' });
    assert.ok(await embedDock.isVisible());
    assert.equal(await embedDock.locator('.flow-plan-spinner').count(), 0);
    assert.equal(await reactPage.getByTestId('plan-compact').count(), 0);
    assert.equal(
      await reactPage.locator('[data-testid="plan"][data-plan-variant="steps"]').count(),
      0,
    );
    await reactPage.close();

    // Verify Vue PlanDock & WorkSteps (including in-place Vue proxy mutation, non-streaming table row, and onOpenFile)
    const vuePage = await browser.newPage({ viewport: { width: 800, height: 700 } });
    vuePage.setDefaultTimeout(8000);
    vuePage.on('pageerror', (err) => errors.push(err.message));
    await vuePage.goto('http://127.0.0.1:' + vuePort);
    assert.equal(await vuePage.getByTestId('plan-compact').count(), 0);
    assert.equal(
      await vuePage.locator('[data-testid="plan"][data-plan-variant="steps"]').count(),
      0,
    );
    const vueDocPlan = vuePage.locator('[data-testid="plan"][data-plan-variant="document"]');
    assert.equal(await vueDocPlan.count(), 1);
    await vueDocPlan.getByRole('cell', { name: '末行完整', exact: true }).waitFor();
    await vuePage.locator('.flow-action-heading').filter({ hasText: '读取 2 个文件' }).waitFor();
    const vueDock = vuePage.getByTestId('plan-dock');
    await vueDock.waitFor();
    await vuePage.locator('[data-running-bar]').getByText('正在核对步骤').waitFor();
    assert.ok(parseInt(await vuePage.locator('.flow-running-clock').innerText()) >= 15);
    assert.equal(await vuePage.getByTestId('plan-dock-count').innerText(), '1/2');
    assert.equal(await vuePage.getByTestId('plan-dock-current').innerText(), 'Vue 步骤二');
    await vuePage.getByTestId('plan-dock-toggle').click();
    const vueDockPanel = vuePage.getByTestId('plan-dock-panel');
    await vueDockPanel.waitFor();
    await vueDockPanel.getByTestId('file-link-chip').click();
    assert.equal(await vuePage.getByTestId('vue-opened-file').innerText(), '/repo/vue-plan.md');
    await vuePage.getByRole('button', { name: '跳过第二步' }).click();
    await vuePage
      .getByTestId('plan-dock-current')
      .filter({ hasText: '已完成（1 项已跳过）' })
      .waitFor();
    await vuePage.locator('[data-running-bar]').getByText('检查跳过项').waitFor();
    await vuePage.getByRole('button', { name: '全部完成' }).click();
    await vuePage.getByTestId('plan-dock-current').filter({ hasText: '全部步骤已完成' }).waitFor();
    await vuePage.getByRole('button', { name: '结束轮次' }).click();
    await vueDock.waitFor({ state: 'detached' });
    await vuePage.close();

    assert.deepEqual(errors, []);
  },
);

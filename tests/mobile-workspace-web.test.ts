import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, devices, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type {
  Adapter,
  Message,
  NativeSession,
  ProviderProfile,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { pickPierSelectOption } from './helpers/pier-select.ts';
import { createCronPlugin } from '../plugins/cron/src/index.ts';
import { createFilesPlugin } from '../plugins/files/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import { createTerminalPlugin } from '../plugins/terminal/src/index.ts';
import {
  createUsagePlugin,
  emptyMetrics,
  type UsageSessionResponse,
} from '../plugins/usage/src/index.ts';
import type { QuotaSessionResponse } from '../plugins/usage/src/quota-model.ts';
import {
  openMobileCompose,
  openMobileSessionList,
  openSessionMenu,
  waitForMobileLayer,
  waitForOverlayHistorySettled,
} from './helpers/mobile-nav.ts';

const quotaProvider: ProviderProfile = {
  id: 'custom-gateway',
  label: 'Gateway',
  mode: 'proxy',
  hasCredentials: false,
};

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-layout-'));
  const sessions: NativeSession[] = ['lead', 'first', 'second', 'project'].map((nativeId, i) => ({
    nativeId,
    title: ['项目计划与交付评审', '整理反馈并核对界面交互', '检查长标题和窄屏可用性', '阶段一'][i],
    // One waiting-input session guarantees the Console badge exists on every width.
    activity: { state: nativeId === 'project' ? 'waiting-input' : 'running' },
    cwd: join(dir, 'workspaces', 'release-planning-and-design', 'project'),
    updatedAt: new Date().toISOString(),
  }));
  const messages: Message[] = Array.from({ length: 32 }, (_, i) => ({
    id: 'm' + i,
    role: i % 2 ? 'assistant' : 'user',
    at: '2026-12-23T14:17:00.000Z',
    text:
      i % 2
        ? '已核对日程和项目资料，下一步将把各小组提交的方案合并到评审文档，并附上需要讨论的问题。'
        : i === 30
          ? '<pier-matter-events>\n- child=请对 `/workspace/.worktrees/feature-durable-batch-queue-1223`（分支 `feat/durable-queue`）执行严格只读性能与安全复审 | sessionId=codex.layout.first | delegationId=del-1 | matter=设计工作组 | status=reviewing | rounds=1/20\n</pier-matter-events>'
          : '请整理第 ' + (i / 2 + 1) + ' 轮反馈。',
  }));
  const lookup = async (id: string) => {
    const record = sessions.find((s) => s.nativeId === id);
    assert.ok(record);
    return record;
  };
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    sessionProvider: () => quotaProvider.id,
    async list() {
      return sessions;
    },
    lookup,
    async read(id) {
      return { session: await lookup(id), messages, access: { mode: 'reply' } };
    },
    async create() {
      assert.fail('Unexpected create');
    },
    async send() {
      assert.fail('Unexpected send');
    },
  };
  const entryFile = join(dir, 'views.js');
  await writeFile(
    entryFile,
    `
    export function register(host) {
      const views = [
        { id: 'contacts', title: '通讯', order: 20 },
        { id: 'reports', title: '项目报告与工作记录'.repeat(6), placement: 'secondary' }
      ];
      if (location.search.includes('extra')) views.push({ id: 'calendar', title: '日程' });
      const dispose = views.map(view => host.registerWorkspaceView({
        ...view, icon: 'layers', mount() {}
      }));
      return () => dispose.forEach(remove => remove());
    }
  `,
  );
  const service = new PierService([{ adapter, source: 'layout' }], () => true);
  const journal = new SendJournal(dir);
  const server = buildServer({
    service,
    journal,
    webRoot: resolve('apps/web/dist'),
    plugins: [
      { id: 'contacts', name: 'Contacts', protocolVersion: 1, web: { entryFile } },
      createCronPlugin(),
      createMattersPlugin(),
      createFilesPlugin(),
      createTerminalPlugin(),
      createUsagePlugin({ disableAutoDiscovery: true, disableStartupScan: true, runtimeRoots: [] }),
    ],
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl: base, token: journal.token });
  const matters = new MattersClient(client);
  const root = await matters.createMatter({
    title: '设计工作组年度项目计划与用户反馈汇总及后续跟进事项',
  });
  const sub = await matters.createMatter({
    title: '项目进展与下一阶段的设计评审和交付计划'.repeat(2),
    parentId: root.id,
  });
  await matters.upsertMatterMemory(root.id, {
    key: 'goals',
    title: '计划',
    content: '跟踪评审进展',
  });
  const records = (await client.list()).sessions;
  const id = (nativeId: string) => records.find((s) => s.nativeId === nativeId)!.id;
  for (const { nativeId } of sessions) {
    await matters.assignSessionMatter(nativeId === 'project' ? sub.id : root.id, {
      sessionId: id(nativeId),
      role: nativeId === 'lead' ? 'coordinator' : 'member',
      contextMode: 'organize',
    });
    if (nativeId === 'first' || nativeId === 'second') {
      await matters.createDelegation({
        matterId: root.id,
        supervisorSessionId: id('lead'),
        childSessionId: id(nativeId),
        goal: '检查项目计划',
      });
    }
  }
  return {
    home: base + '/#token=' + encodeURIComponent(journal.token),
    lead: id('lead'),
    matterId: root.id,
  };
}

async function checkBounds(page: Page, name: string) {
  const overflow = await page
    .locator(
      'html, .app-frame, .nav-rail, .nav-rail-group, .home-form:visible, .home-env:visible, .home-env-summary:visible, .side-scroll:visible, .thread-head:visible, .thread-head-actions:visible',
    )
    .evaluateAll((els) =>
      els
        .filter((el) => el.scrollWidth > el.clientWidth)
        .map((el) => [el.className, el.scrollWidth, el.clientWidth]),
    );
  assert.deepEqual(overflow, [], name);
  const outside = await page
    .locator(':is(.nav-rail, .thread-head) :is(button, summary):visible')
    .evaluateAll((els) =>
      els.flatMap((el) => {
        const { left, right } = el.getBoundingClientRect();
        return left < 0 || right > innerWidth - 2 ? [[el.className, left, right]] : [];
      }),
    );
  assert.deepEqual(outside, [], name);
  const dir = process.env.PIER_SAVE_SCREENSHOTS_DIR;
  if (dir) await page.screenshot({ path: join(dir, name + '.png') });
}

async function checkRail(page: Page, name: string, views = 4) {
  const rail = page.locator('.nav-rail');
  await rail
    .locator('[role=tab]')
    .nth(views - 1)
    .waitFor();
  assert.equal(await rail.locator('.nav-rail-utilities .rail-btn:visible').count(), 6);
  assert.equal(await rail.getByTestId('command-palette-trigger').count(), 0);
  await page.locator('.pier-session-sidebar').getByTestId('command-palette-trigger').waitFor();

  // Desktop top search matches views/commands inline without empty-sessions state, and Cmd/Ctrl+K toggles cleanly without double-triggering.
  const topSearch = page.locator('.pier-session-sidebar .search input');
  await topSearch.fill('用量');
  const usageMatch = page.getByTestId('sidebar-command-match').filter({ hasText: '用量 & 额度' });
  await usageMatch.waitFor();
  assert.equal(await page.locator('.pier-session-sidebar .empty').count(), 0);
  await usageMatch.click();
  await page.getByTestId('pier-usage-dashboard').waitFor();
  // Even on a full-screen plugin view, Ctrl+K opens and toggles the unified palette cleanly.
  await page.keyboard.press('Control+k');
  const palette = page.getByTestId('command-palette-dialog');
  await palette.waitFor({ state: 'visible' });
  await palette.getByRole('option').filter({ hasText: '项目计划与交付评审' }).waitFor();
  await page.keyboard.press('Control+k');
  await palette.waitFor({ state: 'hidden' });
  await rail.locator('[role=tab]').first().click();
  assert.equal(await topSearch.inputValue(), '');

  const inset = await rail.locator('.rail-btn-dot').evaluate((dot) => {
    const tab = dot.parentElement!.getBoundingClientRect();
    const rect = dot.getBoundingClientRect();
    return Math.min(tab.right - rect.right, rect.top - tab.top);
  });
  assert.ok(inset >= 4, 'Status dot touches the tab edge');
  await page.getByTestId('nav-more-views-trigger').click();
  await page.getByTestId('nav-more-views-menu').getByText('用量 & 额度', { exact: true }).waitFor();
  await checkBounds(page, name + 'more');
  await page.getByTestId('nav-more-views-trigger').click();
}

async function checkTabBar(page: Page, name: string, hasExtra = false) {
  const bar = page.getByTestId('mobile-tabbar');
  await bar.waitFor();
  assert.equal(await bar.getByTestId('mobile-tab-search').count(), 0);
  const cells = bar.locator('.mobile-tab');
  const expectedLabels = ['会话', '通讯', '定时任务', '常用', '更多'];
  await cells.nth(expectedLabels.length - 1).waitFor();
  // Wait for the separately bundled cron plugin (order: 40) to finish registering
  // before asserting the ordered primary tab labels, even when `?extra` loads a
  // faster un-ordered view (`日程`) in the inline test plugin bundle.
  await bar.locator('.mobile-tab-label', { hasText: '定时任务' }).waitFor();
  assert.equal(await cells.count(), expectedLabels.length);
  assert.deepEqual(await cells.locator('.mobile-tab-label').allInnerTexts(), expectedLabels);
  if (hasExtra) {
    assert.equal(await bar.locator('.mobile-tab-label', { hasText: '日程' }).count(), 0);
  }
  const boxes = await cells.evaluateAll((els) =>
    els.map((el) => {
      const rect = el.getBoundingClientRect();
      return { width: rect.width, height: rect.height, text: el.textContent?.trim() ?? '' };
    }),
  );
  assert.ok(
    boxes.every((box) => box.width >= 44 && box.height >= 49 && box.text.length > 0),
    JSON.stringify(boxes),
  );
  const inset = await page.getByTestId('mobile-tab-attention-badge').evaluate((badge) => {
    const cell = badge.closest('.mobile-tab')!.getBoundingClientRect();
    const rect = badge.getBoundingClientRect();
    return Math.min(
      rect.top - cell.top,
      cell.right - rect.right,
      rect.left - cell.left,
      cell.bottom - rect.bottom,
    );
  });
  assert.ok(inset >= 4, 'Badge touches the tab cell edge: ' + inset);
  await page.getByTestId('mobile-tab-more').click();
  const more = page.getByTestId('mobile-more-page');
  await more.waitFor();
  await more.getByText('用量 & 额度', { exact: true }).waitFor();
  await checkBounds(page, name + 'more');
  await page.getByTestId('mobile-tab-console').click();
  await waitForMobileLayer(page, 'list');

  // Typing directly in the top search box matches secondary views/commands without showing an empty-sessions state.
  const root = page.url();
  const topSearch = page.locator('.pier-session-sidebar .search input');
  await topSearch.fill('用量');
  const usageMatch = page.getByTestId('sidebar-command-match').filter({ hasText: '用量 & 额度' });
  await usageMatch.waitFor();
  assert.equal(await page.locator('.pier-session-sidebar .empty').count(), 0);
  await usageMatch.click();
  await waitForMobileLayer(page, 'view');
  await page.getByTestId('pier-usage-dashboard').waitFor();
  await page.goBack();
  await waitForMobileLayer(page, 'list');
  assert.equal(page.url(), root);
  assert.equal(await topSearch.inputValue(), '');
  await waitForOverlayHistorySettled(page);

  // Clicking the in-box command-palette trigger opens the unified palette and one Back from a secondary view restores the list.
  await page.getByTestId('command-palette-trigger').click();
  const palette = page.getByTestId('command-palette-dialog');
  await palette.getByRole('option').filter({ hasText: '用量 & 额度' }).click();
  await palette.waitFor({ state: 'hidden' });
  await waitForMobileLayer(page, 'view');
  await page.getByTestId('pier-usage-dashboard').waitFor();
  await page.goBack();
  await waitForMobileLayer(page, 'list');
  assert.equal(page.url(), root);
  await waitForOverlayHistorySettled(page);
}

async function checkHome(page: Page, mobile: boolean, name: string, matterId: string) {
  const summary = page.getByTestId('home-env-summary');
  await summary.waitFor();
  await summary.getByText('…/project', { exact: true }).waitFor();
  await summary.getByText('独立会话', { exact: true }).waitFor();
  assert.equal(await page.getByTestId('home-env-panel').isVisible(), false);
  if (mobile) {
    // Compose is pushed from the list root: a labelled back control sits top-left above the title.
    const title = await page.locator('.home-title').boundingBox();
    const back = page.getByTestId('mobile-sidebar-toggle');
    const menu = await back.boundingBox();
    assert.ok(
      title && menu && menu.x <= 14 && menu.y + menu.height <= title.y + 1 && menu.height >= 44,
      JSON.stringify({ title, menu }),
    );
    assert.equal((await back.innerText()).trim(), '会话列表');
  }
  await checkBounds(page, name + 'home');

  await summary.click();
  const panel = page.getByTestId('home-env-panel');
  await panel.waitFor({ state: 'visible' });
  await panel.getByTestId('home-mcp-toggle').waitFor();
  const fields = panel.getByTestId('new-session-matter-row');
  await fields.waitFor();
  const layout = await panel.evaluate((el) => {
    const input = el.querySelector<HTMLInputElement>('input[data-testid=new-session-cwd-input]')!;
    const toggle = el.querySelector('.dir-picker-toggle')!.getBoundingClientRect();
    const row = el.querySelector('.launch-matter-row')!.getBoundingClientRect();
    const mcp = el.querySelector('[data-testid=home-mcp-toggle]')!.getBoundingClientRect();
    return {
      pathOverflows: input.scrollWidth > input.clientWidth,
      overflow: getComputedStyle(input).textOverflow,
      clearance: toggle.left - input.getBoundingClientRect().right,
      mcpBelowMatter: mcp.top > row.bottom,
    };
  });
  assert.ok(
    layout.pathOverflows && layout.clearance >= 6 && layout.mcpBelowMatter,
    JSON.stringify(layout),
  );
  assert.equal(layout.overflow, 'ellipsis');
  async function checkSelects(count: number) {
    const metrics = await fields.locator('[data-pier-select-trigger]').evaluateAll((els) =>
      els.map((el) => {
        const valueEl = el.querySelector<HTMLElement>('.pier-select-value');
        const valueStyle = valueEl ? getComputedStyle(valueEl) : getComputedStyle(el);
        return {
          role: el.getAttribute('role'),
          textOverflow: valueStyle.textOverflow,
          top: Math.round(el.getBoundingClientRect().top),
        };
      }),
    );
    assert.equal(metrics.length, count);
    for (const item of metrics) {
      assert.equal(item.role, 'combobox');
      assert.equal(item.textOverflow, 'ellipsis');
      assert.ok(Math.abs(item.top - metrics[0]!.top) <= 2, JSON.stringify(metrics));
    }
  }
  await checkSelects(1);
  await pickPierSelectOption(page, panel.getByLabel('所属事项'), matterId);
  await pickPierSelectOption(page, panel.getByLabel('事项角色'), 'member');
  await checkSelects(2);
  await checkBounds(page, name + 'selected');
  await pickPierSelectOption(page, panel.getByLabel('所属事项'), '');
  await panel.getByRole('button', { name: mobile ? '完成' : '关闭', exact: true }).click();
  await panel.waitFor({ state: 'hidden' });
  if (mobile) await waitForOverlayHistorySettled(page);
}

async function checkDrawer(page: Page, name: string) {
  await page.locator('.is-nested-session').nth(1).waitFor();
  const geometry = await page.getByTestId('matter-tree').evaluate((tree) => {
    const box = (selector: string) => tree.querySelector(selector)!.getBoundingClientRect();
    const scope = [...tree.querySelectorAll('.matter-scope-bar button')].map((el) =>
      el.getBoundingClientRect(),
    );
    const titles = [
      ...tree.querySelectorAll(
        '.matter-scope-dropdown-label, .matter-focus-name, .matter-sub-title',
      ),
    ];
    const children = [...tree.querySelectorAll('.is-nested-session')];
    const lines = children.map((row) => {
      const rect = row.getBoundingClientRect();
      const line = getComputedStyle(row, '::before');
      const top = rect.top + parseFloat(line.top);
      return {
        top,
        bottom: top + parseFloat(line.height),
        left: rect.left + parseFloat(line.left),
        painted: line.content !== 'none' && line.backgroundImage !== 'none',
      };
    });
    const parent = box('.session-list .runtime-badge');
    return {
      scopeFits:
        scope.length === 5 &&
        scope.every(
          (r, i) =>
            r.height >= 28 &&
            r.top === scope[0].top &&
            (i === 0 || r.left > scope[i - 1].right) &&
            r.right <= box('.matter-scope-bar').right,
        ),
      ellipsized:
        titles.length === 3 &&
        titles.every(
          (el) =>
            el.scrollWidth > el.clientWidth &&
            el.clientWidth > 32 &&
            getComputedStyle(el).textOverflow === 'ellipsis',
        ),
      spacing: [
        box('.matter-focus-mem').left - box('.matter-focus-name').right,
        box('.matter-sub-toggle .matter-node-count').left - box('.matter-sub-title').right,
        box('.matter-sub-actions').left - box('.matter-sub-toggle .matter-node-count').right,
      ],
      lines,
      parentCenter: parent.left + parent.width / 2,
    };
  });
  assert.ok(
    geometry.scopeFits && geometry.ellipsized && geometry.spacing.every((gap) => gap >= 5),
    JSON.stringify(geometry),
  );
  const [first, second] = geometry.lines;
  assert.ok(
    first.painted &&
      second.painted &&
      Math.abs(first.bottom - second.top) < 1 &&
      first.left === second.left &&
      Math.abs(first.left - geometry.parentCenter) < 1,
    JSON.stringify(geometry),
  );
  await checkBounds(page, name + 'drawer');
}

// Observe the painted intersection. A long message may begin above the scrollport.
async function checkMessages(page: Page, mobile: boolean, atStart: boolean) {
  const geometry = await page.getByTestId('transcript').evaluate(async (list) => {
    const head = document.querySelector('.thread-head')!;
    const viewport = list.getBoundingClientRect();
    const messages = list.querySelectorAll('[data-message-id]');
    const first = await new Promise<IntersectionObserverEntry>((resolve, reject) => {
      const observer = new IntersectionObserver((entries) => {
        observer.disconnect();
        const visible = entries.find((entry) => entry.intersectionRect.height > 0);
        if (visible) resolve(visible);
        else reject(new Error('No messages visible'));
      });
      messages.forEach((message) => observer.observe(message));
    });
    return {
      border: parseFloat(getComputedStyle(head).borderBottomWidth),
      headerBottom: head.getBoundingClientRect().bottom,
      viewportTop: viewport.top,
      messageTop: first.intersectionRect.top,
      boxTop: first.boundingClientRect.top,
      scroll: list.scrollTop,
    };
  });
  const gap = mobile ? 12 : 0;
  assert.ok(
    geometry.border >= 1 &&
      geometry.viewportTop >= geometry.headerBottom + gap &&
      geometry.messageTop >= geometry.headerBottom + gap,
    JSON.stringify(geometry),
  );
  if (atStart)
    assert.ok(
      geometry.scroll === 0 && geometry.boxTop >= geometry.headerBottom + gap,
      JSON.stringify(geometry),
    );
  else assert.ok(geometry.scroll > 0);
}

async function checkSession(page: Page, mobile: boolean, name: string) {
  const head = page.locator('.thread-head');
  const tools = head.getByTestId('plugin-sidepane-tools-trigger');
  const title = head.getByTestId('thread-title');
  const surface = page.getByTestId('thread-surface');
  const session = page.url();
  const viewport = page.viewportSize()!;
  const theme = await page.locator('html').getAttribute('data-theme');
  const list = page.getByTestId('transcript');
  await page.getByTestId('reply-input').waitFor();
  await tools.waitFor();
  await page.locator('[data-message-id]').last().waitFor();
  await mkdir(resolve('dist/quota-visual'), { recursive: true });
  async function shot(label: string) {
    await page.screenshot({
      path: resolve('dist/quota-visual', label + '.png'),
      animations: 'disabled',
    });
  }

  async function checkHeader(density: string, minTitle: number) {
    await page.locator(`.thread-head[data-density="${density}"]`).waitFor();
    const layout = await head.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const title = el.querySelector('h2')!.getBoundingClientRect();
      const buttons = [...el.querySelectorAll('button, summary')]
        .filter((button) => button.checkVisibility({ visibilityProperty: true }))
        .map((button) => {
          const { top, bottom, left, right, width, height } = button.getBoundingClientRect();
          return { center: (top + bottom) / 2, left, right, width, height };
        });
      return {
        width: rect.width,
        height: rect.height,
        title: title.width,
        titleRight: title.right,
        buttons,
      };
    });
    const detail = JSON.stringify(layout);
    assert.ok(layout.height <= 52 && layout.title >= minTitle, detail);
    assert.ok(layout.buttons.length <= 7, detail);
    assert.ok(
      layout.buttons.every(
        (item, i) =>
          Math.abs(item.center - layout.buttons[0].center) <= 1 &&
          (i === 0 || item.left >= layout.buttons[i - 1].right),
      ),
      detail,
    );
    assert.ok(layout.titleRight <= layout.buttons[mobile ? 1 : 0].left, detail);
    if (mobile) {
      assert.equal(layout.buttons.length, 4, detail);
      assert.ok(
        layout.buttons.every(({ width, height }) => width >= 40 && height >= 34),
        detail,
      );
      assert.equal(await head.locator('.back').isVisible(), true);
      assert.equal(await head.locator('[data-pier-slot]').count(), 0);
    } else {
      await head.getByRole('button', { name: '对话目录' }).waitFor();
    }
    await checkBounds(page, name + density);
  }
  async function checkPopup(id: string) {
    const popup = page.getByTestId(id);
    await popup.waitFor();
    await popup.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((a) => a.finished));
    });
    const box = await popup.boundingBox();
    const { width, height } = page.viewportSize()!;
    assert.ok(
      box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height,
      JSON.stringify(box),
    );
    if (mobile) {
      await page.waitForFunction(() => !!history.state?.pierOverlayKey);
      await page.goBack();
      assert.equal(page.url(), session);
    } else await page.keyboard.press('Escape');
    await popup.waitFor({ state: 'hidden' });
    await waitForOverlayHistorySettled(page);
  }
  async function checkContext(density: string) {
    const slot = page.locator(`[data-pier-header-density="${density}"]`);
    await slot.getByTestId('thread-matter-badge').waitFor();
    await slot.getByTestId('thread-matter-menu').waitFor();
    await slot.getByTestId('pier-usage-badge').getByText('1.24B').waitFor();
    await slot
      .getByTestId('pier-session-quota-badge')
      .getByText(quotaProvider.label, { exact: true })
      .waitFor();
    if (density === 'inline') {
      assert.ok(
        await slot.evaluate((el) => el.clientWidth <= 240 && el.scrollWidth <= el.clientWidth + 1),
      );
    } else {
      assert.equal(await head.locator('.thread-head-plugins').count(), 0);
      await slot.locator('.pier-usage-badge-hit').waitFor();
    }
  }

  if (!mobile) await checkContext('inline');
  await checkHeader(
    mobile ? 'stacked' : 'full',
    mobile ? (viewport.width === 390 ? 150 : 120) : 240,
  );
  await checkMessages(page, mobile, false);
  await shot(mobile ? `${viewport.width}-${theme}` : `1440-full-${theme}`);
  assert.equal(await head.getByTestId('thread-provider-badge').count(), 0);
  await tools.click();
  await checkPopup('plugin-sidepane-tools-menu');
  await openSessionMenu(page);
  await surface.getByRole('button', { name: '分享会话' }).waitFor();
  await surface.getByRole('button', { name: '复制 ID' }).waitFor();
  await surface.getByTestId('thread-provider-badge').waitFor();
  // 16 total user exchanges minus 1 synthetic <pier-*-events> envelope => 15 human prompts.
  const outline = surface.getByRole('button', { name: '对话目录 15' });
  const commands = surface.getByRole('button', { name: '搜索与命令' });
  await outline.waitFor();
  if (mobile) {
    await checkContext('sheet');
    await shot(name + 'menu');
    await commands.scrollIntoViewIfNeeded();
    await shot(name + 'menu-actions');
  }
  await checkPopup('thread-surface');
  const palette = page.getByTestId('command-palette-dialog');
  const historyLength = await page.evaluate(() => history.length);
  async function openCommands() {
    await openSessionMenu(page);
    await commands.click();
    await surface.waitFor({ state: 'hidden' });
    await palette.waitFor();
    await palette.getByRole('option').filter({ hasText: '用量 & 额度' }).waitFor();
    if (mobile) await page.waitForFunction(() => history.state?.pierOverlay === 'command-palette');
  }
  await openCommands();
  await palette.getByRole('option').filter({ hasText: '项目计划与交付评审' }).waitFor();
  if (mobile) {
    await shot(name + 'commands');
    await checkPopup('command-palette-dialog');
    await openCommands();
  }
  await page.keyboard.press('Escape');
  await palette.waitFor({ state: 'hidden' });
  await waitForOverlayHistorySettled(page);
  assert.equal(page.url(), session);
  assert.equal(await page.evaluate(() => history.length), historyLength);
  await title.click();
  await outline.click();
  await page.locator('.thread-outline').waitFor();
  if (mobile) {
    await checkPopup('conversation-navigator-sheet');
  } else {
    await page.getByTestId('conversation-navigator-drawer').waitFor();
    await page.keyboard.press('Escape');
    await page.getByTestId('conversation-navigator-drawer').waitFor({ state: 'hidden' });
  }
  if (mobile) {
    const safe = await page
      .locator('.compose-context-cwd')
      .evaluate((el) => innerHeight - el.getBoundingClientRect().bottom);
    assert.ok(safe >= 34);
    assert.equal(await page.getByTestId('outline-fab').count(), 0);
    await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight / 2;
    });
    // Mobile floating OutlineFab is permanently removed to guarantee zero bottom obstruction.
    assert.equal(await page.getByTestId('outline-fab').count(), 0);
    const navTrigger = page.getByTestId('conversation-nav-trigger');
    await navTrigger.waitFor();
    const callbackGeometry = await page
      .locator('[data-message-id="m30"] .flow-user-meta')
      .evaluate((meta) => {
        const tag = meta.querySelector<HTMLElement>('.flow-plugin-tag');
        const chip = meta.querySelector<HTMLElement>('.flow-mention-chip');
        const chipLabel = chip?.querySelector<HTMLElement>('.flow-mention-chip-label');
        const tagRect = tag?.getBoundingClientRect();
        const chipRect = chip?.getBoundingClientRect();
        const metaRect = meta.getBoundingClientRect();
        return {
          pillsOnly: meta.getAttribute('data-pills-only'),
          tagText: tag?.textContent?.trim(),
          tagHeight: tagRect?.height ?? 0,
          tagWhiteSpace: tag ? getComputedStyle(tag).whiteSpace : '',
          chipHeight: chipRect?.height ?? 0,
          chipBorderTop: chip ? parseFloat(getComputedStyle(chip).borderTopWidth) : 0,
          chipTextAlign: chip ? getComputedStyle(chip).textAlign : '',
          chipEllipsized: chipLabel
            ? getComputedStyle(chipLabel).textOverflow === 'ellipsis'
            : false,
          withinMeta:
            !!tagRect &&
            !!chipRect &&
            tagRect.right <= metaRect.right + 1 &&
            chipRect.right <= metaRect.right + 1,
        };
      });
    assert.equal(callbackGeometry.pillsOnly, 'true', JSON.stringify(callbackGeometry));
    assert.equal(callbackGeometry.tagWhiteSpace, 'nowrap', JSON.stringify(callbackGeometry));
    assert.ok(
      callbackGeometry.tagHeight > 0 && callbackGeometry.tagHeight <= 28,
      JSON.stringify(callbackGeometry),
    );
    assert.ok(
      callbackGeometry.chipHeight > 0 && callbackGeometry.chipHeight <= 28,
      JSON.stringify(callbackGeometry),
    );
    assert.ok(callbackGeometry.chipBorderTop >= 1, JSON.stringify(callbackGeometry));
    assert.notEqual(callbackGeometry.chipTextAlign, 'center', JSON.stringify(callbackGeometry));
    assert.equal(callbackGeometry.chipEllipsized, true, JSON.stringify(callbackGeometry));
    assert.equal(callbackGeometry.withinMeta, true, JSON.stringify(callbackGeometry));
    await navTrigger.click();
    await checkPopup('conversation-navigator-sheet');
    await navTrigger.click();
    await page.locator('.thread-outline').getByText('请整理第 5 轮反馈。', { exact: true }).click();
    await waitForOverlayHistorySettled(page);
    const offset = await page
      .locator('[data-message-id="m8"]')
      .evaluate(
        (el) =>
          el.getBoundingClientRect().top - el.closest('.transcript')!.getBoundingClientRect().top,
      );
    assert.ok(offset >= 21 && offset <= 23, 'Outline jump offset ' + offset);
    await checkBounds(page, name + 'jump');
    await openSessionMenu(page);
    await surface.getByTestId('pier-usage-badge').click();
    await surface.waitFor({ state: 'hidden' });
    await page.getByTestId('pier-usage-sidepane').waitFor();
    await page.getByTestId('side-pane-back').click();
    await waitForOverlayHistorySettled(page);
  } else {
    await head.getByTestId('conversation-nav-trigger').click();
    await page.getByTestId('conversation-navigator-drawer').waitFor();
    await page.keyboard.press('Escape');
    await page.getByTestId('conversation-navigator-drawer').waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 900, height: 900 });
    await checkHeader('stacked', 240);
    await head.click({ position: { x: 12, y: 8 } });
    await shot(`900-stacked-${theme}`);
    await page.setViewportSize({ width: 1280, height: 900 });
    await checkContext('inline');
    await checkHeader('medium', 240);
    await page.setViewportSize(viewport);
    await head.getByTestId('pier-usage-badge').click();
    await page.getByTestId('pier-usage-sidepane').waitFor();
    await checkHeader('compact', 240);
    await shot(`1440-with-sidepane-${theme}`);
    await openSessionMenu(page);
    await checkContext('menu');
    await checkPopup('thread-surface');
    await tools.click();
    await page.getByRole('menuitem').filter({ hasText: '文件' }).click();
    const pane = page.getByTestId('pier-side-pane');
    await pane.getByRole('tab', { name: '文件' }).waitFor();
    await openSessionMenu(page);
    await surface.getByTestId('pier-usage-badge').click();
    await surface.waitFor({ state: 'hidden' });
    await pane.getByRole('tab', { name: '用量', selected: true }).waitFor();
    await page.getByTestId('side-pane-close').click();
    await checkContext('inline');
  }
  await list.evaluate((el) => {
    el.scrollTop = 0;
  });
  await checkMessages(page, mobile, true);
  if (mobile) {
    await openSessionMenu(page);
    await surface.getByRole('button', { name: '基于此会话新建' }).click();
    await page.getByTestId('home-composer').waitFor();
    await page.goBack();
    await waitForMobileLayer(page, 'list');
  } else {
    // Extra legacy controls must move the group together, without duplicating slots.
    await head.locator('.thread-head-plugins').evaluate((el) => {
      for (let i = 0; i < 5; i++) el.append(document.createElement('button'));
    });
    await head.locator('.thread-head-plugins').waitFor({ state: 'detached' });
    await openSessionMenu(page);
    await checkContext('menu');
    await list.click({ position: { x: 8, y: 10 } });
    await surface.waitFor({ state: 'hidden' });
  }
}

test(
  'responsive workspace with multiple views, delegated sessions and header plugins',
  { timeout: 90000 },
  async (t) => {
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const { home, lead, matterId } = await fixture(t);
    for (const width of [360, 390, 1440]) {
      for (const theme of ['light', 'dark'] as const) {
        const mobile = width < 760;
        const name = width + '-' + theme + '-';
        await t.test(width + ' ' + theme, async (t) => {
          const page = await browser.newPage({
            ...(mobile ? devices['Pixel 7'] : {}),
            viewport: { width, height: mobile ? 844 : 900 },
            deviceScaleFactor: 1,
            locale: 'zh-CN',
          });
          t.after(() => page.close());
          page.setDefaultTimeout(6000);
          const errors: string[] = [];
          page.on('pageerror', (error) => errors.push(error.message));
          await page.addInitScript((theme) => localStorage.setItem('ai-pier.theme', theme), theme);
          const usage: UsageSessionResponse = {
            sessionId: lead,
            totals: {
              ...emptyMetrics(),
              totalTokens: 1240000000,
              callCount: 1000,
              cacheHitRate: 0.75,
            },
            subagentTotals: emptyMetrics(),
            subagentCount: 0,
            byChannel: [],
            byModel: [],
            calls: [],
          };
          const quota: QuotaSessionResponse = {
            version: 1,
            attribution: {
              sessionId: lead,
              deviceId: 'layout-device',
              sourceBindingId: lead.slice(0, lead.lastIndexOf('.')),
              agent: 'codex',
              observedAt: new Date().toISOString(),
              channel: 'provider',
              providerId: quotaProvider.id,
              providerLabel: quotaProvider.label,
            },
            quotaVisibility: 'unavailable',
            canRefresh: false,
          };
          await page.route('**/api/plugins/usage/sessions/*/quota', (route) =>
            route.fulfill({ json: quota }),
          );
          await page.route('**/api/plugins/usage/sessions/*', (route) =>
            route.fulfill({ json: usage }),
          );
          if (mobile) {
            const cdp = await page.context().newCDPSession(page);
            await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 34 } });
          }
          await page.goto(home);
          await page.locator('html[data-theme="' + theme + '"]').waitFor();
          if (mobile) await page.getByTestId('mobile-tabbar').waitFor();
          else await page.getByTestId('nav-more-views-trigger').waitFor();
          await page.evaluate(() => document.fonts.ready);
          if (mobile) {
            await openMobileCompose(page);
            await checkHome(page, true, name, matterId);
            await openMobileSessionList(page);
            await checkTabBar(page, name);
          } else {
            await checkHome(page, false, name, matterId);
            await checkRail(page, name);
          }
          await checkDrawer(page, name);
          await page.locator('[data-session-id="' + lead + '"]').click();
          await checkSession(page, mobile, name);
          if (mobile) {
            await page.goto(home.replace('/#', '/?extra#'));
            await checkTabBar(page, name + 'extra-', true);
          }
          assert.deepEqual(errors, []);
        });
      }
    }
  },
);

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import { openMobileMore, openSessionMenu } from './helpers/mobile-nav.ts';
import { groupingFixture } from './matters-next-grouping-fixture.ts';

export async function groupingWeb(t: TestContext) {
  const f = await groupingFixture(t);
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 860 } });
  page.setDefaultTimeout(9_000);
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(`${f.baseUrl}/#token=${encodeURIComponent(f.token)}`);

  const home = page.getByTestId('home-composer');
  const scope = home.getByTestId('mn-home-scope-pill');
  const composer = page.locator('.composer');
  const banner = page.getByTestId('mn-thread-banner');
  const headerMatter = page.getByTestId('mn-header-matter');
  const headerMenu = page.getByTestId('mn-header-matter-menu');
  const prompt = composer.getByTestId('mn-intake');
  const undoBar = composer.getByTestId('mn-intake-undo');
  const transcript = page.getByTestId('transcript');

  async function submit(text: string, mode: 'auto' | 'standalone') {
    await home.getByTestId('home-env-summary').click();
    const envPanel = home.getByTestId('home-env-panel');
    await envPanel.waitFor({ state: 'visible' });
    await scope.getByText('自动归组', { exact: true }).waitFor();
    if (mode === 'standalone') {
      await scope.click();
      await page.getByTestId('mn-scope-standalone').click();
      await scope.getByText('保持独立', { exact: true }).waitFor();
    }
    const cwdInput = envPanel.getByTestId('new-session-cwd-input');
    await cwdInput.fill(f.repo);
    await cwdInput.press('Escape');
    await envPanel.getByRole('button', { name: '关闭', exact: true }).click();
    await envPanel.waitFor({ state: 'hidden' });
    await home.getByLabel('首条消息').fill(text);
    const created = page.waitForResponse(
      (res) => res.request().method() === 'POST' && res.url().endsWith('/api/sessions'),
    );
    await home.getByTestId('home-send').click();
    const res = await created;
    const body = res.request().postDataJSON();
    assert.deepEqual(body.pluginData['matters-next'], { mode });
    assert.equal(body.pierMcp, undefined);
    const { sessionId } = await res.json();
    await transcript.getByText('private response', { exact: true }).waitFor();
    await transcript.getByText(text, { exact: true }).waitFor();
    assert.doesNotMatch(await transcript.innerText(), /pier-intake|matter_intake_candidates/);
    return sessionId as string;
  }

  async function route(id: string, input: object) {
    await f.tool(id, 'matter_intake_candidates', {});
    await f.tool(id, 'matter_route', input);
  }

  const standalone = await submit('这次保持独立', 'standalone');
  assert.equal(f.launch(standalone), undefined);
  await page.getByTestId('sidebar-new-chat').click();
  const lead = await submit('开发导出功能', 'auto');
  await route(lead, { decision: 'create_matter', title: '报表项目' });

  // Non-delegated matter sessions show compact identity in session.header.actions (no top banner);
  // undo card lives in composer.top.
  await page.locator('html[data-theme="light"]').waitFor();
  await headerMatter.getByText('报表项目', { exact: true }).waitFor();
  await headerMatter.getByText('主控', { exact: true }).waitFor();
  assert.equal(await banner.count(), 0);
  await undoBar.getByText('已新建事项「报表项目」').waitFor();
  await undoBar.getByRole('button', { name: '撤销归组', exact: true }).waitFor();
  const { id: matterId } = (await f.call('GET', '/workspace')).matters[0];

  // Verify linked directories against the live project roots before and after re-opening.
  const drawer = page.getByTestId('mn-drawer');
  const roots = drawer.getByTestId('mn-project-roots');
  async function showRoots() {
    await headerMatter.click();
    await headerMenu.getByTestId('mn-header-matter-detail').click();
    await drawer.getByRole('tab', { name: '管理' }).click();
    await roots.getByText(f.repo, { exact: true }).waitFor();
  }
  await showRoots();
  await roots.getByLabel('目录路径').fill(f.otherRepo);
  await roots.getByRole('button', { name: '添加目录' }).click();
  const second = roots.getByText(f.otherRepo, { exact: true });
  await second.waitFor();
  await drawer.getByRole('button', { name: '关闭' }).click();
  await showRoots();
  await roots
    .locator('.mn-project-root')
    .filter({ hasText: f.otherRepo })
    .getByText('移除')
    .click();
  await second.waitFor({ state: 'detached' });
  assert.equal((await f.call('GET', `/matters/${matterId}/roots`)).roots.length, 1);
  await drawer.getByRole('button', { name: '关闭' }).click();

  const open = (id: string) => page.goto(`${f.baseUrl}/#session=${encodeURIComponent(id)}`);
  const duplicate = await f.create(f.repo, '也想做导出');
  await route(duplicate, { decision: 'duplicate_in_progress', duplicateSessionId: lead, matterId });
  await open(duplicate);
  await prompt.getByText('这项工作似乎已在进行').waitFor();
  await prompt.getByText('也可直接在下方对话回复决定').waitFor();
  assert.equal(await page.getByTestId('mn-thread-banner').count(), 0);
  await prompt.getByRole('button', { name: '查看已有会话' }).click();
  await headerMatter.getByText('报表项目', { exact: true }).waitFor();
  assert.equal(await banner.count(), 0);
  await open(duplicate);
  await prompt.getByRole('button', { name: '仍在这里做' }).click();
  await prompt.waitFor({ state: 'detached' });

  async function suggest(text: string) {
    const id = await f.create(f.repo, text);
    await route(id, {
      decision: 'suggest_only',
      reason: '与现有报表项目相关',
      matterId,
      targetSupervisorId: lead,
    });
    await open(id);
    await prompt.getByText('与现有报表项目相关').waitFor();
    return id;
  }

  await suggest('核查可行性');
  await prompt.getByRole('button', { name: '忽略' }).click();
  await prompt.waitFor({ state: 'detached' });
  const workspace = page.waitForResponse((res) =>
    res.url().endsWith('/api/matters-next/workspace'),
  );
  await page.reload();
  await workspace;
  await transcript.getByText('核查可行性', { exact: true }).waitFor();
  assert.equal(await prompt.count(), 0);

  const research = await f.create(f.repo, '研究报表查询');
  await open(research);
  await transcript.getByText('研究报表查询', { exact: true }).waitFor();
  assert.equal(await prompt.count(), 0);
  await f.send(research, 'edit');
  await transcript.getByText('edit', { exact: true }).waitFor();
  await prompt.getByRole('button', { name: '作为新主控加入「报表项目」' }).click();
  await headerMatter.getByText('报表项目', { exact: true }).waitFor();
  await headerMatter.getByText('主控', { exact: true }).waitFor();
  assert.equal(await banner.count(), 0);
  await undoBar.getByText('已归入「报表项目」').waitFor();
  assert.ok(page.url().includes(research));
  await transcript.getByText('研究报表查询', { exact: true }).waitFor();
  await transcript.getByText('edit', { exact: true }).waitFor();
  await undoBar.getByRole('button', { name: '撤销归组', exact: true }).click();
  await undoBar.waitFor({ state: 'detached' });
  await headerMatter.waitFor({ state: 'detached' });
  assert.equal(await prompt.count(), 0);

  await suggest('修复导出异常');
  await prompt.getByRole('button', { name: /交给.*托管/ }).click();
  await banner.getByRole('button', { name: /由.*托管/ }).waitFor();
  await undoBar.getByText('已归入「报表项目」').waitFor();
  // Wakeup message renders as a compact status pill without raw <pier-intake-wakeup> or instruction text.
  await transcript.getByText('已确认归组 · 托管执行 · 报表项目', { exact: true }).waitFor();
  assert.doesNotMatch(
    await transcript.innerText(),
    /pier-intake-wakeup|请按目标继续处理上一轮任务/,
  );
  await undoBar.getByRole('button', { name: '撤销归组', exact: true }).click();
  await undoBar.waitFor({ state: 'detached' });
  await banner.waitFor({ state: 'detached' });
  await headerMatter.waitFor({ state: 'detached' });
  assert.equal((await f.call('GET', '/workspace')).delegations.length, 0);

  // Candidate card provides inline "新建事项…" toggle with "返回候选" and creates a separate matter cleanly.
  const separateTrack = await suggest('另起一个专题');
  await prompt.getByTestId('mn-intake-create-new').click();
  const inlineTitle = prompt.getByTestId('mn-intake-title');
  assert.equal(await inlineTitle.inputValue(), 'demo');
  await prompt.getByTestId('mn-intake-back-candidates').click();
  await prompt.getByRole('button', { name: '作为新主控加入「报表项目」' }).waitFor();
  await prompt.getByTestId('mn-intake-create-new').click();
  await inlineTitle.fill('独立专题事项');
  await prompt.getByRole('button', { name: '确认新建并担任主控' }).click();
  await prompt.waitFor({ state: 'detached' });
  await headerMatter.getByText('独立专题事项', { exact: true }).waitFor();
  assert.equal(await banner.count(), 0);
  await transcript.getByText('已确认归组 · 主控 · 独立专题事项', { exact: true }).waitFor();
  await undoBar.getByRole('button', { name: '撤销归组', exact: true }).click();
  await undoBar.waitFor({ state: 'detached' });
  assert.ok(
    !(await f.call('GET', '/workspace')).matters.some(
      (m: { title: string }) => m.title === '独立专题事项',
    ),
  );
  assert.ok(separateTrack);

  // Read-only session hides ComposerIntakeDock completely.
  const readonlySession = await f.create(f.repo, '只读查看归组建议');
  await route(readonlySession, {
    decision: 'suggest_only',
    reason: '只读会话不展示操作卡',
    matterId,
  });
  f.detail(readonlySession).access = { mode: 'read-only', reason: 'Read-only preview' };
  await open(readonlySession);
  await transcript.getByText('只读查看归组建议', { exact: true }).waitFor();
  assert.equal(await prompt.count(), 0);
  assert.equal(await undoBar.count(), 0);

  // Non-delegated wakeup failure renders dismissible alert without re-showing dismissed prompt card.
  const failedWakeSession = await suggest('测试唤醒失败反馈');
  f.failNextSend(failedWakeSession);
  await prompt.getByRole('button', { name: '忽略' }).click();
  await prompt.waitFor({ state: 'detached' });
  const wakeupAlert = composer.getByTestId('mn-intake-wakeup-failed');
  await wakeupAlert.getByText(/自动继续失败/).waitFor();
  await wakeupAlert.getByTestId('mn-intake-wakeup-dismiss').click();
  await wakeupAlert.waitFor({ state: 'detached' });

  // Quoted <pier-intake-wakeup> (single or paired with text in between) and quoted <pier-intake>
  // inside ordinary user messages must NOT be stripped or rendered as a grouping pill.
  await f.send(
    failedWakeSession,
    '排查日志引用：\n```html\n<pier-intake-wakeup kind="coordinator">sample</pier-intake-wakeup>\n```',
  );
  await f.send(
    failedWakeSession,
    '<pier-intake-wakeup kind="coordinator">a</pier-intake-wakeup> 中间正文 <pier-intake-wakeup kind="dismiss">b</pier-intake-wakeup>',
  );
  await f.send(failedWakeSession, '请解释这段日志\n\n<pier-intake>示例内容</pier-intake>');
  await open(failedWakeSession);
  await page
    .getByTestId('transcript')
    .getByText('<pier-intake-wakeup kind="coordinator">sample</pier-intake-wakeup>')
    .waitFor();
  await page.getByTestId('transcript').getByText('中间正文').waitFor();
  await page.getByTestId('transcript').getByText('示例内容').waitFor();
  assert.equal(await page.getByTestId('transcript').getByText('已确认归组 · 主控').count(), 0);

  // Project-granularity new-matter confirmation card defaults title to Git repo name ('demo') & supports editing + dismissible undo bar.
  const otherCreate = await f.create(f.otherRepo, '重构缓存失效策略');
  await route(otherCreate, {
    decision: 'suggest_only',
    matterIds: [],
    reason: '当前仓库尚无活跃事项，可新建项目事项',
  });
  await open(otherCreate);
  await prompt.getByText('当前仓库尚无活跃事项，可新建项目事项').waitFor();
  const titleInput = prompt.getByTestId('mn-intake-title');
  assert.equal(await titleInput.inputValue(), 'demo');

  // Verify desktop dark theme + 390px mobile (light & dark) layout on confirmation card & undo bar.
  await page.getByRole('button', { name: '切换到深色模式' }).click();
  await page.locator('html[data-theme="dark"]').waitFor();
  assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    'desktop dark composer intake card has zero horizontal overflow',
  );

  const mobile = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width: 390, height: 844 },
  });
  mobile.setDefaultTimeout(9_000);
  t.after(() => mobile.close());
  mobile.on('pageerror', (err) => errors.push(err.message));
  await mobile.goto(`${f.baseUrl}/#token=${encodeURIComponent(f.token)}`);
  const mobileSessionUrl = `${f.baseUrl}/#session=${encodeURIComponent(otherCreate)}`;
  await mobile.goto(mobileSessionUrl);
  await mobile.locator('html[data-theme="light"]').waitFor();
  await mobile.locator('.composer').getByTestId('mn-intake').waitFor();
  assert.ok(
    await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    'mobile light composer intake card has zero horizontal overflow',
  );
  // The theme switch is in the More layer; the detail layer hides the Tab Bar,
  // so return to the list, open More, then re-enter the session.
  await openMobileMore(mobile);
  await mobile.getByRole('button', { name: '切换到深色模式' }).click();
  await mobile.locator('html[data-theme="dark"]').waitFor();
  await mobile.goto(mobileSessionUrl);
  await mobile.locator('.composer').getByTestId('mn-intake').waitFor();
  assert.ok(
    await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    'mobile dark composer intake card has zero horizontal overflow',
  );

  // Edit title on desktop and create -> undo card appears -> test mobile undo card -> dismiss hides notice without unbinding.
  await titleInput.fill('缓存改造项目');
  await prompt.getByRole('button', { name: '新建事项并担任主控' }).click();
  await prompt.waitFor({ state: 'detached' });
  await headerMatter.getByText('缓存改造项目', { exact: true }).waitFor();
  assert.equal(await banner.count(), 0);
  await undoBar.getByText('已新建事项「缓存改造项目」').waitFor();

  async function checkMatterDetails(client: Page) {
    await client.getByTestId('mn-header-matter-detail').click();
    const details = client.getByTestId('mn-drawer');
    await details.getByRole('heading', { name: '缓存改造项目', exact: true }).waitFor();
    await details.getByRole('button', { name: '关闭', exact: true }).click();
    await details.waitFor({ state: 'detached' });
  }
  await headerMatter.click();
  await checkMatterDetails(page);

  // Mobile mounts session.header.actions inside the session menu sheet.
  const mobileUndo = mobile.locator('.composer').getByTestId('mn-intake-undo');
  const sessionMenu = mobile.getByTestId('session-menu');
  const mobileHeaderMatter = sessionMenu.getByTestId('mn-header-matter');
  const mobileHeaderMenu = sessionMenu.getByTestId('mn-header-matter-menu');
  async function checkMobileMenu(theme: 'light' | 'dark') {
    await mobile.locator(`html[data-theme="${theme}"]`).waitFor();
    await mobileUndo.getByText('已新建事项「缓存改造项目」').waitFor();
    assert.equal(await mobile.getByTestId('mn-thread-banner').count(), 0);
    await openSessionMenu(mobile);
    await mobileHeaderMatter.getByText('缓存改造项目', { exact: true }).waitFor();
    await mobileHeaderMatter.getByText('主控', { exact: true }).waitFor();
    await mobileHeaderMatter.click();
    await mobileHeaderMenu.getByTestId('mn-header-new-chat').waitFor();
    await mobileHeaderMenu.getByTestId('mn-header-matter-detail').waitFor();
    assert.ok(
      await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      `mobile ${theme} header matter menu and undo card have zero horizontal overflow`,
    );
    await mobile.keyboard.press('Escape');
    await mobileHeaderMenu.waitFor({ state: 'hidden' });
    await mobileHeaderMatter.waitFor();
    await mobileHeaderMatter.click();
    await checkMatterDetails(mobile);
    await sessionMenu.waitFor({ state: 'hidden' });
  }
  await checkMobileMenu('dark');
  await openMobileMore(mobile);
  await mobile.getByRole('button', { name: '切换到浅色模式' }).click();
  await mobile.goto(mobileSessionUrl);
  await checkMobileMenu('light');

  // Dismiss button on undo bar hides the notice without unbinding the session.
  await undoBar.getByTestId('mn-intake-undo-dismiss').click();
  await undoBar.waitFor({ state: 'detached' });
  await mobileUndo.waitFor({ state: 'detached' });
  await headerMatter.getByText('缓存改造项目', { exact: true }).waitFor();

  // Auto-disappear when canUndo flips to false (e.g. coordinator writes shared memory).
  await open(lead);
  await undoBar.getByText('已新建事项「报表项目」').waitFor();
  await f.tool(lead, 'matter_memory_upsert', {
    matterId,
    key: 'scope',
    title: '范围',
    content: '只改报表导出',
  });
  await undoBar.waitFor({ state: 'detached' });
  await headerMatter.getByText('报表项目', { exact: true }).waitFor();
  assert.equal(await banner.count(), 0);

  assert.deepEqual(errors, []);
}

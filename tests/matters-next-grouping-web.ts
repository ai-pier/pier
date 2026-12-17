import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { chromium } from 'playwright';
import { groupingFixture } from './matters-next-grouping-fixture.ts';

export async function groupingWeb(t: TestContext) {
  const f = await groupingFixture(t);
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'zh-CN' });
  page.setDefaultTimeout(9_000);
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(`${f.baseUrl}/#token=${encodeURIComponent(f.token)}`);

  const home = page.getByTestId('home-composer');
  const scope = home.getByTestId('mn-home-scope-pill');
  const banner = page.getByTestId('mn-thread-banner');
  const prompt = page.getByTestId('mn-intake');
  const transcript = page.getByTestId('transcript');

  async function submit(text: string, mode: 'auto' | 'standalone') {
    await scope.getByText('自动归组', { exact: true }).waitFor();
    if (mode === 'standalone') {
      await scope.click();
      await page.getByTestId('mn-scope-standalone').click();
      await scope.getByText('保持独立', { exact: true }).waitFor();
    }
    await home.getByTestId('new-session-cwd-input').fill(f.repo);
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
  await banner.getByText('已新建事项「报表项目」').waitFor();
  const { id: matterId } = (await f.call('GET', '/workspace')).matters[0];

  // Verify linked directories against the live project roots before and after re-opening.
  const drawer = page.getByTestId('mn-drawer');
  const roots = drawer.getByTestId('mn-project-roots');
  async function showRoots() {
    await banner.getByRole('button', { name: '事项详情' }).click();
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
  await prompt.getByRole('button', { name: '查看已有会话' }).click();
  await banner.getByText('已新建事项「报表项目」').waitFor();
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
  await banner.getByText('已归入「报表项目」').waitFor();
  await banner.getByText('主控', { exact: true }).waitFor();
  assert.ok(page.url().includes(research));
  await transcript.getByText('研究报表查询', { exact: true }).waitFor();
  await transcript.getByText('edit', { exact: true }).waitFor();
  await banner.getByRole('button', { name: '撤销' }).click();
  await banner.waitFor({ state: 'detached' });
  assert.equal(await prompt.count(), 0);

  await suggest('修复导出异常');
  await prompt.getByRole('button', { name: /交给.*托管/ }).click();
  await banner.getByText('已归入「报表项目」').waitFor();
  await banner.getByRole('button', { name: /由.*托管/ }).waitFor();
  await banner.getByRole('button', { name: '撤销' }).click();
  await banner.waitFor({ state: 'detached' });
  assert.equal((await f.call('GET', '/workspace')).delegations.length, 0);
  assert.deepEqual(errors, []);
}

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import {
  PierError,
  type Activity,
  type Adapter,
  type Detail,
  type Message,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { createMattersNextPlugin } from '../plugins/matters-next/src/index.ts';
import { openMobileSessionList } from './helpers/mobile-nav.ts';

type Turn = NonNullable<Detail['turns']>[number];

function createWebFixture(projectDir: string) {
  let seq = 1;
  const sessions = new Map<
    string,
    { session: NativeSession; messages: Message[]; turns: Turn[] }
  >();

  function addSession(title: string, state: Activity['state'] = 'idle') {
    const nativeId = randomUUID();
    const now = new Date(Date.now() + seq++ * 1000).toISOString();
    const entry = {
      session: {
        nativeId,
        title,
        cwd: projectDir,
        updatedAt: now,
        activity: { state, ...(state === 'failed' ? { since: now } : {}) },
      },
      messages: [
        { id: `u-${seq}`, turnId: `t-${seq}`, role: 'user' as const, text: title, at: now },
        {
          id: `a-${seq}`,
          turnId: `t-${seq}`,
          role: 'assistant' as const,
          text: '已收到，随时可以继续。',
          at: now,
        },
      ],
      turns: [
        {
          id: `t-${seq}`,
          status: state === 'failed' ? ('failed' as const) : ('completed' as const),
        },
      ],
    };
    sessions.set(nativeId, entry);
    return entry;
  }

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessions.values()].map((r) => r.session);
    },
    async lookup(nativeId) {
      const rec = sessions.get(nativeId);
      if (!rec) throw new PierError('session_not_found', '会话不存在', 404);
      return rec.session;
    },
    async read(nativeId) {
      const rec = sessions.get(nativeId);
      if (!rec) throw new PierError('session_not_found', '会话不存在', 404);
      return {
        session: rec.session,
        messages: [...rec.messages],
        turns: [...rec.turns],
        access: { mode: 'reply' },
      };
    },
    async send(nativeId) {
      return { nativeId, turnId: `turn-${seq++}` };
    },
  };

  return { adapter, addSession };
}

async function assertNoHorizontalOverflow(page: Page, contextLabel: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth,
    `${contextLabel}: expected scrollWidth (${metrics.scrollWidth}) <= innerWidth (${metrics.innerWidth})`,
  );
}

test(
  'Web sidebar collapses standalone sessions (persisted + search auto-expand), archives/restores stopped standalone sessions via quick action and menus, guards running/failed/matter rows, and works on desktop & mobile',
  { timeout: 90_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-archive-web-'));
    const projectDir = join(state, 'demo-project');
    mkdirSync(projectDir, { recursive: true });
    t.after(() => rm(state, { recursive: true, force: true }));

    const fake = createWebFixture(projectDir);
    const matterLead = fake.addSession('事项主控会话', 'idle');
    const archivedMatterMember = fake.addSession('已归档事项下的旧会话', 'idle');
    const stoppedA = fake.addSession('已停止会话 Alpha', 'idle');
    const stoppedB = fake.addSession('已停止会话 Beta', 'idle');
    const failedStandalone = fake.addSession('已失败独立会话', 'failed');
    const runningStandalone = fake.addSession('正在运行中的任务', 'running');
    const raceSession = fake.addSession('临门变活跃会话', 'idle');

    const service = new PierService(
      [{ adapter: fake.adapter, source: 'archive-web-fixture' }],
      () => true,
    );
    const listed = (await service.list()).sessions;
    const idOf = (nativeId: string) => listed.find((s) => s.nativeId === nativeId)!.id;
    const matterLeadId = idOf(matterLead.session.nativeId);
    const archivedMatterMemberId = idOf(archivedMatterMember.session.nativeId);
    const stoppedAId = idOf(stoppedA.session.nativeId);
    const stoppedBId = idOf(stoppedB.session.nativeId);
    const failedId = idOf(failedStandalone.session.nativeId);
    const runningId = idOf(runningStandalone.session.nativeId);
    const raceId = idOf(raceSession.session.nativeId);

    const journal = new SendJournal(state);
    const devices = new DevicesStore(state, 'archive-web-hub');
    const hub = new DeviceHub(devices);
    const plugin = createMattersNextPlugin({ worktreeBase: join(state, 'worktrees') });
    const server = buildServer({
      journal,
      service,
      hub,
      plugins: [plugin],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(async () => {
      await server.close();
      devices.close();
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const auth = { authorization: 'Bearer ' + journal.token };

    const activeMatterRes = await server.inject({
      method: 'POST',
      url: '/api/matters-next/matters',
      headers: auth,
      payload: { title: '进行中事项' },
    });
    assert.equal(activeMatterRes.statusCode, 200);
    const activeMatter = (activeMatterRes.json() as { matter: { id: string } }).matter;
    const assignActiveRes = await server.inject({
      method: 'POST',
      url: `/api/matters-next/sessions/${encodeURIComponent(matterLeadId)}/assign`,
      headers: auth,
      payload: { matterId: activeMatter.id, role: 'coordinator', contextMode: 'collaborate' },
    });
    assert.equal(assignActiveRes.statusCode, 200);

    const archivedMatterRes = await server.inject({
      method: 'POST',
      url: '/api/matters-next/matters',
      headers: auth,
      payload: { title: '已归档事项' },
    });
    assert.equal(archivedMatterRes.statusCode, 200);
    const archivedMatter = (archivedMatterRes.json() as { matter: { id: string } }).matter;
    const assignArchivedRes = await server.inject({
      method: 'POST',
      url: `/api/matters-next/sessions/${encodeURIComponent(archivedMatterMemberId)}/assign`,
      headers: auth,
      payload: { matterId: archivedMatter.id, role: 'member', contextMode: 'organize' },
    });
    assert.equal(assignArchivedRes.statusCode, 200);
    const archiveMatterRes = await server.inject({
      method: 'PATCH',
      url: `/api/matters-next/matters/${encodeURIComponent(archivedMatter.id)}`,
      headers: auth,
      payload: { status: 'archived' },
    });
    assert.equal(archiveMatterRes.statusCode, 200);

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const attachErrorListeners = (p: Page) => {
      p.on('pageerror', (err) => pageErrors.push(err.message));
      p.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
    };

    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    page.setDefaultTimeout(10_000);
    attachErrorListeners(page);

    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const rowOf = (p: Page, id: string) =>
      p.locator(`.session-item:has([data-session-id="${id}"])`);

    await rowOf(page, matterLeadId).waitFor();
    await rowOf(page, stoppedAId).waitFor();
    await assertNoHorizontalOverflow(page, 'desktop-initial');

    // 1. Standalone collapse button toggles, persists across reload, and auto-expands on search.
    const standaloneToggle = page.getByTestId('standalone-section-toggle');
    assert.equal(await standaloneToggle.getAttribute('aria-expanded'), 'true');
    await standaloneToggle.click();
    assert.equal(await standaloneToggle.getAttribute('aria-expanded'), 'false');
    await rowOf(page, stoppedAId).waitFor({ state: 'detached' });

    await page.reload();
    await page.getByTestId('standalone-section-toggle').waitFor();
    assert.equal(
      await page.getByTestId('standalone-section-toggle').getAttribute('aria-expanded'),
      'false',
    );
    assert.equal(await rowOf(page, stoppedAId).count(), 0);

    const search = page.getByRole('searchbox', { name: '搜索会话' });
    await search.fill('Alpha');
    assert.equal(
      await page.getByTestId('standalone-section-toggle').getAttribute('aria-expanded'),
      'true',
    );
    await rowOf(page, stoppedAId).waitFor();
    await search.fill('');
    assert.equal(
      await page.getByTestId('standalone-section-toggle').getAttribute('aria-expanded'),
      'false',
    );
    await page.getByTestId('standalone-section-toggle').click();
    assert.equal(
      await page.getByTestId('standalone-section-toggle').getAttribute('aria-expanded'),
      'true',
    );
    await rowOf(page, stoppedAId).waitFor();

    // 2. Running session cannot be archived (no quick archive button; menu item disabled with hint).
    const runningRow = rowOf(page, runningId);
    await runningRow.hover();
    assert.equal(await runningRow.getByTestId('session-quick-archive-btn').count(), 0);
    await runningRow.getByTestId('session-menu-btn').click();
    const menu = page.getByTestId('session-context-menu');
    await menu.waitFor();
    assert.equal(
      await menu.locator('[role="menuitem"]').first().getAttribute('data-testid'),
      'session-menu-item-rename',
    );
    const disabledArchiveItem = page.getByTestId('session-menu-item-session-archive');
    assert.equal(await disabledArchiveItem.isDisabled(), true);
    await disabledArchiveItem.getByText('需先停止运行').waitFor();
    await page.keyboard.press('Escape');

    // 3. Matter-bound rows & archived-matter-bound rows do NOT get duplicate Pier archive entries.
    const matterRow = rowOf(page, matterLeadId);
    await matterRow.hover();
    await matterRow.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-mn-mark-archived').waitFor();
    assert.equal(await page.getByTestId('session-menu-item-session-archive').count(), 0);
    await page.keyboard.press('Escape');

    const archivedMatterRow = rowOf(page, archivedMatterMemberId);
    await archivedMatterRow.hover();
    assert.equal(await archivedMatterRow.getByTestId('session-quick-archive-btn').count(), 0);
    await archivedMatterRow.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-mn-mark-archived').waitFor();
    assert.equal(await page.getByTestId('session-menu-item-session-archive').count(), 0);
    await page.keyboard.press('Escape');

    // 4. Open stoppedA, then archive via hover quick button -> stays selected & moves to collapsed "已归档 1".
    await rowOf(page, stoppedAId).locator('[data-testid="session-row"]').click();
    await page.getByTestId('thread-title').getByText('已停止会话 Alpha').waitFor();

    const page2 = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    page2.setDefaultTimeout(10_000);
    attachErrorListeners(page2);
    await page2.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await rowOf(page2, stoppedAId).waitFor();

    await rowOf(page, stoppedAId).hover();
    await rowOf(page, stoppedAId).getByTestId('session-quick-archive-btn').click();

    const archivedZone = page.getByTestId('archived-zone');
    const archivedToggle = page.getByTestId('archived-section-toggle');
    await archivedZone.waitFor();
    assert.equal(await archivedToggle.getAttribute('aria-expanded'), 'false');
    await archivedToggle.getByText('1', { exact: true }).waitFor();
    // Active thread remains open after archiving the currently selected session.
    await page.getByTestId('thread-title').getByText('已停止会话 Alpha').waitFor();
    // Live SSE sync on Tab 2.
    await page2.getByTestId('archived-section-toggle').getByText('1', { exact: true }).waitFor();

    // 5. Failed standalone row keeps dismiss button on hover, while ... menu archives it and clears 待介入.
    const attentionTab = page.locator('.triage-tab', { hasText: '待介入' });
    await attentionTab.getByText('1', { exact: true }).waitFor();
    const failedRow = rowOf(page, failedId);
    await failedRow.hover();
    assert.equal(await failedRow.getByTestId('session-dismiss-btn').count(), 1);
    assert.equal(await failedRow.getByTestId('session-quick-archive-btn').count(), 0);
    await failedRow.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-session-archive').click();
    await archivedToggle.getByText('2', { exact: true }).waitFor();
    assert.equal(await attentionTab.getByText('1', { exact: true }).count(), 0);

    // 6. Backend 409 guard when session turns running right before archive click -> shows error and keeps row.
    raceSession.session.activity = { state: 'running' };
    await rowOf(page, raceId).hover();
    await rowOf(page, raceId).getByTestId('session-quick-archive-btn').click();
    await page.getByTestId('archive-error').waitFor();
    await rowOf(page, raceId).waitFor();

    // 7. Search auto-expands archived section and shows match; reload persists archive; restore returns it to standalone.
    await search.fill('Alpha');
    assert.equal(await archivedToggle.getAttribute('aria-expanded'), 'true');
    await archivedZone.locator(`[data-session-id="${stoppedAId}"]`).waitFor();
    await search.fill('');

    await page.reload();
    await page.getByTestId('archived-section-toggle').getByText('2', { exact: true }).waitFor();
    await page.getByTestId('archived-section-toggle').click();
    assert.equal(
      await page.getByTestId('archived-section-toggle').getAttribute('aria-expanded'),
      'true',
    );
    const archivedAlpha = page
      .getByTestId('archived-zone')
      .locator(`.session-item:has([data-session-id="${stoppedAId}"])`);
    await archivedAlpha.waitFor();
    await archivedAlpha.hover();
    await archivedAlpha.getByTestId('session-quick-restore-btn').click();
    await page.getByTestId('archived-section-toggle').getByText('1', { exact: true }).waitFor();
    await page.locator(`.standalone-zone [data-session-id="${stoppedAId}"]`).waitFor();

    // Restore second archived item via context menu -> archived zone disappears completely.
    const archivedFailed = page
      .getByTestId('archived-zone')
      .locator(`.session-item:has([data-session-id="${failedId}"])`);
    await archivedFailed.locator('[data-testid="session-row"]').click({ button: 'right' });
    await page.getByTestId('session-menu-item-session-restore').click();
    await page.getByTestId('archived-zone').waitFor({ state: 'detached' });

    // If a Pier-archived session is filed into an active matter, the matter row menu still offers "取消 Pier 归档".
    await rowOf(page, stoppedAId).hover();
    await rowOf(page, stoppedAId).getByTestId('session-quick-archive-btn').click();
    await page.getByTestId('archived-section-toggle').getByText('1', { exact: true }).waitFor();
    const assignArchivedStandaloneRes = await server.inject({
      method: 'POST',
      url: `/api/matters-next/sessions/${encodeURIComponent(stoppedAId)}/assign`,
      headers: auth,
      payload: { matterId: activeMatter.id, role: 'member', contextMode: 'organize' },
    });
    assert.equal(assignArchivedStandaloneRes.statusCode, 200);
    await page.reload();
    const filedArchivedRow = page
      .getByTestId('mn-matter-tree')
      .locator(`.session-item:has([data-session-id="${stoppedAId}"])`);
    await filedArchivedRow.waitFor();
    await filedArchivedRow.hover();
    await filedArchivedRow.getByTestId('session-menu-btn').click();
    await page
      .getByTestId('session-menu-item-session-restore')
      .getByText('取消 Pier 归档')
      .waitFor();
    await page.getByTestId('session-menu-item-session-restore').click();
    await filedArchivedRow.hover();
    await filedArchivedRow.getByTestId('session-menu-btn').click();
    assert.equal(await page.getByTestId('session-menu-item-session-restore').count(), 0);
    assert.equal(await page.getByTestId('session-menu-item-session-archive').count(), 0);
    await page.keyboard.press('Escape');

    // 8. Dark theme + Mobile 390px menu archive & restore with zero overflow.
    const mobile = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
    });
    mobile.setDefaultTimeout(10_000);
    attachErrorListeners(mobile);
    await mobile.addInitScript(() => {
      localStorage.setItem('ai-pier.theme', 'dark');
    });
    await mobile.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await openMobileSessionList(mobile);
    const mobileBeta = rowOf(mobile, stoppedBId);
    await mobileBeta.waitFor();
    await assertNoHorizontalOverflow(mobile, 'mobile-dark-sidebar');
    await mobileBeta.getByTestId('session-menu-btn').click();
    await mobile.getByTestId('session-menu-item-session-archive').click();
    await mobile.getByTestId('archived-section-toggle').getByText('1', { exact: true }).waitFor();
    await mobile.getByTestId('archived-section-toggle').click();
    const mobileArchivedBeta = mobile
      .getByTestId('archived-zone')
      .locator(`.session-item:has([data-session-id="${stoppedBId}"])`);
    await mobileArchivedBeta.getByTestId('session-menu-btn').click();
    await mobile.getByTestId('session-menu-item-session-restore').click();
    await mobile.getByTestId('archived-zone').waitFor({ state: 'detached' });

    await page2.close();
    await mobile.close();
    await page.close();

    // Ignore expected 409 network console log triggered intentionally in step 6.
    const unexpectedConsole = consoleErrors.filter((msg) => !msg.includes('409'));
    assert.deepEqual(
      unexpectedConsole,
      [],
      `Unexpected console errors: ${unexpectedConsole.join('; ')}`,
    );
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  },
);

test(
  'Collapsing standalone hides Show More pagination, and archiving every session still exposes the archived section without an empty-state trap',
  { timeout: 60_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-archive-web-edge-'));
    const projectDir = join(state, 'demo-project');
    mkdirSync(projectDir, { recursive: true });
    t.after(() => rm(state, { recursive: true, force: true }));

    // Case A: >100 standalone sessions under Matters Next -> collapsing hides "显示更多会话".
    const fake = createWebFixture(projectDir);
    const matterLead = fake.addSession('事项主控', 'idle');
    for (let i = 1; i <= 105; i++) fake.addSession(`批量独立会话 ${i}`, 'idle');

    const service = new PierService(
      [{ adapter: fake.adapter, source: 'archive-edge-fixture' }],
      () => true,
    );
    const listed = (await service.list()).sessions;
    const matterLeadId = listed.find((s) => s.nativeId === matterLead.session.nativeId)!.id;
    const journal = new SendJournal(state);
    const devices = new DevicesStore(state, 'archive-edge-hub');
    const hub = new DeviceHub(devices);
    const plugin = createMattersNextPlugin({ worktreeBase: join(state, 'worktrees') });
    const server = buildServer({
      journal,
      service,
      hub,
      plugins: [plugin],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(async () => {
      await server.close();
      devices.close();
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const auth = { authorization: 'Bearer ' + journal.token };
    const matterRes = await server.inject({
      method: 'POST',
      url: '/api/matters-next/matters',
      headers: auth,
      payload: { title: '分页验证事项' },
    });
    const matterId = (matterRes.json() as { matter: { id: string } }).matter.id;
    await server.inject({
      method: 'POST',
      url: `/api/matters-next/sessions/${encodeURIComponent(matterLeadId)}/assign`,
      headers: auth,
      payload: { matterId, role: 'coordinator', contextMode: 'collaborate' },
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(10_000);
    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const moreBtn = page.getByRole('button', { name: '显示更多会话' });
    await moreBtn.waitFor();
    await page.getByTestId('standalone-section-toggle').click();
    await moreBtn.waitFor({ state: 'detached' });
    await page.getByTestId('standalone-section-toggle').click();
    await moreBtn.waitFor();
    await page.close();

    // Case B: No plugins, single session archived -> "已归档 1" stays visible, no empty state hides it.
    const state2 = await mkdtemp(join(tmpdir(), 'pier-archive-web-all-'));
    const projectDir2 = join(state2, 'solo');
    mkdirSync(projectDir2, { recursive: true });
    t.after(() => rm(state2, { recursive: true, force: true }));
    const fake2 = createWebFixture(projectDir2);
    const only = fake2.addSession('唯一已停止会话', 'idle');
    const service2 = new PierService(
      [{ adapter: fake2.adapter, source: 'archive-all-fixture' }],
      () => true,
    );
    const onlyId = (await service2.list()).sessions[0].id;
    assert.equal(only.session.nativeId, (await service2.list()).sessions[0].nativeId);
    const journal2 = new SendJournal(state2);
    const server2 = buildServer({
      journal: journal2,
      service: service2,
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => server2.close());
    const base2 = await server2.listen({ host: '127.0.0.1', port: 0 });
    const page2 = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    page2.setDefaultTimeout(10_000);
    await page2.goto(`${base2}/#token=${encodeURIComponent(journal2.token)}`);
    const onlyRow = page2.locator(`.session-item:has([data-session-id="${onlyId}"])`);
    await onlyRow.waitFor();
    await onlyRow.hover();
    await onlyRow.getByTestId('session-quick-archive-btn').click();
    await page2.getByTestId('archived-section-toggle').getByText('1', { exact: true }).waitFor();
    assert.equal(await page2.locator('.pier-session-sidebar .empty').count(), 0);
    await page2.getByTestId('archived-section-toggle').click();
    await page2.getByTestId('archived-zone').locator(`[data-session-id="${onlyId}"]`).waitFor();
    await page2.close();

    // Case C: Legacy Matters archived row (menu id 'restore') in grouped view does NOT get duplicate Pier archive entry.
    const state3 = await mkdtemp(join(tmpdir(), 'pier-archive-legacy-matters-'));
    const projectDir3 = join(state3, 'legacy');
    mkdirSync(projectDir3, { recursive: true });
    t.after(() => rm(state3, { recursive: true, force: true }));
    const fake3 = createWebFixture(projectDir3);
    const archivedMember = fake3.addSession('旧事项已归档成员', 'idle');
    const standalone3 = fake3.addSession('旧事项旁独立会话', 'idle');
    const service3 = new PierService(
      [{ adapter: fake3.adapter, source: 'archive-legacy-fixture' }],
      () => true,
    );
    const listed3 = (await service3.list()).sessions;
    const archivedMemberId = listed3.find(
      (s) => s.nativeId === archivedMember.session.nativeId,
    )!.id;
    const standalone3Id = listed3.find((s) => s.nativeId === standalone3.session.nativeId)!.id;
    const journal3 = new SendJournal(state3);
    const server3 = buildServer({
      journal: journal3,
      service: service3,
      plugins: [createMattersPlugin()],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => server3.close());
    const base3 = await server3.listen({ host: '127.0.0.1', port: 0 });
    const auth3 = { authorization: 'Bearer ' + journal3.token };
    const mRes = await server3.inject({
      method: 'POST',
      url: '/api/matters',
      headers: auth3,
      payload: { title: '旧版事项' },
    });
    assert.equal(mRes.statusCode, 200);
    const mId = (mRes.json() as { id: string }).id;
    const assign3 = await server3.inject({
      method: 'POST',
      url: `/api/matters/${encodeURIComponent(mId)}/sessions`,
      headers: auth3,
      payload: { sessionId: archivedMemberId, role: 'member' },
    });
    assert.equal(assign3.statusCode, 200);
    const note3 = await server3.inject({
      method: 'PATCH',
      url: `/api/matters/sessions/${encodeURIComponent(archivedMemberId)}/index`,
      headers: auth3,
      payload: { workState: 'archived' },
    });
    assert.equal(note3.statusCode, 200);

    const page3 = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    page3.setDefaultTimeout(10_000);
    await page3.goto(`${base3}/#token=${encodeURIComponent(journal3.token)}`);
    await page3.getByTestId('sidebar-filter-toggle').click();
    await page3.getByTestId('sidebar-group-select').click();
    await page3.getByRole('option', { name: /按项目/ }).click();
    const groupedLegacyRow = page3.locator(
      `.session-item:has([data-session-id="${archivedMemberId}"])`,
    );
    const groupedStandaloneRow = page3.locator(
      `.session-item:has([data-session-id="${standalone3Id}"])`,
    );
    await groupedLegacyRow.waitFor();
    await groupedStandaloneRow.waitFor();
    await groupedLegacyRow.hover();
    assert.equal(await groupedLegacyRow.getByTestId('session-quick-archive-btn').count(), 0);
    await groupedLegacyRow.getByTestId('session-menu-btn').click();
    await page3.getByTestId('session-menu-item-restore').waitFor();
    assert.equal(await page3.getByTestId('session-menu-item-session-archive').count(), 0);
    await page3.keyboard.press('Escape');
    // Meanwhile, the standalone session in the same grouped view still offers Pier archive.
    await groupedStandaloneRow.hover();
    assert.equal(await groupedStandaloneRow.getByTestId('session-quick-archive-btn').count(), 1);
    await page3.close();
  },
);

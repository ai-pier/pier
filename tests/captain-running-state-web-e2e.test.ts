import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import type {
  Activity,
  Adapter,
  Detail,
  NativeSession,
  Session,
} from '../packages/core/src/index.ts';
import { PierError } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { SessionMcpCredentials } from '../apps/daemon/src/storage/session-mcp-credentials.ts';
import { createCaptainPlugin, SqliteCaptainStore } from '../plugins/captain/src/index.ts';
import type { CaptainRuntimeOverviewResponse } from '../plugins/captain/src/schemas-overview.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';

const TEST_SOURCE = 'codex.dddddddddddddddddddddddd';

interface SsotWebSession {
  id: string;
  title: string;
  cwd: string;
  updatedAt: string;
  activity: Activity;
}

class RunningSsotWebAdapter implements Adapter {
  readonly agent = 'codex' as const;
  readonly supportsPierMcp = true;
  readonly sessions = new Map<string, SsotWebSession>();
  private seq = 0;

  addSession(id: string, title: string, cwd: string, activity: Activity = { state: 'idle' }) {
    const rec: SsotWebSession = {
      id,
      title,
      cwd,
      updatedAt: new Date(Date.now() - 5_000 + ++this.seq * 50).toISOString(),
      activity,
    };
    this.sessions.set(id, rec);
    return rec;
  }

  setActivity(id: string, activity: Activity) {
    const rec = this.sessions.get(id);
    if (!rec) throw new Error(`Missing session ${id}`);
    rec.activity = activity;
    rec.updatedAt = new Date().toISOString();
  }

  async list(): Promise<NativeSession[]> {
    return [...this.sessions.values()].map((s) => ({
      nativeId: s.id,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      activity: s.activity,
    }));
  }

  async lookup(nativeId: string): Promise<NativeSession> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new PierError('not_found', `Not found: ${nativeId}`, 404);
    return {
      nativeId: s.id,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      activity: s.activity,
    };
  }

  async read(nativeId: string): Promise<Detail> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new PierError('not_found', `Not found: ${nativeId}`, 404);
    return {
      session: {
        id: `${TEST_SOURCE}.${s.id}`,
        agent: this.agent,
        nativeId: s.id,
        title: s.title,
        cwd: s.cwd,
        updatedAt: s.updatedAt,
        activity: s.activity,
      } as unknown as Session,
      access: { mode: 'reply' },
      messages: [
        {
          id: `msg-${s.id}`,
          role: 'assistant',
          text: `${s.title} 已就绪。`,
          turnId: `turn-${s.id}`,
          at: s.updatedAt,
        },
      ],
      turns: [{ id: `turn-${s.id}`, status: 'completed' }],
      approvals: [],
      pendingQuestions: [],
    } as unknown as Detail;
  }

  async create(cwd: string, _text: string) {
    const id = `captain-native-${++this.seq}`;
    this.addSession(id, '船长', cwd, { state: 'idle' });
    return { nativeId: id, turnId: `turn-${this.seq}` };
  }

  async send(nativeId: string, _text: string) {
    return { nativeId, turnId: `turn-${++this.seq}` };
  }

  creationCapabilities() {
    return { pierMcp: true };
  }
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth + 1,
    `[${label}] Horizontal overflow: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
  );
}

async function setPageTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((next) => {
    document.documentElement.dataset.theme = next;
    localStorage.setItem('pier.theme', next);
    const capRoot = document.querySelector('[data-testid="captain-view-root"]');
    if (capRoot instanceof HTMLElement) {
      capRoot.dataset.theme = next;
    }
  }, theme);
  await page.waitForTimeout(150);
}

async function readSessionsTabRunningCount(page: Page): Promise<number> {
  const tab = page.locator('button.triage-tab').filter({ hasText: '运行中' }).first();
  await tab.waitFor({ state: 'visible' });
  const text = (await tab.innerText()).trim();
  const match = text.match(/(\d+)/);
  return match ? Number.parseInt(match[1]!, 10) : 0;
}

test(
  'Captain running-state SSOT Web E2E: 3-way reconciliation across Sessions Tab, Captain Tab (1280x800 & 390x844 light/dark), and captain_runtime_overview',
  { timeout: 120_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-captain-running-web-e2e-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const screenshotDir = process.env.CAPTAIN_SSOT_SCREENSHOT_DIR?.trim();
    if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

    const adapter = new RunningSsotWebAdapter();
    const leadActive = adapter.addSession('lead-active', '核心链路优化 · 主控', dir);
    const leadWaiting = adapter.addSession('lead-waiting', '管理驾驶舱研发 · 主控', dir);
    const leadParent = adapter.addSession('lead-parent', 'AI Pier · 主控', dir);
    const childDelegated = adapter.addSession('child-delegated', 'AI Pier · 回归子任务', dir);
    const leadIdle1 = adapter.addSession('lead-idle-1', '文档整理 · 主控', dir);
    const leadIdle2 = adapter.addSession('lead-idle-2', '季度复盘 · 主控', dir);

    const journal = new SendJournal(dir);
    const events = new EventStore(dir);
    const server = buildServer({
      journal,
      events,
      service: new PierService([{ adapter, source: TEST_SOURCE }], () => true),
      webRoot: resolve('apps/web/dist'),
      plugins: [
        createMattersPlugin({ worktreeBase: join(dir, 'worktrees') }),
        createCaptainPlugin(),
      ],
    });
    t.after(() => server.close());

    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const headers = { authorization: `Bearer ${journal.token}` };

    const catalogRes = await server.inject({ method: 'GET', url: '/api/sessions', headers });
    const catalog = catalogRes.json<{ sessions: Array<{ id: string; nativeId: string }> }>()
      .sessions;
    const pub = (nativeId: string) => {
      const hit = catalog.find((s) => s.nativeId === nativeId);
      assert.ok(hit, `Session ${nativeId} must exist`);
      return hit.id;
    };

    const createMatter = async (title: string, summary: string, coordinatorSessionId: string) => {
      const res = await server.inject({
        method: 'POST',
        url: '/api/matters/bootstrap',
        headers,
        payload: { title, summary, coordinatorSessionId },
      });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json() as { matter: { id: string } }).matter.id;
    };

    const mActive = await createMatter('核心链路优化', '重构状态机与事件同步', pub(leadActive.id));
    const mWaiting = await createMatter(
      '管理驾驶舱研发',
      '并行执行前端与接口巡检',
      pub(leadWaiting.id),
    );
    const mParent = await createMatter('AI Pier', '运行态 SSOT 对账与修复', pub(leadParent.id));
    const mIdle1 = await createMatter('文档整理', '整理公开更新日志', pub(leadIdle1.id));
    const mIdle2 = await createMatter('季度复盘', '归档历史评审结论', pub(leadIdle2.id));

    const delRes = await server.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers,
      payload: {
        matterId: mParent,
        supervisorSessionId: pub(leadParent.id),
        childSessionId: pub(childDelegated.id),
        goal: '验证全链路运行态一致性',
      },
    });
    assert.equal(delRes.statusCode, 200, delRes.body);

    const startReqId = randomUUID();
    const startRes = await server.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers,
      payload: {
        id: 'cap-web-ssot',
        name: '总控船长',
        agent: 'codex',
        cwd: dir,
        requestId: startReqId,
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);

    // Seed 60 yesterday digest entries + 3 today digest entries to verify Defect A in UI
    const seedStore = new SqliteCaptainStore(dir);
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    try {
      for (let i = 0; i < 60; i++) {
        seedStore.createDigestEntry({
          id: `web-yday-${i}`,
          captainId: 'cap-web-ssot',
          ownerId: 'admin',
          title: `昨日任务 ${i}`,
          summary: `昨日完成同步 ${i}`,
          kind: 'progress',
          createdAt: new Date(todayStart.getTime() - (i + 1) * 60_000).toISOString(),
        });
      }
      for (let i = 0; i < 3; i++) {
        seedStore.createDigestEntry({
          id: `web-today-${i}`,
          captainId: 'cap-web-ssot',
          ownerId: 'admin',
          title: `今日任务 ${i + 1}`,
          summary: `今日自动收纳进展 ${i + 1}`,
          kind: 'completed',
          createdAt: new Date(todayStart.getTime() + (i + 1) * 60_000).toISOString(),
        });
      }
    } finally {
      seedStore.close();
    }

    const creds = journal.sessionCredentials as SessionMcpCredentials;
    const wrappedMcp = creds.wrap(TEST_SOURCE, {
      access: () => 'read-write',
      servers: () => ({ pier_sessions: { command: 'node', args: [], env: {} } }),
      remember: () => {},
    });
    const capCred = wrappedMcp.servers('read-write', {
      requestId: startReqId,
    }).pier_sessions?.env?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(capCred, 'Must mint MCP credential for Captain');
    const mcpHeaders = { 'x-pier-mcp-session-credential': capCred };

    const getRuntimeOverview = async () => {
      const res = await server.inject({
        method: 'POST',
        url: '/api/agent/tools/captain_runtime_overview',
        headers: mcpHeaders,
        payload: { states: ['running'] },
      });
      assert.equal(res.statusCode, 200, res.body);
      return res.json<CaptainRuntimeOverviewResponse>();
    };

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const errors: string[] = [];
    const bindErrors = (page: Page, label: string) => {
      page.on('console', (msg) => {
        if (
          msg.type() === 'error' &&
          !msg
            .text()
            .includes('Failed to load resource: the server responded with a status of 404') &&
          !msg.text().includes('net::ERR_ABORTED') &&
          !msg.text().includes('net::ERR_NETWORK_CHANGED')
        ) {
          errors.push(`[${label}] console.error: ${msg.text()}`);
        }
      });
      page.on('pageerror', (err) => errors.push(`[${label}] pageerror: ${err.message}`));
    };

    const desktop = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1280, height: 800 },
    });
    desktop.setDefaultTimeout(12_000);
    bindErrors(desktop, 'desktop');

    const mobile = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    mobile.setDefaultTimeout(12_000);
    bindErrors(mobile, 'mobile');

    // =========================================================================
    // PHASE 1: 0 RUNNING MATTERS (5 idle managed matters -> MUST show 0, never 5!)
    // =========================================================================
    await desktop.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const desktopSessionsZero = await readSessionsTabRunningCount(desktop);
    const overviewZero = await getRuntimeOverview();
    assert.equal(desktopSessionsZero, 0, 'Sessions Tab must report 0 running');
    assert.equal(overviewZero.summary.byState.running, 0, 'Runtime overview must report 0 running');

    await desktop.locator('[data-workspace-view-tab="captain"]').first().click();
    const dPortal = desktop.getByTestId('host-session-portal');
    await dPortal.waitFor({ state: 'visible' });
    await dPortal.getByTestId('captain-composer-dock').waitFor({ state: 'visible' });

    assert.equal(
      await dPortal.getByTestId('captain-capsule-running').getAttribute('data-count'),
      '0',
      'Captain capsule must show 0 when no matter is running',
    );
    assert.equal(
      await dPortal.getByTestId('captain-capsule-digest').getAttribute('data-count'),
      '3',
      'Daily Log capsule must show true todayCount (3), excluding 60 yesterday rows',
    );
    assert.equal(
      await dPortal.getByTestId('composer-cwd').count(),
      0,
      'Captain hosted composer must hide internal synthetic workspace directory footer',
    );
    assert.equal(await dPortal.getByTestId('captain-capsule-running-count').innerText(), '0');
    assert.ok(
      (await dPortal.getByTestId('captain-running-dot').getAttribute('class'))?.includes(
        'is-muted',
      ),
      '0 running capsule must show muted dot, never pulsing green dot',
    );

    await dPortal.getByTestId('captain-capsule-running').click();
    await dPortal.getByTestId('captain-running-panel').waitFor({ state: 'visible' });
    await desktop.waitForTimeout(240);
    const emptyText = await dPortal.getByTestId('captain-running-empty').innerText();
    assert.ok(
      emptyText.includes('当前没有后台运行中的事项') && emptyText.includes('5 个事项'),
      `Empty panel must display managed count cleanly, got: ${emptyText}`,
    );
    await assertNoHorizontalOverflow(desktop, 'empty-desktop-light');
    if (screenshotDir) {
      await desktop.screenshot({
        path: join(screenshotDir, 'running-ssot-empty-desktop-light.png'),
      });
    }
    await setPageTheme(desktop, 'dark');
    await assertNoHorizontalOverflow(desktop, 'empty-desktop-dark');
    if (screenshotDir) {
      await desktop.screenshot({
        path: join(screenshotDir, 'running-ssot-empty-desktop-dark.png'),
      });
    }
    await setPageTheme(desktop, 'light');

    // Mobile 390x844 Empty State Light & Dark
    await mobile.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const mobileSessionsZero = await readSessionsTabRunningCount(mobile);
    assert.equal(mobileSessionsZero, 0, 'Mobile Sessions Tab must report 0 running');

    await mobile.locator('[data-workspace-view-tab="captain"]').first().click();
    const mPortal = mobile.getByTestId('host-session-portal');
    await mPortal.waitFor({ state: 'visible' });
    await mPortal.getByTestId('captain-composer-dock').waitFor({ state: 'visible' });
    assert.equal(
      await mPortal.getByTestId('captain-capsule-running').getAttribute('data-count'),
      '0',
    );
    assert.equal(
      await mPortal.getByTestId('captain-capsule-digest').getAttribute('data-count'),
      '3',
      'Mobile Daily Log capsule must show true todayCount (3), never 50',
    );
    assert.equal(
      await mPortal.getByTestId('composer-cwd').count(),
      0,
      'Mobile Captain hosted composer must hide internal workspace directory footer',
    );
    await mPortal.getByTestId('captain-capsule-running').click();
    await mPortal.getByTestId('captain-running-empty').waitFor({ state: 'visible' });
    await mobile.waitForTimeout(240);
    await assertNoHorizontalOverflow(mobile, 'empty-mobile-light');
    if (screenshotDir) {
      await mobile.screenshot({ path: join(screenshotDir, 'running-ssot-empty-mobile-light.png') });
    }
    await setPageTheme(mobile, 'dark');
    await assertNoHorizontalOverflow(mobile, 'empty-mobile-dark');
    if (screenshotDir) {
      await mobile.screenshot({ path: join(screenshotDir, 'running-ssot-empty-mobile-dark.png') });
    }
    await setPageTheme(mobile, 'light');

    // =========================================================================
    // PHASE 2: ACTIVE RUNNING (lead running + lead idle/waiting[2 subagents] + idle lead/running child)
    // =========================================================================
    adapter.setActivity(leadActive.id, { state: 'running', activeTool: 'edit_file' });
    adapter.setActivity(leadWaiting.id, {
      state: 'idle',
      waiting: [
        { kind: 'subagent', label: 'Codebase Researcher' },
        { kind: 'subagent', label: 'QA Reviewer' },
      ],
    });
    adapter.setActivity(childDelegated.id, { state: 'running', activeTool: 'run_tests' });

    const refreshRes = await server.inject({
      method: 'POST',
      url: '/api/sessions/refresh',
      headers,
    });
    assert.equal(refreshRes.statusCode, 200, refreshRes.body);

    for (const nativeId of [leadActive.id, leadWaiting.id, childDelegated.id]) {
      const detail = await adapter.read(nativeId);
      await events.detail(detail);
    }

    // Wait for live SSE updates to reach Captain dock (3 running matters, 0 idle matters)
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-running"]')
          ?.getAttribute('data-count') === '3',
      undefined,
      { timeout: 10_000 },
    );
    await mobile.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-running"]')
          ?.getAttribute('data-count') === '3',
      undefined,
      { timeout: 10_000 },
    );

    // 1. Backend runtime overview check
    const overviewActive = await getRuntimeOverview();
    assert.equal(overviewActive.summary.byState.running, 3);
    assert.equal(overviewActive.sessions.length, 3);
    const waitingOverviewSession = overviewActive.sessions.find(
      (s) => s.sessionId === pub(leadWaiting.id),
    );
    assert.ok(waitingOverviewSession, 'Waiting lead must appear in running runtime overview');
    assert.equal(waitingOverviewSession.activityState, 'running');
    assert.equal(waitingOverviewSession.rawActivityState, 'idle');
    assert.equal(waitingOverviewSession.waitingCount, 2);

    // 2. Captain Tab assertions (Desktop 1280x800 Light & Dark)
    assert.ok(
      (await dPortal.getByTestId('captain-running-dot').getAttribute('class'))?.includes(
        'pier-cap-pulse-dot',
      ),
      'Active running capsule must display pulsing green dot',
    );
    const dRunningPanel = dPortal.getByTestId('captain-running-panel');
    await dRunningPanel.waitFor({ state: 'visible' });
    assert.equal(
      await dPortal.getByTestId(`captain-running-state-${mActive}`).innerText(),
      '主控执行中',
    );
    assert.equal(
      await dPortal.getByTestId(`captain-running-state-${mWaiting}`).innerText(),
      '等待 2 个子任务',
    );
    assert.equal(
      await dPortal.getByTestId(`captain-running-state-${mParent}`).innerText(),
      '1 个子任务运行中',
    );
    assert.equal(await dPortal.getByTestId(`captain-running-row-${mIdle1}`).count(), 0);
    assert.equal(await dPortal.getByTestId(`captain-running-row-${mIdle2}`).count(), 0);
    assert.equal(
      (await dRunningPanel.innerText()).includes('空闲'),
      false,
      'Running tray panel must NEVER render idle badges',
    );
    await assertNoHorizontalOverflow(desktop, 'active-desktop-light');
    if (screenshotDir) {
      await desktop.screenshot({
        path: join(screenshotDir, 'running-ssot-active-desktop-light.png'),
      });
    }
    await setPageTheme(desktop, 'dark');
    await assertNoHorizontalOverflow(desktop, 'active-desktop-dark');
    if (screenshotDir) {
      await desktop.screenshot({
        path: join(screenshotDir, 'running-ssot-active-desktop-dark.png'),
      });
    }
    await setPageTheme(desktop, 'light');

    // 3. Captain Tab assertions (Mobile 390x844 Light & Dark)
    const mRunningPanel = mPortal.getByTestId('captain-running-panel');
    await mRunningPanel.waitFor({ state: 'visible' });
    assert.equal(
      await mPortal.getByTestId(`captain-running-state-${mWaiting}`).innerText(),
      '等待 2 个子任务',
    );
    assert.equal(
      await mPortal.getByTestId(`captain-running-state-${mParent}`).innerText(),
      '1 个子任务运行中',
    );
    assert.equal(await mPortal.getByTestId(`captain-running-row-${mIdle1}`).count(), 0);
    await assertNoHorizontalOverflow(mobile, 'active-mobile-light');
    if (screenshotDir) {
      await mobile.screenshot({
        path: join(screenshotDir, 'running-ssot-active-mobile-light.png'),
      });
    }
    await setPageTheme(mobile, 'dark');
    await assertNoHorizontalOverflow(mobile, 'active-mobile-dark');
    if (screenshotDir) {
      await mobile.screenshot({
        path: join(screenshotDir, 'running-ssot-active-mobile-dark.png'),
      });
    }

    // 3b. Verify Defect A >50 todayCount + Load More in Digest panel, and Defect B live SSE decrease (3 -> 2)
    const extraStore = new SqliteCaptainStore(dir);
    try {
      for (let i = 0; i < 52; i++) {
        extraStore.createDigestEntry({
          id: `web-today-more-${i}`,
          captainId: 'cap-web-ssot',
          ownerId: 'admin',
          title: `今日新增进展 ${i + 1}`,
          summary: `第 ${i + 1} 条自动收纳汇报`,
          kind: 'progress',
          createdAt: new Date(todayStart.getTime() + (i + 10) * 60_000).toISOString(),
        });
      }
    } finally {
      extraStore.close();
    }
    await events.publishPluginEvent('captain', {
      type: 'digest.ready',
      resourceId: 'web-today-more-51',
      ownerId: 'admin',
      payload: { captainId: 'cap-web-ssot' },
    });
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-digest"]')
          ?.getAttribute('data-count') === '55',
      undefined,
      { timeout: 10_000 },
    );
    await dPortal.getByTestId('captain-capsule-digest').click();
    await dPortal.getByTestId('captain-digest-panel').waitFor({ state: 'visible' });
    const moreNote = await dPortal.getByTestId('captain-digest-more-note').innerText();
    assert.ok(
      moreNote.includes('50') && moreNote.includes('55'),
      `Digest footer must explain 50/55 truncation clearly, got: ${moreNote}`,
    );
    await dPortal.getByTestId('captain-digest-load-more').click();
    await desktop.waitForFunction(
      () => document.querySelectorAll('[data-testid="captain-digest-entry"]').length === 55,
      undefined,
      { timeout: 10_000 },
    );
    assert.equal(await dPortal.getByTestId('captain-digest-more-note').count(), 0);
    await dPortal.getByTestId('captain-digest-collapse').click();

    // Verify Defect B: live SSE transition from 3 -> 2 without any manual refresh
    adapter.setActivity(leadActive.id, { state: 'idle' });
    const refreshAfterIdle = await server.inject({
      method: 'POST',
      url: '/api/sessions/refresh',
      headers,
    });
    assert.equal(refreshAfterIdle.statusCode, 200, refreshAfterIdle.body);
    await events.detail(await adapter.read(leadActive.id));
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-running"]')
          ?.getAttribute('data-count') === '2',
      undefined,
      { timeout: 10_000 },
    );
    // Restore leadActive to running for the 3-way Sessions Tab reconciliation below
    adapter.setActivity(leadActive.id, { state: 'running', activeTool: 'edit_file' });
    await server.inject({ method: 'POST', url: '/api/sessions/refresh', headers });
    await events.detail(await adapter.read(leadActive.id));
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-running"]')
          ?.getAttribute('data-count') === '3',
      undefined,
      { timeout: 10_000 },
    );

    // 4. Switch Desktop & Mobile back to Sessions Tab and reconcile count === 3 (100% match!)
    await desktop.locator('button[role="tab"][aria-label="会话工作台"]').first().click();
    await desktop.waitForFunction(
      () => {
        const tabs = [...document.querySelectorAll('button.triage-tab')];
        const runTab = tabs.find((el) => el.textContent?.includes('运行中'));
        return runTab?.textContent?.includes('3') ?? false;
      },
      undefined,
      { timeout: 10_000 },
    );
    const desktopSessionsActive = await readSessionsTabRunningCount(desktop);
    assert.equal(
      desktopSessionsActive,
      overviewActive.summary.byState.running,
      'Sessions Tab running count must match captain_runtime_overview.summary.byState.running 100%',
    );
    assert.equal(
      desktopSessionsActive,
      3,
      'Sessions Tab running count must match Captain runningMatters count (3)',
    );
    if (screenshotDir) {
      await desktop.screenshot({
        path: join(screenshotDir, 'running-ssot-sessions-tab-desktop-light.png'),
      });
    }

    await setPageTheme(mobile, 'light');
    await mobile.getByTestId('mobile-tab-console').click();
    await mobile.waitForFunction(
      () => {
        const tabs = [...document.querySelectorAll('button.triage-tab')];
        const runTab = tabs.find((el) => el.textContent?.includes('运行中'));
        return runTab?.textContent?.includes('3') ?? false;
      },
      undefined,
      { timeout: 10_000 },
    );
    const mobileSessionsActive = await readSessionsTabRunningCount(mobile);
    assert.equal(
      mobileSessionsActive,
      3,
      'Mobile Sessions Tab running count must match Captain runningMatters count (3)',
    );
    if (screenshotDir) {
      await mobile.screenshot({
        path: join(screenshotDir, 'running-ssot-sessions-tab-mobile-light.png'),
      });
    }

    await desktop.close();
    await mobile.close();
    assert.deepEqual(errors, [], `Unexpected browser errors:\n${errors.join('\n')}`);
  },
);

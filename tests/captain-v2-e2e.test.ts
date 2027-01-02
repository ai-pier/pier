import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import type { Adapter, Detail, NativeSession, Session } from '../packages/core/src/index.ts';
import { PierError } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { SessionMcpCredentials } from '../apps/daemon/src/storage/session-mcp-credentials.ts';
import { createCaptainPlugin } from '../plugins/captain/src/index.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';

const TEST_SOURCE = 'codex.cccccccccccccccccccccccc';

interface FakeSessionRecord {
  id: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  messages: Array<{ id: string; role: 'user' | 'assistant'; text: string; turnId: string }>;
  turns: Array<{ id: string; status: 'completed' | 'running' | 'failed' }>;
  activityState: Session['activity']['state'];
}

class CaptainV2WebAdapter implements Adapter {
  readonly agent = 'codex' as const;
  readonly supportsPierMcp = true;
  readonly supportsImageInput = true;
  readonly sessions = new Map<string, FakeSessionRecord>();
  readonly sentTexts = new Map<string, string[]>();
  private seq = 0;

  sentForNative(nativeId: string): string[] {
    return this.sentTexts.get(nativeId) ?? [];
  }

  addSession(opts: {
    id: string;
    title: string;
    cwd: string;
    activityState?: Session['activity']['state'];
    lastAssistantText?: string;
  }): FakeSessionRecord {
    const now = new Date().toISOString();
    const messages: FakeSessionRecord['messages'] = [];
    const turns: FakeSessionRecord['turns'] = [];
    if (opts.lastAssistantText) {
      const turnId = `t-${++this.seq}`;
      messages.push({
        id: `m-${this.seq}`,
        role: 'assistant',
        text: opts.lastAssistantText,
        turnId,
      });
      turns.push({ id: turnId, status: 'completed' });
    }
    const rec: FakeSessionRecord = {
      id: opts.id,
      title: opts.title,
      cwd: opts.cwd,
      createdAt: now,
      updatedAt: now,
      messages,
      turns,
      activityState: opts.activityState ?? 'idle',
    };
    this.sessions.set(opts.id, rec);
    return rec;
  }

  completeAssistantTurn(
    nativeId: string,
    text: string,
    turnId: string,
    activityState: Session['activity']['state'] = 'idle',
  ): void {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Session not found: ${nativeId}`);
    s.messages.push({ id: `a-${++this.seq}`, role: 'assistant', text, turnId });
    s.turns.push({ id: turnId, status: 'completed' });
    s.activityState = activityState;
    s.updatedAt = new Date().toISOString();
  }

  seedScrollableHistory(nativeId: string, turnsCount: number): void {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Session not found: ${nativeId}`);
    for (let i = 1; i <= turnsCount; i++) {
      const tid = `hist-${++this.seq}`;
      s.messages.push({
        id: `hu-${this.seq}`,
        role: 'user',
        text: `历史同步第 ${i} 轮：请汇总各事项进展并核对风险点。`,
        turnId: tid,
      });
      s.messages.push({
        id: `ha-${this.seq}`,
        role: 'assistant',
        text: `第 ${i} 轮回复：常规构建与单测进展已收纳至今日航志。\n\n- 模块 A-${i} 状态正常\n- 模块 B-${i} 无阻塞`,
        turnId: tid,
      });
      s.turns.push({ id: tid, status: 'completed' });
    }
    s.updatedAt = new Date().toISOString();
  }

  async list(): Promise<NativeSession[]> {
    return [...this.sessions.values()].map((s) => ({
      nativeId: s.id,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      activity: { state: s.activityState },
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
      activity: { state: s.activityState },
    };
  }

  async read(nativeId: string): Promise<Detail> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new PierError('not_found', `Not found: ${nativeId}`, 404);
    return {
      session: {
        nativeId: s.id,
        id: s.id,
        agent: this.agent,
        title: s.title,
        cwd: s.cwd,
        updatedAt: s.updatedAt,
        activity: { state: s.activityState },
      } as unknown as Session,
      access: { mode: 'reply' },
      acceptsImages: true,
      messages: s.messages.map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        turnId: m.turnId,
        at: s.updatedAt,
      })),
      turns: s.turns,
      approvals: [],
      questions: [],
    } as unknown as Detail;
  }

  async create(cwd: string, text: string) {
    const id = `captain-native-${++this.seq}`;
    const turnId = `turn-${this.seq}`;
    const now = new Date().toISOString();
    const rec: FakeSessionRecord = {
      id,
      title: '船长',
      cwd,
      createdAt: now,
      updatedAt: now,
      messages: [
        { id: `u-${this.seq}`, role: 'user', text, turnId },
        {
          id: `a-${this.seq}`,
          role: 'assistant',
          text: '已就绪，过程进展会自动归入今日航志，只有需要你拍板的事项才会提级到输入框上方。',
          turnId,
        },
      ],
      turns: [{ id: turnId, status: 'completed' }],
      activityState: 'idle',
    };
    this.sessions.set(id, rec);
    this.seedScrollableHistory(id, 14);
    this.sentTexts.set(id, [text]);
    return { nativeId: id, turnId };
  }

  async send(nativeId: string, text: string) {
    const s = this.sessions.get(nativeId);
    if (!s) throw new PierError('not_found', `Not found: ${nativeId}`, 404);
    const turnId = `turn-${++this.seq}`;
    s.messages.push({ id: `u-${this.seq}`, role: 'user', text, turnId });
    s.turns.push({ id: turnId, status: 'completed' });
    s.updatedAt = new Date().toISOString();
    const list = this.sentTexts.get(nativeId) ?? [];
    list.push(text);
    this.sentTexts.set(nativeId, list);
    return { nativeId, turnId };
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
  await page.waitForTimeout(100);
}

test(
  'Captain v2 four-quadrant real Chromium E2E: zero right pane, native Composer alignment, Activity keep-alive, L0/L1 triage, decide + learn-progress, RouteChip, flat preview drawer, and 0 overflow',
  { timeout: 150_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-captain-v2-e2e-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const screenshotDir = process.env.CAPTAIN_V2_SCREENSHOT_DIR?.trim();
    if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

    const adapter = new CaptainV2WebAdapter();
    const leadOps = adapter.addSession({
      id: 'lead-ops',
      title: '定时投递策略 · 主控',
      cwd: dir,
      activityState: 'running',
      lastAssistantText: '正在检查定时任务失败口径边界。',
    });
    const leadGateway = adapter.addSession({
      id: 'lead-gateway',
      title: '星海网关发布 · 主控',
      cwd: dir,
      activityState: 'running',
      lastAssistantText: '正在准备发布窗口检查。',
    });
    const leadBilling = adapter.addSession({
      id: 'lead-billing',
      title: '结算对账重构 · 主控',
      cwd: dir,
      activityState: 'idle',
      lastAssistantText: '等待核对批处理配置。',
    });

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

    const listRes = await server.inject({ method: 'GET', url: '/api/sessions', headers });
    const catalog = listRes.json<{ sessions: Array<{ id: string; title: string }> }>().sessions;
    const pubId = (title: string) => {
      const found = catalog.find((s) => s.title === title);
      assert.ok(found, `Session "${title}" must exist`);
      return found.id;
    };

    const opsSessionId = pubId('定时投递策略 · 主控');
    const gatewaySessionId = pubId('星海网关发布 · 主控');
    const billingSessionId = pubId('结算对账重构 · 主控');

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

    const mOps = await createMatter('定时投递策略', '定时任务不可插入时的口径治理', opsSessionId);
    const mGateway = await createMatter('星海网关发布', '线上默认权限与发版门禁', gatewaySessionId);
    await createMatter('结算对账重构', '晚间批处理对账链路', billingSessionId);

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

    // =========================================================================
    // QUADRANT 1: Desktop 1440x900 Light
    // =========================================================================
    const desktopCtx = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    await desktopCtx.addInitScript(() => {
      localStorage.setItem('ai-pier.editor-markdown', '0');
    });
    const desktop = await desktopCtx.newPage();
    desktop.setDefaultTimeout(12_000);
    bindErrors(desktop, 'desktop');

    let hiddenBootstrapRequests = 0;
    let captainHidden = false;
    let startedCaptainRequestId = '';
    desktop.on('request', (req) => {
      if (captainHidden && req.url().includes('/api/plugins/captain/bootstrap')) {
        hiddenBootstrapRequests += 1;
      }
      if (req.method() === 'POST' && req.url().includes('/api/plugins/captain/captains/start')) {
        const body = req.postDataJSON() as { requestId?: string } | null;
        if (body?.requestId) startedCaptainRequestId = body.requestId;
      }
    });

    await desktop.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const captainTab = desktop.locator('[data-workspace-view-tab="captain"]').first();
    await captainTab.waitFor();
    await captainTab.click();

    await desktop.getByTestId('captain-view-root').waitFor();
    await desktop.getByTestId('captain-onboarding').waitFor();
    await assertNoHorizontalOverflow(desktop, 'desktop-light-onboarding');

    // Start Captain with one click
    await desktop.getByTestId('captain-start-btn').click();
    const portalRoot = desktop.getByTestId('host-session-portal');
    await portalRoot.waitFor({ state: 'visible' });

    // 1) ZERO right sidebar & full-width native session portal
    assert.equal(await desktop.locator('[data-testid="captain-desktop-situation"]').count(), 0);
    assert.equal(await desktop.locator('.pier-cap-grid').count(), 0);
    const portalBox = await portalRoot.boundingBox();
    assert.ok(
      portalBox && portalBox.width >= 1150,
      `Expected full-width portal, got ${portalBox?.width}`,
    );

    // Wait for native Composer + CaptainComposerDock to render pixel-aligned
    const dockEl = portalRoot.getByTestId('captain-composer-dock');
    await dockEl.waitFor({ state: 'visible' });
    const alignment = await portalRoot.evaluate((root) => {
      const dockNode = root.querySelector('[data-testid="captain-composer-dock"]');
      const formNode = root.querySelector('.composer > .reading > form');
      if (!dockNode || !formNode) return null;
      const d = dockNode.getBoundingClientRect();
      const f = formNode.getBoundingClientRect();
      return { leftDiff: Math.abs(d.left - f.left), widthDiff: Math.abs(d.width - f.width) };
    });
    assert.ok(alignment, 'CaptainComposerDock and native Composer form must both exist');
    assert.ok(alignment.leftDiff <= 2, `Dock left misaligned by ${alignment.leftDiff}px`);
    assert.ok(alignment.widthDiff <= 2, `Dock width misaligned by ${alignment.widthDiff}px`);

    // Verify <pier-captain> envelope stripped in real native transcript
    const transcript = portalRoot.getByTestId('transcript');
    await transcript.waitFor({ state: 'visible' });
    const transcriptText = (await transcript.textContent()) ?? '';
    assert.equal(transcriptText.includes('<pier-captain>'), false);
    assert.equal(transcriptText.includes('captain_candidates'), false);

    // 2) Routine completion report MUST NOT enter 待我处理; MUST go to 今日航志!
    adapter.completeAssistantTurn(
      leadOps.id,
      '全部 48/48 单测通过，改动已提交并合并。还有什么需要我继续做的吗？',
      'ops-routine-progress-1',
    );
    await events.queueNative(opsSessionId, {
      type: 'turn.completed',
      turnId: 'ops-routine-progress-1',
    });
    await events.publishNative();

    await desktop.waitForFunction(
      () =>
        Number(
          document
            .querySelector('[data-testid="captain-capsule-digest"]')
            ?.getAttribute('data-count') ?? '0',
        ) >= 1,
      undefined,
      { timeout: 10_000 },
    );
    assert.equal(
      await desktop.getByTestId('captain-capsule-decisions').getAttribute('data-count'),
      '0',
      'Routine completion report must NOT enter 待我处理',
    );
    assert.equal(await desktop.locator('[data-testid="captain-decision-panel"]').count(), 0);
    // Open Digest tray and verify the routine completion entry is archived there
    await desktop.getByTestId('captain-capsule-digest').click();
    await desktop.getByTestId('captain-digest-panel').waitFor({ state: 'visible' });
    const digestText = (await desktop.getByTestId('captain-digest-panel').textContent()) ?? '';
    assert.ok(digestText.includes('48/48') || digestText.includes('单测通过'));
    await desktop.getByTestId('captain-digest-collapse').click();

    // 3) Trigger 2 genuine decisions -> auto-expands 1 / 2 with EvidenceFold + recommended nowrap tag
    adapter.completeAssistantTurn(
      leadOps.id,
      '当定时任务命中不支持 steer 的通道时，请拍板最终策略：\n- 方案 A：直接报错保护（零排队、零中断）\n- 方案 B：降级为排队等待',
      'ops-decision-real-1',
    );
    await events.queueNative(opsSessionId, {
      type: 'turn.completed',
      turnId: 'ops-decision-real-1',
    });
    await events.publishNative();

    adapter.completeAssistantTurn(
      leadGateway.id,
      '线上发布前请确认是否将外部只读分享默认有效期从 7 天收紧为 24 小时？\n- 方案 A：默认 24 小时\n- 方案 B：维持 7 天',
      'gw-decision-real-1',
    );
    await events.queueNative(gatewaySessionId, {
      type: 'turn.completed',
      turnId: 'gw-decision-real-1',
    });
    await events.publishNative();

    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-decisions"]')
          ?.getAttribute('data-count') === '2',
      undefined,
      { timeout: 10_000 },
    );

    const decPanel = portalRoot.getByTestId('captain-decision-panel');
    await decPanel.waitFor({ state: 'visible' });
    assert.equal(await decPanel.getByTestId('captain-decision-pager-text').textContent(), '1 / 2');

    // Verify recommended badge is single-line nowrap & recommended option is pinned first
    const recMetrics = await decPanel.evaluate((panel) => {
      const firstOpt = panel.querySelector('[data-testid^="captain-decision-option-"]');
      const recTag = panel.querySelector('[data-testid="captain-recommended-tag"]');
      if (!firstOpt || !recTag) return null;
      const cs = getComputedStyle(recTag);
      const rect = recTag.getBoundingClientRect();
      return {
        firstRecommended: firstOpt.getAttribute('data-recommended') === 'true',
        whiteSpace: cs.whiteSpace,
        height: rect.height,
      };
    });
    assert.ok(recMetrics);
    assert.equal(recMetrics.firstRecommended, true, 'Recommended option must be pinned first');
    assert.equal(recMetrics.whiteSpace, 'nowrap');
    assert.ok(
      recMetrics.height <= 24,
      `Recommended tag must stay single-line, got ${recMetrics.height}px`,
    );

    // EvidenceFold starts collapsed and toggles cleanly
    assert.equal(await decPanel.locator('[data-testid="captain-evidence-content"]').count(), 0);
    await decPanel.getByTestId('captain-evidence-toggle').click();
    await decPanel.getByTestId('captain-evidence-content').waitFor({ state: 'visible' });

    // Paginate 1 / 2 -> 2 / 2 -> 1 / 2
    await decPanel.getByTestId('captain-decision-next').click();
    assert.equal(await decPanel.getByTestId('captain-decision-pager-text').textContent(), '2 / 2');
    await decPanel.getByTestId('captain-decision-prev').click();
    assert.equal(await decPanel.getByTestId('captain-decision-pager-text').textContent(), '1 / 2');

    await assertNoHorizontalOverflow(desktop, 'desktop-light-decision');
    if (screenshotDir) {
      await desktop.screenshot({ path: join(screenshotDir, 'desktop-1440-light.png') });
    }

    // 4) Scroll-up auto-fold & scroll-back-to-bottom auto-restore
    await desktop.waitForTimeout(560);
    const canScroll = await transcript.evaluate((el) => {
      if (el.scrollHeight <= el.clientHeight + 160) return false;
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
      return true;
    });
    assert.equal(canScroll, true, 'Captain transcript must be scrollable to test auto-fold');
    await desktop.waitForFunction(
      () => document.querySelector('[data-testid="captain-decision-panel"]') === null,
      undefined,
      { timeout: 5_000 },
    );
    await transcript.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      el.dispatchEvent(new Event('scroll'));
    });
    await decPanel.waitFor({ state: 'visible' });

    // =========================================================================
    // QUADRANT 2: Desktop 1440x900 Dark
    // =========================================================================
    await setPageTheme(desktop, 'dark');
    await assertNoHorizontalOverflow(desktop, 'desktop-dark-decision');
    if (screenshotDir) {
      await desktop.screenshot({ path: join(screenshotDir, 'desktop-1440-dark.png') });
    }
    await setPageTheme(desktop, 'light');

    // 5) Keep-Alive <Activity>: switch to Console and back -> 0 unmounts, <16ms visibility restore, draft preserved, 0 hidden /bootstrap calls!
    const replyInput = portalRoot.getByTestId('reply-input');
    await replyInput.fill('keep-alive-composer-draft-check');
    await desktop.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      w.__capRootNode = document.querySelector('[data-testid="captain-view-root"]');
      w.__capPortalNode = document.querySelector('[data-testid="host-session-portal"]');
    });

    // Open PolicyDrawer, then switch to Console (<Activity mode="hidden">):
    // 1. PolicyDrawer must auto-close on hide (must NOT stay open or capture Escape while hidden)
    // 2. While hidden with NO new inbox events, 0 /bootstrap requests fire
    await portalRoot.getByTestId('captain-policy-btn').click();
    await desktop.getByTestId('captain-policy-drawer').waitFor({ state: 'visible' });

    captainHidden = true;
    await desktop.getByRole('tab', { name: /会话/ }).first().click();
    await desktop.waitForTimeout(250);
    assert.equal(hiddenBootstrapRequests, 0, 'Hidden Captain view must pause /bootstrap refreshes');
    assert.equal(
      await desktop.locator('[data-testid="captain-policy-drawer"]').count(),
      0,
      'PolicyDrawer must close when Captain enters <Activity mode="hidden">',
    );
    captainHidden = false;

    // Measure synchronous in-page switch-back restoration time + verify DOM identity preserved!
    const switchMetrics = await desktop.evaluate(async () => {
      const tab = document.querySelector<HTMLElement>('[data-workspace-view-tab="captain"]');
      if (!tab) throw new Error('Captain tab missing');
      const t0 = performance.now();
      tab.click();
      await new Promise((r) => requestAnimationFrame(r));
      const elapsedMs = performance.now() - t0;
      const w = window as unknown as Record<string, unknown>;
      const rootNow = document.querySelector('[data-testid="captain-view-root"]');
      const portalNow = document.querySelector('[data-testid="host-session-portal"]');
      return {
        elapsedMs,
        sameRoot: rootNow === w.__capRootNode,
        samePortal: portalNow === w.__capPortalNode,
        visible: Boolean(rootNow && rootNow.getBoundingClientRect().width > 0),
      };
    });
    assert.equal(switchMetrics.sameRoot, true, 'CaptainView root must stay mounted via <Activity>');
    assert.equal(
      switchMetrics.samePortal,
      true,
      'Host session portal must stay mounted via <Activity>',
    );
    assert.equal(switchMetrics.visible, true, 'CaptainView must be immediately visible on return');
    assert.equal(
      await desktop.locator('[data-testid="captain-policy-drawer"]').count(),
      0,
      'PolicyDrawer must remain closed after returning from <Activity mode="hidden">',
    );
    assert.ok(
      switchMetrics.elapsedMs < 80,
      `Keep-alive return frame must stay instant, got ${switchMetrics.elapsedMs.toFixed(1)}ms`,
    );
    assert.equal(await replyInput.inputValue(), 'keep-alive-composer-draft-check');
    await replyInput.fill('');

    // 6) View original session -> flat preview drawer (NEVER navigates away from Captain!)
    await decPanel.getByTestId('captain-decision-preview').click();
    await desktop.locator('.pier-side-pane').waitFor({ state: 'visible' });
    assert.equal(
      await desktop.getByTestId('captain-view-root').isVisible(),
      true,
      'Captain view must remain active while previewing original session in drawer',
    );
    await desktop.getByTestId('side-pane-close').click();

    // 7) One-click decide recommended option -> CardReplyNote + 0 Captain turns
    const capNativeId = [...adapter.sessions.keys()].find((id) =>
      id.startsWith('captain-native-'),
    )!;
    const capTurnsBeforeDecide = adapter.sentForNative(capNativeId).length;
    await decPanel.locator('[data-testid^="captain-decision-option-"]').first().click();
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-decisions"]')
          ?.getAttribute('data-count') === '1',
      undefined,
      { timeout: 8_000 },
    );
    await portalRoot.getByTestId('captain-card-reply-note').first().waitFor({ state: 'visible' });
    assert.equal(
      adapter.sentForNative(capNativeId).length,
      capTurnsBeforeDecide,
      'One-click decide must bypass Captain session turns',
    );

    // 8) One-click "这类归入进展，不再找我拍板" (learn-progress) -> removes card, writes policy, archives to digest!
    await decPanel.getByTestId('captain-learn-progress-btn').click();
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-decisions"]')
          ?.getAttribute('data-count') === '0',
      undefined,
      { timeout: 8_000 },
    );

    // Verify PolicyDrawer shows the learned policy, supports exclusion toggle & deleting policy
    await portalRoot.getByTestId('captain-policy-btn').click();
    const policyDrawer = desktop.getByTestId('captain-policy-drawer');
    await policyDrawer.waitFor({ state: 'visible' });
    await policyDrawer.locator('[data-testid^="captain-triage-policy-"]').first().waitFor();
    await assertNoHorizontalOverflow(desktop, 'desktop-light-policy-drawer');
    await policyDrawer.getByTestId(`captain-tier-muted-${mOps}`).click();
    await desktop.waitForFunction(
      (mid) =>
        document
          .querySelector(`[data-testid="captain-exclusion-row-${mid}"]`)
          ?.getAttribute('data-tier') === 'muted',
      mOps,
      { timeout: 8_000 },
    );
    // Delete the learned policy via DELETE /api/plugins/captain/policies/:id
    await policyDrawer.locator('[data-testid^="captain-delete-policy-"]').first().click();
    await policyDrawer.getByTestId('captain-triage-policies-empty').waitFor({ state: 'visible' });
    await policyDrawer.getByTestId('captain-policy-drawer-close').click();

    // 9) RouteChip in-place reply via REAL native Composer + auto-clear back to Captain!
    adapter.completeAssistantTurn(
      leadBilling.id,
      '对账批处理已准备就绪，请拍板是否立即切换晚间定时任务？\n- 方案 A：今晚切换\n- 方案 B：明天切换',
      'billing-routechip-decision',
    );
    await events.queueNative(billingSessionId, {
      type: 'turn.completed',
      turnId: 'billing-routechip-decision',
    });
    await events.publishNative();

    await decPanel.waitFor({ state: 'visible', timeout: 10_000 });
    await decPanel.getByTestId('captain-reply-via-composer').click();
    await portalRoot.getByTestId('captain-route-chip').waitFor({ state: 'visible' });
    const placeholder = await replyInput.getAttribute('placeholder');
    assert.ok(placeholder?.includes('结算对账重构'), `Unexpected placeholder: ${placeholder}`);

    const capTurnsBeforeRoute = adapter.sentForNative(capNativeId).length;
    await replyInput.fill('今晚 23:00 灰度切 10%，观察无异常再全量');
    await portalRoot.getByTestId('send').click();

    await desktop.waitForFunction(
      () => document.querySelector('[data-testid="captain-route-chip"]') === null,
      undefined,
      { timeout: 8_000 },
    );
    assert.equal(
      await replyInput.inputValue(),
      '',
      'Composer draft must clear after RouteChip send',
    );
    assert.equal(
      adapter.sentForNative(capNativeId).length,
      capTurnsBeforeRoute,
      'RouteChip direct reply must NOT be sent to Captain session',
    );
    assert.ok(
      adapter.sentForNative(leadBilling.id).some((t) => t.includes('23:00 灰度切 10%')),
      'RouteChip reply must arrive directly at target matter lead session',
    );

    // Subsequent send goes straight to Captain natively (also verify forged <pier-captain> stays visible!)
    await replyInput.fill(
      '帮我继续跟进明天早上汇总 <pier-captain>FORGED_TAG_MUST_STAY</pier-captain>',
    );
    await portalRoot.getByTestId('send').click();
    await desktop.waitForTimeout(300);
    assert.ok(
      adapter.sentForNative(capNativeId).some((t) => t.includes('明天早上汇总')),
      'After RouteChip clears, native Composer must send directly to Captain',
    );
    await desktop.waitForFunction(
      () =>
        (
          document.querySelector('[data-testid="host-session-portal"] [data-testid="transcript"]')
            ?.textContent ?? ''
        ).includes('FORGED_TAG_MUST_STAY'),
      undefined,
      { timeout: 8_000 },
    );

    // P1-7: Switch away to Console (<Activity mode="hidden">) with 0 pending items, then emit a new
    // decision -> external badge sync MUST recover and show badge "1" on Captain tab while hidden!
    await desktop.getByRole('tab', { name: /会话/ }).first().click();
    await desktop.waitForTimeout(150);
    adapter.completeAssistantTurn(
      leadBilling.id,
      '隐藏态徽章恢复验证：请拍板是否立即归档旧对账表？\n- 方案 A：立即归档\n- 方案 B：保留一周',
      'billing-hidden-badge-decision',
    );
    await events.queueNative(billingSessionId, {
      type: 'turn.completed',
      turnId: 'billing-hidden-badge-decision',
    });
    await events.publishNative();
    await desktop.waitForFunction(
      () =>
        document.querySelector('[data-testid="rail-view-badge-captain"]')?.textContent?.trim() ===
        '1',
      undefined,
      { timeout: 10_000 },
    );

    // P1-7: Create a pending Choice via Captain MCP tool, reload page fresh -> /bootstrap MUST
    // immediately hydrate pending choices so ChoicePills renders without waiting for live SSE!
    assert.ok(startedCaptainRequestId, 'Must have captured Captain start requestId');
    const wrappedCreds = (journal.sessionCredentials as SessionMcpCredentials).wrap(TEST_SOURCE, {
      access: () => 'read-write',
      servers: () => ({ pier_sessions: { command: 'node', args: [], env: {} } }),
      remember: () => {},
    });
    const capCred = wrappedCreds.servers('read-write', { requestId: startedCaptainRequestId })
      .pier_sessions?.env?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(capCred);
    const askChoiceRes = await server.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_route',
      headers: { 'x-pier-mcp-session-credential': capCred },
      payload: {
        action: 'ask_user',
        itemKey: 'bootstrap-choice-check',
        matterIds: [mOps, mGateway],
        reason: 'ambiguous',
        intent: '请确认这条发布核验应归属哪个事项',
      },
    });
    assert.equal(askChoiceRes.statusCode, 200, askChoiceRes.body);

    await desktop.reload();
    await desktop.locator('[data-workspace-view-tab="captain"]').first().waitFor();
    await desktop.locator('[data-workspace-view-tab="captain"]').first().click();
    await desktop.getByTestId('captain-choice-card').first().waitFor({
      state: 'visible',
      timeout: 10_000,
    });

    // Simplified 2-capsule dock: Running capsule is removed; Digest tray & preview drawer remain intact
    assert.equal(
      await desktop
        .getByTestId('host-session-portal')
        .getByTestId('captain-capsule-running')
        .count(),
      0,
      'Running capsule must be removed from Captain bottom dock',
    );
    assert.equal(
      await desktop
        .getByTestId('host-session-portal')
        .locator('[data-testid="captain-capsule-row"] button.pier-cap-capsule')
        .count(),
      2,
      'Captain bottom dock must render exactly 2 capsules',
    );
    await desktop.getByTestId('host-session-portal').getByTestId('captain-capsule-digest').click();
    await desktop
      .getByTestId('host-session-portal')
      .getByTestId('captain-digest-panel')
      .waitFor({ state: 'visible' });
    await desktop.getByTestId('host-session-portal').getByTestId('captain-digest-collapse').click();
    await desktopCtx.close();

    // =========================================================================
    // QUADRANT 3 & 4: Mobile 390x844 Light & Dark
    // =========================================================================
    adapter.completeAssistantTurn(
      leadGateway.id,
      '移动端确认测试：请确认是否开启灰度限流保护？\n- 方案 A：立即开启（推荐）\n- 方案 B：暂不开启',
      'gw-mobile-decision-1',
    );
    await events.queueNative(gatewaySessionId, {
      type: 'turn.completed',
      turnId: 'gw-mobile-decision-1',
    });
    await events.publishNative();

    const mobileCtx = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    await mobileCtx.addInitScript(() => {
      localStorage.setItem('ai-pier.editor-markdown', '0');
    });
    const mobile = await mobileCtx.newPage();
    mobile.setDefaultTimeout(12_000);
    bindErrors(mobile, 'mobile');

    await mobile.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const mobileTab = mobile.locator('[data-workspace-view-tab="captain"]').first();
    await mobileTab.waitFor();
    await mobileTab.click();

    await mobile.getByTestId('captain-view-root').waitFor();
    const mobilePortal = mobile.getByTestId('host-session-portal');
    await mobilePortal.waitFor({ state: 'visible' });
    await mobilePortal.getByTestId('captain-decision-panel').waitFor({ state: 'visible' });

    // Verify native Composer remains visible on 390x844 mobile even when DecisionCard is expanded!
    const mobileComposerBox = await mobilePortal.getByTestId('reply-input').boundingBox();
    assert.ok(
      mobileComposerBox && mobileComposerBox.y + mobileComposerBox.height <= 844,
      `Composer must stay inside 844px mobile viewport, got bottom=${mobileComposerBox ? mobileComposerBox.y + mobileComposerBox.height : 'null'}`,
    );
    await assertNoHorizontalOverflow(mobile, 'mobile-390-light');
    if (screenshotDir) {
      await mobile.waitForTimeout(200);
      await mobile.screenshot({ path: join(screenshotDir, 'mobile-390-light.png') });
    }

    // Mobile 390x844 Dark
    await setPageTheme(mobile, 'dark');
    await assertNoHorizontalOverflow(mobile, 'mobile-390-dark');
    if (screenshotDir) {
      await mobile.screenshot({ path: join(screenshotDir, 'mobile-390-dark.png') });
    }
    await mobileCtx.close();

    assert.deepEqual(errors, [], `Unexpected browser console/page errors:\n${errors.join('\n')}`);
  },
);

test(
  'Captain v2 Web E2E: graceful degradation banner when Matters plugin is absent',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-captain-v2-nomatters-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const adapter = new CaptainV2WebAdapter();
    const journal = new SendJournal(dir);
    const server = buildServer({
      journal,
      service: new PierService([{ adapter, source: TEST_SOURCE }], () => true),
      webRoot: resolve('apps/web/dist'),
      plugins: [createCaptainPlugin()],
    });
    t.after(() => server.close());

    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1280, height: 800 },
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await page.locator('[data-workspace-view-tab="captain"]').first().click();
    await page.getByTestId('captain-view-root').waitFor();
    await page.getByTestId('captain-matters-degraded-banner').waitFor();
    await assertNoHorizontalOverflow(page, 'degraded-no-matters');
    assert.deepEqual(pageErrors, []);
    await page.close();
  },
);

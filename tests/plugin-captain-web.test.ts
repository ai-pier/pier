import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import type {
  Adapter,
  Detail,
  Message,
  NativeSession,
  ReplyImage,
  Session,
} from '../packages/core/src/index.ts';
import { PierError } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { SessionMcpCredentials } from '../apps/daemon/src/storage/session-mcp-credentials.ts';
import { editorRawValue } from './fixtures/editor.ts';
import { createCaptainPlugin } from '../plugins/captain/src/index.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';

const TEST_SOURCE = 'codex.cccccccccccccccccccccccc';

interface FakeSessionRecord {
  id: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  messages: Message[];
  turns: Array<{ id: string; status: 'completed' | 'running' | 'failed' }>;
  activityState: Session['activity']['state'];
}

class CaptainWebAdapter implements Adapter {
  readonly agent = 'codex' as const;
  readonly supportsPierMcp = true;
  readonly sessions = new Map<string, FakeSessionRecord>();
  readonly supportsImageInput = true;
  readonly supportsTurnDelivery = true;
  readonly pictures = new Map<string, Buffer>();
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

  completeAssistantTurn(nativeId: string, text: string, turnId: string): void {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Session not found: ${nativeId}`);
    s.messages.push({ id: `a-${++this.seq}`, role: 'assistant', text, turnId });
    s.turns.push({ id: turnId, status: 'completed' });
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
      messages: s.messages.map((m) => ({
        ...m,
        at: s.updatedAt,
      })),
      turns: s.turns,
      ...(s.turns.at(-1)?.status === 'running' && {
        steerableTurnId: s.turns.at(-1)!.id,
        queueableTurnId: s.turns.at(-1)!.id,
      }),
      approvals: [],
      questions: [],
    } as unknown as Detail;
  }

  async create(cwd: string, text: string) {
    const id = `captain-native-${++this.seq}`;
    const turnId = `turn-${this.seq}`;
    const now = new Date().toISOString();
    this.sessions.set(id, {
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
          text: '已就绪，请直接告诉我你需要推进的目标，我会按独立事项自动拆分与派发。',
          turnId,
        },
      ],
      turns: [{ id: turnId, status: 'completed' }],
      activityState: 'idle',
    });
    this.sentTexts.set(id, [text]);
    return { nativeId: id, turnId };
  }

  async readImage(_nativeId: string, key: string) {
    return this.pictures.get(key)!;
  }

  async send(nativeId: string, text: string, images?: readonly ReplyImage[]) {
    const s = this.sessions.get(nativeId);
    if (!s) throw new PierError('not_found', `Not found: ${nativeId}`, 404);
    const turnId = `turn-${++this.seq}`;
    const input = { role: 'user' as const, turnId, sourceMessageId: `u-${this.seq}` };
    s.messages.push({ ...input, id: input.sourceMessageId, text });
    for (const image of images ?? []) {
      const bytes = Buffer.from(image.data, 'base64');
      const imageKey = createHash('sha256').update(bytes).digest('hex');
      this.pictures.set(imageKey, bytes);
      s.messages.push({
        ...input,
        id: `attachment-${++this.seq}`,
        text: '',
        presentation: { kind: 'attachment', imageSource: 'input', imageKey, name: 'sent.png' },
      });
    }
    const running = Boolean(images?.length && text);
    s.activityState = running ? 'running' : 'idle';
    s.turns.push({ id: turnId, status: running ? 'running' : 'completed' });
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
    `[${label}] Horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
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
  await page.waitForTimeout(120);
}

test(
  'plugin-captain Web E2E: onboarding, 65/35 desktop & 390px mobile light/dark, choice resolution, in-place preview, inline reply, two-tier exclusions & reload persistence',
  { timeout: 120_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-captain-web-e2e-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const screenshotDir = process.env.CAPTAIN_QA_SCREENSHOT_DIR?.trim();
    if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

    const adapter = new CaptainWebAdapter();
    const leadOps = adapter.addSession({
      id: 'lead-ops',
      title: '日常事务 · 主控',
      cwd: dir,
      activityState: 'running',
      lastAssistantText: '正在汇总今天下午的可用会议室方案。',
    });
    const leadGateway = adapter.addSession({
      id: 'lead-gateway',
      title: '星海网关优化 · 主控',
      cwd: dir,
      activityState: 'idle',
      lastAssistantText: '已完成熔断阈值调整与回归压测。',
    });
    const leadBilling = adapter.addSession({
      id: 'lead-billing',
      title: '结算对账重构 · 主控',
      cwd: dir,
      activityState: 'idle',
      lastAssistantText: '正在整理对账单批处理任务。',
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

    const opsSessionId = pubId('日常事务 · 主控');
    const gatewaySessionId = pubId('星海网关优化 · 主控');
    const billingSessionId = pubId('结算对账重构 · 主控');

    // Create 3 real matters in Matters plugin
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

    const mOps = await createMatter('日常事务', '处理会议室与日程协调', opsSessionId);
    const mGateway = await createMatter('星海网关优化', '超时重试与限流治理', gatewaySessionId);
    const mBilling = await createMatter('结算对账重构', '超时重试与对账链路', billingSessionId);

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
          !(msg.location().url.endsWith('/messages') && msg.text().includes('status of 400')) &&
          !msg.text().includes('net::ERR_ABORTED') &&
          !msg.text().includes('net::ERR_NETWORK_CHANGED')
        ) {
          errors.push(`[${label}] console.error: ${msg.text()}`);
        }
      });
      page.on('pageerror', (err) => errors.push(`[${label}] pageerror: ${err.message}`));
    };

    // --- 1. Desktop 1440x900 Light: Onboarding -> Start Captain ---
    const desktop = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    desktop.setDefaultTimeout(10_000);
    bindErrors(desktop, 'desktop');

    await desktop.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const captainTab = desktop.locator('[data-workspace-view-tab="captain"]');
    await captainTab.waitFor();
    await captainTab.click();

    await desktop.getByTestId('captain-view-root').waitFor();
    await desktop.getByTestId('captain-onboarding').waitFor();
    await assertNoHorizontalOverflow(desktop, 'desktop-onboarding');

    // Single-click start captain from onboarding (capture start requestId for real MCP credential minting)
    const [startReq] = await Promise.all([
      desktop.waitForRequest(
        (req) =>
          req.url().includes('/api/plugins/captain/captains/start') && req.method() === 'POST',
      ),
      desktop.getByTestId('captain-start-btn').click(),
    ]);
    const startReqBody = startReq.postDataJSON() as { requestId?: string };
    assert.ok(startReqBody.requestId, 'Onboarding must send idempotent requestId');
    await desktop.getByTestId('captain-conversation').waitFor();

    // Verify single-captain minimal header (no switcher when <= 1 captain)
    assert.equal(await desktop.getByTestId('captain-switcher').count(), 0);

    // Fetch captain record & mint real restricted MCP credential to simulate real routing + choice
    const capRes = await server.inject({
      method: 'GET',
      url: '/api/plugins/captain/captains',
      headers,
    });
    const captain = (capRes.json() as { captains: Array<{ id: string; sessionId: string }> })
      .captains[0]!;
    assert.ok(captain.sessionId, 'Captain session must be persisted');

    const capNativeId = [...adapter.sessions.keys()].find((id) =>
      id.startsWith('captain-native-'),
    )!;
    const sendCaptainMsg = await server.inject({
      method: 'POST',
      url: `/api/plugins/captain/captains/${captain.id}/messages`,
      headers,
      payload: { text: '帮我查今天下午可用会议室，顺便改一下超时重试阈值' },
    });
    assert.equal(sendCaptainMsg.statusCode, 200, sendCaptainMsg.body);

    const creds = journal.sessionCredentials as SessionMcpCredentials;
    const wrappedMcp = creds.wrap(TEST_SOURCE, {
      access: () => 'read-write',
      servers: () => ({ pier_sessions: { command: 'node', args: [], env: {} } }),
      remember: () => {},
    });
    const capCred = wrappedMcp.servers('read-write', {
      requestId: startReqBody.requestId,
    }).pier_sessions?.env?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(capCred, 'Must mint restricted MCP credential for captain session');
    const mcpHeaders = { 'x-pier-mcp-session-credential': capCred };

    // Trigger 1 real dispatch_existing route + 1 real ambiguous ask_user choice
    const routeRes = await server.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_route',
      headers: mcpHeaders,
      payload: {
        action: 'dispatch_existing',
        itemKey: 'room-check',
        matterId: mOps,
        intent: '查询今天下午 14:00-17:00 可用会议室',
      },
    });
    assert.equal(routeRes.statusCode, 200, routeRes.body);

    const askRes = await server.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_route',
      headers: mcpHeaders,
      payload: {
        action: 'ask_user',
        itemKey: 'retry-threshold',
        intent: '把超时重试阈值改成 2 次',
        matterIds: [mGateway, mBilling],
        reason: 'ambiguous',
      },
    });
    assert.equal(askRes.statusCode, 200, askRes.body);
    const choicePayload = (
      askRes.json() as {
        choice: { id: string; options: Array<{ optionId: string; matterId?: string }> };
      }
    ).choice;

    // Trigger 2 real upstream decision items with Markdown formatting via EventStore
    adapter.completeAssistantTurn(
      leadOps.id,
      '今天下午 **14:00 - 17:00** 可用会议室已查齐，请拍板：\n\n- **方案 A（推荐）**：B-302 四人小会议室\n- **方案 B**：F18-04 + F19-02 拼接',
      'ops-decision-1',
    );
    await events.queueNative(opsSessionId, { type: 'turn.completed', turnId: 'ops-decision-1' });
    await events.publishNative();

    adapter.completeAssistantTurn(
      leadGateway.id,
      '熔断阈值调整已完成回归与压测，请确认是否提交：\n\n- 回归单测 **48/48 通过**\n- P99 延迟稳定在 `82ms`',
      'gateway-decision-1',
    );
    await events.queueNative(gatewaySessionId, {
      type: 'turn.completed',
      turnId: 'gateway-decision-1',
    });
    await events.publishNative();

    // Verify server inbox received both items before asserting browser SSE delivery
    let serverOpenItems: Array<{ id: string }> = [];
    for (let i = 0; i < 40; i++) {
      const inboxCheck = await server.inject({
        method: 'GET',
        url: '/api/plugins/captain/inbox?state=open',
        headers,
      });
      serverOpenItems = (inboxCheck.json() as { items: Array<{ id: string }> }).items;
      if (serverOpenItems.length >= 2) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(
      serverOpenItems.length,
      2,
      `Expected 2 server open inbox items, got ${serverOpenItems.length}`,
    );

    // Wait for real SSE to deliver both pending cards and the ambiguity choice card
    await desktop.waitForFunction(
      () => document.querySelectorAll('[data-testid="captain-pending-card"]').length >= 2,
      undefined,
      { timeout: 10_000 },
    );
    await desktop.getByTestId('captain-choice-card').waitFor();
    await desktop.getByTestId('captain-route-receipt').first().waitFor();

    // Verify first-turn <pier-captain> XML envelope is stripped cleanly inside Captain's embedded thread
    await desktop.waitForFunction(
      () => {
        const convo = document.querySelector('[data-testid="captain-conversation"]');
        return Boolean(convo && convo.querySelector('[data-role="user"]'));
      },
      undefined,
      { timeout: 10_000 },
    );
    const envelopeCheck = await desktop.evaluate(() => {
      const convo = document.querySelector('[data-testid="captain-conversation"]');
      const text = convo?.textContent ?? '';
      return {
        hasRawOpenTag: text.includes('<pier-captain>'),
        hasRawCloseTag: text.includes('</pier-captain>'),
        hasRawProtocolBody: text.includes('captain_candidates'),
        hasCaptainPill: text.includes('Captain'),
      };
    });
    assert.equal(envelopeCheck.hasRawOpenTag, false, 'Raw <pier-captain> tag must be stripped');
    assert.equal(envelopeCheck.hasRawCloseTag, false, 'Raw </pier-captain> tag must be stripped');
    assert.equal(
      envelopeCheck.hasRawProtocolBody,
      false,
      'Raw Captain role pointer body must not leak into user bubble',
    );
    assert.equal(envelopeCheck.hasCaptainPill, true, 'Captain pill should render cleanly');

    // Verify Markdown rendered semantically (no raw ** or `)
    const markdownCheck = await desktop.evaluate(() => {
      const blocks = [...document.querySelectorAll('[data-testid="captain-pending-markdown"]')];
      const hasStrong = blocks.some((b) => b.querySelector('strong') !== null);
      const hasList = blocks.some((b) => b.querySelector('ul li') !== null);
      const hasCode = blocks.some((b) => b.querySelector('code') !== null);
      const hasRawBold = blocks.some((b) => (b.textContent ?? '').includes('**'));
      return { hasStrong, hasList, hasCode, hasRawBold };
    });
    assert.equal(markdownCheck.hasStrong, true, 'Pending card must render <strong>');
    assert.equal(markdownCheck.hasList, true, 'Pending card must render <ul><li>');
    assert.equal(markdownCheck.hasCode, true, 'Pending card must render <code>');
    assert.equal(markdownCheck.hasRawBold, false, 'Pending card must not show raw ** markers');

    await assertNoHorizontalOverflow(desktop, 'desktop-light');
    if (screenshotDir) {
      await desktop.screenshot({ path: join(screenshotDir, 'desktop-light.png') });
    }

    // --- 2. Desktop 1440x900 Dark ---
    await setPageTheme(desktop, 'dark');
    await assertNoHorizontalOverflow(desktop, 'desktop-dark');
    if (screenshotDir) {
      await desktop.screenshot({ path: join(screenshotDir, 'desktop-dark.png') });
    }
    await setPageTheme(desktop, 'light');

    // --- 3. Interactive: In-place preview (0 view switching) ---
    const firstPendingId = await desktop
      .getByTestId('captain-pending-card')
      .first()
      .getAttribute('data-item-id');
    assert.ok(firstPendingId);
    await desktop.getByTestId(`captain-preview-btn-${firstPendingId}`).click();
    await desktop.waitForTimeout(250);
    assert.equal(
      await desktop.getByTestId('captain-view-root').isVisible(),
      true,
      'Captain view must remain active during in-place session preview',
    );
    await desktop.keyboard.press('Escape');
    await desktop.waitForTimeout(150);

    // --- 4. Interactive: Resolve ambiguity choice via UI ---
    const gatewayOption = choicePayload.options.find((o) => o.matterId === mGateway)!;
    const captainTurnsBeforeChoice = adapter.sentForNative(capNativeId).length;
    await desktop.getByTestId(`captain-choice-option-${gatewayOption.optionId}`).click();
    await desktop.waitForFunction(
      () => document.querySelectorAll('[data-testid="captain-choice-card"]').length === 0,
      undefined,
      { timeout: 8_000 },
    );
    assert.equal(
      adapter.sentForNative(capNativeId).length,
      captainTurnsBeforeChoice,
      'Resolving choice must not send extra turns to Captain',
    );
    assert.ok(
      adapter.sentForNative(leadGateway.id).some((txt) => txt.includes('超时重试阈值')),
      'Target lead must receive routed intent after choice confirmation',
    );

    // --- 5. Interactive: Inline reply directly to matter lead (0 Captain turns) ---
    const capTurnsBeforeReply = adapter.sentForNative(capNativeId).length;
    await desktop.getByTestId(`captain-reply-toggle-${firstPendingId}`).click();
    await desktop
      .getByTestId(`captain-inline-reply-input-${firstPendingId}`)
      .fill('同意方案 A，直接预定 B-302');
    await desktop.getByTestId(`captain-inline-reply-send-${firstPendingId}`).click();
    await desktop.waitForFunction(
      (id) => !document.querySelector(`[data-testid="captain-pending-card"][data-item-id="${id}"]`),
      firstPendingId,
      { timeout: 8_000 },
    );
    assert.equal(
      adapter.sentForNative(capNativeId).length,
      capTurnsBeforeReply,
      'Inline reply must bypass Captain context completely',
    );

    await exerciseComposer(desktop, adapter, capNativeId, events, captain.sessionId);

    // --- 6. Switch to Running & Daily Log tabs ---
    await desktop.getByTestId('captain-tab-running').click();
    await desktop.getByTestId('captain-running-list').waitFor();
    await desktop.getByTestId('captain-tab-digest').click();
    await desktop.getByTestId('captain-digest-pane').waitFor();
    await desktop.getByTestId('captain-digest-refresh-btn').click();
    await desktop.getByTestId('captain-history-item').first().waitFor();

    // --- 7. Settings drawer: Two-tier matter exclusion + reload persistence ---
    await desktop.getByTestId('captain-settings-btn').click();
    await desktop.getByTestId('captain-settings-drawer').waitFor();
    await desktop.getByTestId(`captain-tier-muted-${mOps}`).click();
    await desktop.waitForFunction(
      (mid) =>
        document
          .querySelector(`[data-testid="captain-exclusion-row-${mid}"]`)
          ?.getAttribute('data-tier') === 'muted',
      mOps,
      { timeout: 8_000 },
    );
    await desktop.getByTestId('captain-settings-close').click();

    // Reload page and confirm captain + exclusion state persisted
    await desktop.reload();
    await desktop.locator('[data-workspace-view-tab="captain"]').click();
    await desktop.getByTestId('captain-conversation').waitFor();
    await desktop.getByTestId('captain-settings-btn').click();
    await desktop.getByTestId('captain-settings-drawer').waitFor();
    assert.equal(
      await desktop.getByTestId(`captain-exclusion-row-${mOps}`).getAttribute('data-tier'),
      'muted',
      'Matter exclusion tier must persist across full page reload',
    );
    await desktop.getByTestId('captain-settings-close').click();
    await desktop.evaluate(() => localStorage.setItem('ai-pier.editor-markdown', 'false'));
    await desktop.reload();
    await desktop.locator('[data-workspace-view-tab="captain"]').click();
    const plain = desktop.locator(
      '.pier-cap-session-embed textarea[data-testid="pier-embed-input"]',
    );
    await plain.pressSequentially('plain');
    assert.equal(await plain.inputValue(), 'plain');
    assert.equal(
      await desktop.locator('.pier-cap-session-embed .flow-user-words.is-markdown').count(),
      0,
    );
    await desktop.close();

    // Seed 1 fresh pending decision card for mobile Bottom Sheet inspection
    adapter.completeAssistantTurn(
      leadBilling.id,
      '对账批处理已完成灰度校验，请拍板：\n\n- **校验通过**：`12,480` 笔订单零差异\n- 是否按计划切换晚间定时任务？',
      'billing-decision-mobile',
    );
    await events.queueNative(billingSessionId, {
      type: 'turn.completed',
      turnId: 'billing-decision-mobile',
    });
    await events.publishNative();

    // --- 8. Mobile 390x844 Light & Dark + Bottom Sheet ---
    const mobile = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    mobile.setDefaultTimeout(10_000);
    bindErrors(mobile, 'mobile');

    await mobile.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const mobileTab = mobile.locator('[data-workspace-view-tab="captain"]').first();
    await mobileTab.waitFor();
    await mobileTab.click();

    await mobile.getByTestId('captain-view-root').waitFor();
    await mobile.getByTestId('captain-mobile-strip').waitFor();
    assert.equal(
      await mobile.getByTestId('captain-desktop-situation').isVisible(),
      false,
      'Desktop right pane must be hidden on 390px mobile',
    );
    await assertNoHorizontalOverflow(mobile, 'mobile-light-closed');

    await assertComposerLayout(mobile);
    const mobileEditor = mobile.locator('.pier-cap-session-embed .cm-content');
    await mobileEditor.pressSequentially('line');
    await mobileEditor.press('Enter');
    await mobileEditor.locator('.cm-line').nth(1).waitFor();
    if (screenshotDir)
      await mobile.screenshot({ path: join(screenshotDir, 'mobile-composer.png') });

    // Open Bottom Sheet
    await mobile.getByTestId('captain-mobile-strip').click();
    await mobile.getByTestId('captain-mobile-sheet').waitFor();
    await mobile
      .getByTestId('captain-mobile-sheet')
      .getByTestId('captain-pending-card')
      .first()
      .waitFor();
    await assertNoHorizontalOverflow(mobile, 'mobile-light-sheet');
    if (screenshotDir) {
      await mobile.screenshot({ path: join(screenshotDir, 'mobile-light.png') });
    }

    // Switch mobile to Dark and capture
    await setPageTheme(mobile, 'dark');
    await assertNoHorizontalOverflow(mobile, 'mobile-dark-sheet');
    if (screenshotDir) {
      await mobile.screenshot({ path: join(screenshotDir, 'mobile-dark.png') });
    }

    // Close Bottom Sheet
    await mobile.getByTestId('captain-mobile-sheet-close').click();
    await mobile.waitForFunction(
      () => document.querySelector('[data-testid="captain-mobile-sheet"]') === null,
      undefined,
      { timeout: 5_000 },
    );
    await assertComposerLayout(mobile);
    if (screenshotDir)
      await mobile.screenshot({ path: join(screenshotDir, 'mobile-composer-dark.png') });
    await mobile.setViewportSize({ width: 760, height: 740 });
    await assertComposerLayout(mobile);
    if (screenshotDir) await mobile.screenshot({ path: join(screenshotDir, 'tablet.png') });
    await mobile.setViewportSize({ width: 390, height: 444 });
    await mobile.getByTestId('pier-embed-image-input').setInputFiles({
      name: 'wide-name.png',
      mimeType: 'image/png',
      buffer: [...adapter.pictures.values()][0],
    });
    await mobile.getByTestId('pier-embed-image-strip').waitFor();
    await mobileEditor.press('Enter');
    await mobileEditor.press('Enter');
    await mobileEditor.pressSequentially('Review this image');
    if (screenshotDir) await mobile.screenshot({ path: join(screenshotDir, 'mobile-short.png') });
    await assertComposerLayout(mobile);
    await mobile.close();

    assert.deepEqual(errors, [], `Unexpected browser console/page errors:\n${errors.join('\n')}`);
  },
);

test(
  'plugin-captain Web E2E: graceful degradation banner when Matters plugin is absent',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-captain-web-nomatters-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const adapter = new CaptainWebAdapter();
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
    await page.locator('[data-workspace-view-tab="captain"]').click();
    await page.getByTestId('captain-view-root').waitFor();
    await page.getByTestId('captain-matters-degraded-banner').waitFor();
    await assertNoHorizontalOverflow(page, 'degraded-no-matters');
    assert.deepEqual(pageErrors, []);
    await page.close();
  },
);

async function assertComposerLayout(page: Page) {
  const stage = page.getByTestId('captain-conversation');
  const gallery = stage.getByTestId('turn-images').last();
  await gallery.scrollIntoViewIfNeeded();
  await gallery.locator('img[data-image-source="native"]').waitFor();
  const send = stage.getByTestId('pier-embed-send-btn');
  assert.ok(
    await send.evaluate((el) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }),
    'Send button must remain reachable above navigation',
  );
  for (const role of ['user', 'assistant']) {
    const message = stage
      .locator(`[data-role="${role}"]`)
      .filter({ hasText: 'TableHeader' })
      .last();
    await message.locator('details.markdown-details summary').waitFor({ state: 'attached' });
    assert.equal(await message.locator('script, [onclick]').count(), 0);
    for (const selector of ['strong', 'blockquote', 'ul li', 'pre code']) {
      assert.ok(await message.locator(selector).count(), `${role} ${selector}`);
    }
    const table = message.locator('.markdown-table-wrap');
    assert.ok(
      await table.evaluate(
        (el) => el.scrollWidth > el.clientWidth && getComputedStyle(el).overflowX === 'auto',
      ),
    );
  }
  for (const selector of ['.dlg-embed-body', '.pier-embed-composer-rich']) {
    assert.ok(
      await stage.locator(selector).evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      selector,
    );
  }
}

async function exerciseComposer(
  page: Page,
  adapter: CaptainWebAdapter,
  nativeId: string,
  events: EventStore,
  sessionId: string,
) {
  const stage = page.getByTestId('captain-conversation');
  const editor = stage.locator('.cm-content[data-testid="pier-embed-input"]');
  const send = stage.getByTestId('pier-embed-send-btn');
  const strip = stage.getByTestId('pier-embed-image-strip');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC',
    'base64',
  );
  const file = { name: 'upload.png', mimeType: 'image/png', buffer: png };
  const input = stage.getByTestId('pier-embed-image-input');
  const transfer = async (kind: 'paste' | 'drop', text = '') => {
    await editor.evaluate(
      (el, { kind, data, text }) => {
        const transfer = new DataTransfer();
        if (text) transfer.setData('text/plain', text);
        else
          transfer.items.add(
            new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], kind + '.png', {
              type: 'image/png',
            }),
          );
        const options = { bubbles: true, cancelable: true };
        el.dispatchEvent(
          kind === 'paste'
            ? new ClipboardEvent(kind, { ...options, clipboardData: transfer })
            : new DragEvent(kind, { ...options, dataTransfer: transfer }),
        );
      },
      { kind, data: png.toString('base64'), text },
    );
  };
  await editor.waitFor();
  assert.equal(await send.isDisabled(), true);
  const initialHeight = (await editor.boundingBox())!.height;
  await editor.pressSequentially('Title');
  await editor.press('Control+a');
  await editor.press('Control+b');
  await editor.press('End');
  await editor.press('Shift+Enter');
  const columns = Array(12).fill('TableHeader');
  const body = [
    '',
    columns.join(' | '),
    columns.map(() => '---').join(' | '),
    columns.join(' | '),
    '',
    '> quote',
    '',
    '- list',
    '',
    '```js',
    'const k = 1;',
    '```',
    '',
    '<details><summary>more</summary>',
    '',
    'safe',
    '',
    '</details>',
    '',
    '<b onclick="evil()">unsafe</b>',
  ].join('\n');
  await transfer('paste', body);
  assert.ok((await editor.boundingBox())!.height > initialHeight);
  await editor.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true });
  assert.equal(adapter.sentForNative(nativeId).at(-1)?.includes('Title'), false);

  await input.setInputFiles({ ...file, buffer: Buffer.from('not a png') });
  await strip.waitFor();
  const rejected = page.waitForResponse((r) => r.url().endsWith('/messages') && r.status() === 400);
  await send.click();
  await rejected;
  await stage.getByRole('alert').waitFor();
  assert.equal(await editorRawValue(editor), '**Title**\n' + body);
  await strip.locator('.pier-image-thumb-rm').click();
  const picker = page.waitForEvent('filechooser');
  await stage.getByTestId('pier-embed-image-btn').click();
  await (await picker).setFiles(file);
  await strip.getByAltText('upload.png').waitFor();
  await transfer('paste');
  await strip.getByAltText('paste.png').waitFor();
  await transfer('drop');
  await strip.getByAltText('drop.png').waitFor();
  await strip.locator('.pier-image-thumb-preview').first().click();
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  for (const [files, warning] of [
    [[file, file], /4 (张|images)/],
    [[{ ...file, mimeType: 'text/plain', name: 'bad.txt' }], /PNG/],
    [[{ ...file, buffer: Buffer.alloc(4 * 1024 * 1024 + 1) }], /4 MiB/],
  ] as const) {
    await input.setInputFiles([...files]);
    await stage.getByRole('alert').filter({ hasText: warning }).waitFor();
    assert.equal(await strip.locator('img').count(), 3);
  }
  await strip.locator('.pier-image-thumb-rm').first().click();
  await strip.locator('.pier-image-thumb-rm').last().click();
  await strip.getByAltText('paste.png').waitFor();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    '**/api/sessions/*/messages',
    async (route) => {
      await hold;
      await route.continue();
    },
    { times: 1 },
  );
  await editor.press('Control+Enter');
  try {
    await stage.locator('[data-testid="pier-embed-input"][aria-disabled="true"]').waitFor();
    assert.equal(await send.isDisabled(), true);
    assert.equal(await strip.locator('.pier-image-thumb-rm').isDisabled(), true);
  } finally {
    release();
  }
  await strip.waitFor({ state: 'detached' });
  assert.equal(adapter.sentForNative(nativeId).at(-1), '**Title**\n' + body);
  assert.deepEqual([...adapter.pictures.values()], [png]);
  const session = adapter.sessions.get(nativeId)!;
  const turn = session.turns.at(-1)!;
  await stage.getByTestId('pier-embed-delivery-queue').click();
  const reply = '**Streaming**\n' + body;
  events.nativeText(
    { id: sessionId, agent: 'codex', cwd: session.cwd },
    {
      turnId: turn.id,
      itemId: 'answer',
      observerId: 'test',
      fromStart: true,
      text: reply,
    },
  );
  await stage.locator('[data-role="assistant"] strong').filter({ hasText: 'Streaming' }).waitFor();
  await assertComposerLayout(page);
  await input.setInputFiles(file);
  await strip.waitFor();
  const queued = page.waitForRequest(
    (req) => req.url().endsWith('/messages') && req.method() === 'POST',
  );
  await send.click();
  assert.deepEqual((await queued).postDataJSON().delivery, { mode: 'queue', turnId: turn.id });
  await strip.waitFor({ state: 'detached' });
  turn.status = 'completed';
  session.messages.splice(session.messages.findLastIndex((m) => m.turnId === turn.id) + 1, 0, {
    id: 'answer',
    sourceMessageId: 'answer',
    role: 'assistant',
    text: reply,
    turnId: turn.id,
  });
  events.queueNative(sessionId, { type: 'turn.completed', turnId: turn.id });
  events.publishNative();
  assert.equal(adapter.sentForNative(nativeId).at(-1), '');
  await stage.getByTestId('turn-images').nth(1).waitFor();
}

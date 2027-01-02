import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { editorValue } from './fixtures/editor.ts';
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
  pendingQuestions?: Array<{
    key: string;
    turnId: string;
    blocking: boolean;
    skip: 'none';
    questions: Array<{
      id: string;
      title: string;
      allowCustom: boolean;
      options: Array<{ label: string; value: string; description?: string }>;
    }>;
  }>;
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
      pendingQuestions: s.pendingQuestions ?? [],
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
    s.pendingQuestions = [];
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
  'plugin-captain Web E2E (v2): onboarding, 1440px desktop & 390px mobile light/dark, choice resolution, in-place preview, inline reply via native Composer, two-tier exclusions & reload persistence',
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

    // --- 1. Desktop 1440x900 Light: Onboarding -> Start Captain v2 ---
    const desktop = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    desktop.setDefaultTimeout(12_000);
    bindErrors(desktop, 'desktop');

    await desktop.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const captainTab = desktop.locator('[data-workspace-view-tab="captain"]').first();
    await captainTab.waitFor();
    await captainTab.click();

    await desktop.getByTestId('captain-view-root').waitFor();
    await desktop.getByTestId('captain-onboarding').waitFor();
    await assertNoHorizontalOverflow(desktop, 'desktop-onboarding');

    // Single-click start captain from onboarding (capture idempotent requestId for MCP minting)
    const [startReq] = await Promise.all([
      desktop.waitForRequest(
        (req) =>
          req.url().includes('/api/plugins/captain/captains/start') && req.method() === 'POST',
      ),
      desktop.getByTestId('captain-start-btn').click(),
    ]);
    const startReqBody = startReq.postDataJSON() as { requestId?: string };
    assert.ok(startReqBody.requestId, 'Onboarding must send idempotent requestId');

    // Verify Captain v2 full-width native <SessionThreadPane /> portal + composer dock (no v1 65/35 right sidebar)
    const portalRoot = desktop.getByTestId('host-session-portal');
    await portalRoot.waitFor({ state: 'visible' });
    await portalRoot.getByTestId('captain-composer-dock').waitFor({ state: 'visible' });
    assert.equal(await desktop.locator('[data-testid="captain-desktop-situation"]').count(), 0);
    assert.equal(await desktop.locator('.pier-cap-grid').count(), 0);
    assert.equal(await desktop.getByTestId('captain-switcher').count(), 0);

    const portalBox = await portalRoot.boundingBox();
    assert.ok(
      portalBox && portalBox.width >= 1150,
      `Captain v2 native portal must occupy full desktop width, got ${portalBox?.width}`,
    );

    // Fetch captain record & mint real restricted MCP credential to simulate routing + ambiguity choice
    const capRes = await server.inject({
      method: 'GET',
      url: '/api/plugins/captain/captains',
      headers,
    });
    const captain = (
      capRes.json() as { captains: Array<{ id: string; name: string; sessionId: string }> }
    ).captains[0]!;
    assert.ok(captain.sessionId, 'Captain session must be persisted');
    const captainHeaderText = await portalRoot.locator('.thread-head').innerText();
    assert.ok(
      captainHeaderText.includes(captain.name),
      `Captain hosted session header must render captain name (${captain.name}), got: ${captainHeaderText}`,
    );
    assert.ok(
      !/initialize\s+pier-capta/i.test(captainHeaderText),
      `Captain hosted session header must not leak raw init prompt, got: ${captainHeaderText}`,
    );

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

    // Temporarily mark leadOps busy so captain_route queues and we verify authoritative plugin sender metadata + UI badge.
    const prevOpsActivity = leadOps.activityState;
    leadOps.activityState = 'running';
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
    const opsQueueRes = await server.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(opsSessionId)}/queue`,
      headers,
    });
    assert.equal(opsQueueRes.statusCode, 200, opsQueueRes.body);
    const opsQueueItems = (
      opsQueueRes.json() as {
        items: Array<{
          text: string;
          sender?: { kind: string; label?: string; pluginId?: string };
        }>;
      }
    ).items;
    assert.ok(
      opsQueueItems.some(
        (item) =>
          item.text.includes('可用会议室') &&
          item.sender?.kind === 'plugin' &&
          item.sender?.pluginId === 'captain' &&
          item.sender?.label === 'Captain',
      ),
      `dispatch_existing route queued on busy matter lead must carry plugin sender metadata, got: ${JSON.stringify(opsQueueItems)}`,
    );

    // Preview opsSessionId briefly in browser to verify SessionQueueBar renders localized plugin name ("船长") instead of generic "插件"
    const queueCheckPage = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
    });
    queueCheckPage.setDefaultTimeout(12_000);
    await queueCheckPage.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await queueCheckPage.locator('[data-workspace-view-tab="captain"]').first().waitFor();
    await queueCheckPage
      .getByTestId('session-row')
      .filter({ hasText: leadOps.title })
      .first()
      .click();
    const queueBar = queueCheckPage.getByTestId('reply-queue');
    await queueBar.waitFor({ state: 'visible' });
    await queueBar.locator('summary').click();
    const senderBadgeText = await queueBar.getByTestId('queue-sender-badge').first().innerText();
    assert.ok(
      senderBadgeText.includes('船长') && !senderBadgeText.includes('插件'),
      `SessionQueueBar must resolve pluginId="captain" to localized "船长" instead of bare "插件", got: ${senderBadgeText}`,
    );
    await queueCheckPage.close();
    leadOps.activityState = prevOpsActivity;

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

    // Trigger 2 real L0 waiting-input decision items via EventStore
    adapter.completeAssistantTurn(
      leadOps.id,
      '今天下午 **14:00 - 17:00** 可用会议室已查齐，请拍板：\n\n- **方案 A（推荐）**：B-302 四人小会议室\n- **方案 B**：F18-04 + F19-02 拼接',
      'ops-decision-1',
    );
    leadOps.activityState = 'waiting-input';
    leadOps.pendingQuestions = [
      {
        key: 'q-ops-decision-1',
        turnId: 'ops-decision-1',
        blocking: true,
        skip: 'none',
        questions: [
          {
            id: 'q1',
            title: '今天下午 14:00 - 17:00 可用会议室已查齐，请拍板',
            allowCustom: false,
            options: [
              { label: '方案 A：B-302 四人小会议室', value: 'opt-a' },
              { label: '方案 B：F18-04 + F19-02 拼接', value: 'opt-b' },
            ],
          },
        ],
      },
    ];
    await events.queueNative(opsSessionId, {
      type: 'turn.completed',
      turnId: 'ops-decision-1',
      activity: { state: 'waiting-input' },
    });
    await events.publishNative();

    adapter.completeAssistantTurn(
      leadGateway.id,
      '熔断阈值调整已完成回归与压测，请确认是否立即提交发布：\n\n- 方案 A（推荐）：立即合入并发布\n- 方案 B：延后至明日窗口',
      'gateway-decision-1',
    );
    leadGateway.activityState = 'waiting-input';
    leadGateway.pendingQuestions = [
      {
        key: 'q-gateway-decision-1',
        turnId: 'gateway-decision-1',
        blocking: true,
        skip: 'none',
        questions: [
          {
            id: 'q1',
            title: '熔断阈值调整已完成回归与压测，请确认是否立即提交发布',
            allowCustom: false,
            options: [
              { label: '方案 A：立即合入并发布', value: 'opt-a' },
              { label: '方案 B：延后至明日窗口', value: 'opt-b' },
            ],
          },
        ],
      },
    ];
    await events.queueNative(gatewaySessionId, {
      type: 'turn.completed',
      turnId: 'gateway-decision-1',
      activity: { state: 'waiting-input' },
    });
    await events.publishNative();

    // Verify server inbox received both decision items before asserting browser SSE delivery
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

    // Wait for real SSE to deliver both decisions into the v2 dock + the ambiguity choice card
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
    await portalRoot.getByTestId('captain-choice-card').waitFor({ state: 'visible' });

    // Verify first-turn <pier-captain> XML envelope is stripped cleanly inside Captain's native thread
    const transcript = portalRoot.getByTestId('transcript');
    await transcript.waitFor({ state: 'visible' });
    const envelopeCheck = await transcript.evaluate((node) => {
      const text = node.textContent ?? '';
      return {
        hasRawOpenTag: text.includes('<pier-captain>'),
        hasRawCloseTag: text.includes('</pier-captain>'),
        hasRawProtocolBody: text.includes('captain_candidates'),
      };
    });
    assert.equal(envelopeCheck.hasRawOpenTag, false, 'Raw <pier-captain> tag must be stripped');
    assert.equal(envelopeCheck.hasRawCloseTag, false, 'Raw </pier-captain> tag must be stripped');
    assert.equal(
      envelopeCheck.hasRawProtocolBody,
      false,
      'Raw Captain role pointer body must not leak into native transcript',
    );

    // Verify structured decision options & recommended tag + pagination
    await decPanel.getByTestId('captain-recommended-tag').first().waitFor({ state: 'visible' });
    await decPanel.getByTestId('captain-decision-next').click();
    assert.equal(await decPanel.getByTestId('captain-decision-pager-text').textContent(), '2 / 2');
    await decPanel.getByTestId('captain-decision-prev').click();
    assert.equal(await decPanel.getByTestId('captain-decision-pager-text').textContent(), '1 / 2');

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

    // --- 3. Interactive: In-place preview drawer (0 view switching) ---
    await decPanel.getByTestId('captain-decision-preview').click();
    await desktop.locator('.pier-side-pane').waitFor({ state: 'visible' });
    assert.equal(
      await desktop.getByTestId('captain-view-root').isVisible(),
      true,
      'Captain view must remain active during in-place session preview',
    );
    await desktop.getByTestId('side-pane-close').click();
    await desktop.locator('.pier-side-pane').waitFor({ state: 'hidden' });

    // --- 4. Interactive: Resolve ambiguity choice via UI (0 Captain turns) ---
    const gatewayOption = choicePayload.options.find((o) => o.matterId === mGateway)!;
    const captainTurnsBeforeChoice = adapter.sentForNative(capNativeId).length;
    await portalRoot.getByTestId(`captain-choice-option-${gatewayOption.optionId}`).click();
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

    // --- 5. Interactive: One-click decision option (0 Captain turns) + inline reply via native Composer RouteChip ---
    const firstCardSource =
      (await decPanel.getByTestId('captain-decision-source').textContent()) ?? '';
    if (!firstCardSource.includes('日常事务')) {
      await decPanel.getByTestId('captain-decision-next').click();
    }
    const capTurnsBeforeOption = adapter.sentForNative(capNativeId).length;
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
      capTurnsBeforeOption,
      'One-click option decision must bypass Captain context completely',
    );

    const capTurnsBeforeReply = adapter.sentForNative(capNativeId).length;
    await decPanel.getByTestId('captain-reply-via-composer').click();
    await portalRoot.getByTestId('captain-route-chip').waitFor({ state: 'visible' });
    const replyInput = portalRoot.getByTestId('reply-input');
    await replyInput.fill('同意方案 A，按既定窗口执行');
    await portalRoot.getByTestId('send').click();
    await desktop.waitForFunction(
      () =>
        document.querySelector('[data-testid="captain-route-chip"]') === null &&
        document
          .querySelector('[data-testid="captain-capsule-decisions"]')
          ?.getAttribute('data-count') === '0',
      undefined,
      { timeout: 8_000 },
    );
    assert.equal(await editorValue(replyInput), '', 'Composer draft must clear after inline reply');
    assert.equal(
      adapter.sentForNative(capNativeId).length,
      capTurnsBeforeReply,
      'Inline reply via RouteChip must bypass Captain context completely',
    );
    assert.ok(
      adapter
        .sentForNative(leadGateway.id)
        .some((txt) => txt.includes('同意方案 A，按既定窗口执行')),
      'Inline reply must arrive directly at target matter lead session',
    );

    // --- 5b. Native Captain v2 Composer: Markdown + image attachment delivery ---
    await exerciseNativeCaptainComposer(desktop, portalRoot, adapter, capNativeId);

    // --- 6. Simplified 2-capsule dock (no Running capsule) & Digest (Daily Log) tray ---
    assert.equal(
      await portalRoot.getByTestId('captain-capsule-running').count(),
      0,
      'Running capsule must be removed from Captain bottom dock',
    );
    assert.equal(
      await portalRoot
        .locator('[data-testid="captain-capsule-row"] button.pier-cap-capsule')
        .count(),
      2,
      'Captain bottom dock must render exactly 2 capsules (Needs Me + Daily Log)',
    );

    adapter.completeAssistantTurn(
      leadBilling.id,
      '对账批处理灰度校验完成，全部 48/48 单测通过，改动已提交。',
      'billing-routine-digest-1',
    );
    await events.queueNative(billingSessionId, {
      type: 'turn.completed',
      turnId: 'billing-routine-digest-1',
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
      await portalRoot.getByTestId('captain-capsule-decisions').getAttribute('data-count'),
      '0',
      'Routine progress report must archive into Digest without creating a pending decision',
    );
    await portalRoot.getByTestId('captain-capsule-digest').click();
    await portalRoot.getByTestId('captain-digest-panel').waitFor({ state: 'visible' });
    await portalRoot.getByTestId('captain-digest-entry').first().waitFor({ state: 'visible' });
    await portalRoot.getByTestId('captain-digest-collapse').click();

    // --- 7. Policy Drawer: Two-tier matter exclusions (muted + isolated), self-handover & reload persistence ---
    await portalRoot.getByTestId('captain-policy-btn').click();
    const policyDrawer = desktop.getByTestId('captain-policy-drawer');
    await policyDrawer.waitFor({ state: 'visible' });
    await policyDrawer.getByTestId(`captain-tier-muted-${mOps}`).click();
    await desktop.waitForFunction(
      (mid) =>
        document
          .querySelector(`[data-testid="captain-exclusion-row-${mid}"]`)
          ?.getAttribute('data-tier') === 'muted',
      mOps,
      { timeout: 8_000 },
    );
    await policyDrawer.getByTestId(`captain-tier-isolated-${mBilling}`).click();
    await desktop.waitForFunction(
      (mid) =>
        document
          .querySelector(`[data-testid="captain-exclusion-row-${mid}"]`)
          ?.getAttribute('data-tier') === 'isolated',
      mBilling,
      { timeout: 8_000 },
    );

    // Trigger Captain self-handover (Gen 1 -> Gen 2) from PolicyDrawer with two-step confirm
    const sessionBeforeHandover = await desktop
      .getByTestId('captain-session-stage')
      .getAttribute('data-captain-session-id');
    await policyDrawer.getByTestId('captain-handover-section').waitFor({ state: 'visible' });
    assert.match(
      (await policyDrawer.getByTestId('captain-handover-gen-badge').textContent()) ?? '',
      /Gen 1/,
    );
    await policyDrawer.getByTestId('captain-handover-trigger-btn').click();
    await policyDrawer.getByTestId('captain-handover-confirm-box').waitFor({ state: 'visible' });
    await policyDrawer.getByTestId('captain-handover-summary-input').fill('Web 端一键换代瘦身');
    await policyDrawer.getByTestId('captain-handover-confirm-btn').click();
    await desktop.waitForFunction(
      (prevId) => {
        const cur = document
          .querySelector('[data-testid="captain-session-stage"]')
          ?.getAttribute('data-captain-session-id');
        return Boolean(cur && cur !== prevId);
      },
      sessionBeforeHandover,
      { timeout: 10_000 },
    );
    assert.match(
      (await policyDrawer.getByTestId('captain-handover-gen-badge').textContent()) ?? '',
      /Gen 2/,
      'Handover badge must reflect Gen 2 immediately after self-handover',
    );
    await policyDrawer.getByTestId('captain-policy-drawer-close').click();

    // Reload page and confirm Captain + BOTH exclusion tiers persisted
    await desktop.reload();
    await desktop.locator('[data-workspace-view-tab="captain"]').first().click();
    await desktop.getByTestId('host-session-portal').waitFor({ state: 'visible' });
    await desktop.getByTestId('host-session-portal').getByTestId('captain-policy-btn').click();
    await desktop.getByTestId('captain-policy-drawer').waitFor({ state: 'visible' });
    assert.equal(
      await desktop.getByTestId(`captain-exclusion-row-${mOps}`).getAttribute('data-tier'),
      'muted',
      'Muted exclusion tier must persist across full page reload',
    );
    assert.equal(
      await desktop.getByTestId(`captain-exclusion-row-${mBilling}`).getAttribute('data-tier'),
      'isolated',
      'Isolated exclusion tier must persist across full page reload',
    );
    await desktop.getByTestId('captain-policy-drawer-close').click();

    // Verify workspace Markdown preference toggle applies to Captain v2 native Composer
    await desktop.evaluate(() => localStorage.setItem('ai-pier.editor-markdown', 'false'));
    await desktop.reload();
    await desktop.locator('[data-workspace-view-tab="captain"]').first().click();
    const plainPortal = desktop.getByTestId('host-session-portal');
    await plainPortal.waitFor({ state: 'visible' });
    const plainInput = plainPortal.locator('textarea[data-testid="reply-input"]');
    await plainInput.waitFor({ state: 'visible' });
    await plainInput.fill('plain-mode-check');
    assert.equal(await plainInput.inputValue(), 'plain-mode-check');
    assert.equal(await plainPortal.locator('.flow-user-words.is-markdown').count(), 0);
    await plainInput.fill('');
    await desktop.close();

    // Verify isolated matter does NOT produce pending decisions, while non-excluded matter does for mobile
    adapter.completeAssistantTurn(
      leadBilling.id,
      '隔离事项测试：请拍板是否立即切换批处理任务？\n- 方案 A：切换\n- 方案 B：延后',
      'billing-isolated-should-not-surface',
    );
    leadBilling.activityState = 'waiting-input';
    leadBilling.pendingQuestions = [
      {
        key: 'q-billing-isolated',
        turnId: 'billing-isolated-should-not-surface',
        blocking: true,
        skip: 'none',
        questions: [
          {
            id: 'q1',
            title: '对账链路是否切新版本？',
            allowCustom: false,
            options: [
              { label: '方案 A', value: 'opt-a' },
              { label: '方案 B', value: 'opt-b' },
            ],
          },
        ],
      },
    ];
    await events.queueNative(billingSessionId, {
      type: 'turn.completed',
      turnId: 'billing-isolated-should-not-surface',
      activity: { state: 'waiting-input' },
    });
    await events.publishNative();

    adapter.completeAssistantTurn(
      leadGateway.id,
      '灰度限流校验已完成，请拍板是否按计划开启全量保护：\n\n- **方案 A（推荐）**：今晚 22:00 开启全量保护\n- **方案 B**：延长灰度观察 24 小时',
      'gateway-decision-mobile',
    );
    leadGateway.activityState = 'waiting-input';
    leadGateway.pendingQuestions = [
      {
        key: 'q-gateway-mobile',
        turnId: 'gateway-decision-mobile',
        blocking: true,
        skip: 'none',
        questions: [
          {
            id: 'q1',
            title: '灰度限流校验已完成，请拍板是否按计划开启全量保护',
            allowCustom: false,
            options: [
              { label: '方案 A：今晚 22:00 开启全量保护', value: 'opt-a' },
              { label: '方案 B：延长灰度观察 24 小时', value: 'opt-b' },
            ],
          },
        ],
      },
    ];
    await events.queueNative(gatewaySessionId, {
      type: 'turn.completed',
      turnId: 'gateway-decision-mobile',
      activity: { state: 'waiting-input' },
    });
    await events.publishNative();

    // --- 8. Mobile 390x844 Light & Dark (v2 dock + native Composer, zero right pane, zero overflow) ---
    const mobile = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    mobile.setDefaultTimeout(12_000);
    bindErrors(mobile, 'mobile');

    await mobile.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const mobileTab = mobile.locator('[data-workspace-view-tab="captain"]').first();
    await mobileTab.waitFor();
    await mobileTab.click();

    await mobile.getByTestId('captain-view-root').waitFor();
    const mobilePortal = mobile.getByTestId('host-session-portal');
    await mobilePortal.waitFor({ state: 'visible' });
    await mobilePortal.getByTestId('captain-composer-dock').waitFor({ state: 'visible' });
    await mobilePortal.getByTestId('captain-decision-panel').waitFor({ state: 'visible' });
    assert.equal(
      await mobilePortal.getByTestId('captain-capsule-decisions').getAttribute('data-count'),
      '1',
      'Only the non-excluded matter decision should surface on mobile (isolated matter suppressed)',
    );
    assert.equal(
      await mobile.locator('[data-testid="captain-desktop-situation"]').count(),
      0,
      'v1 desktop right pane must not exist on mobile',
    );

    // Native Composer remains reachable within 844px viewport even with decision panel open
    const mobileComposerBox = await mobilePortal.getByTestId('reply-input').boundingBox();
    assert.ok(
      mobileComposerBox && mobileComposerBox.y + mobileComposerBox.height <= 844,
      `Composer must stay inside 844px mobile viewport, got bottom=${mobileComposerBox ? mobileComposerBox.y + mobileComposerBox.height : 'null'}`,
    );
    await assertNoHorizontalOverflow(mobile, 'mobile-light');
    if (screenshotDir) {
      await mobile.screenshot({ path: join(screenshotDir, 'mobile-light.png') });
    }

    // Switch mobile to Dark and verify zero overflow
    await setPageTheme(mobile, 'dark');
    await assertNoHorizontalOverflow(mobile, 'mobile-dark');
    if (screenshotDir) {
      await mobile.screenshot({ path: join(screenshotDir, 'mobile-dark.png') });
    }

    // Collapse & re-expand decision dock panel on mobile
    await mobilePortal.getByTestId('captain-decision-collapse').click();
    await mobilePortal.getByTestId('captain-decision-panel').waitFor({ state: 'detached' });
    await mobilePortal.getByTestId('captain-capsule-decisions').click();
    await mobilePortal.getByTestId('captain-decision-panel').waitFor({ state: 'visible' });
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
    await page.locator('[data-workspace-view-tab="captain"]').first().click();
    await page.getByTestId('captain-view-root').waitFor();
    await page.getByTestId('captain-matters-degraded-banner').waitFor();
    await assertNoHorizontalOverflow(page, 'degraded-no-matters');
    assert.deepEqual(pageErrors, []);
    await page.close();
  },
);

async function exerciseNativeCaptainComposer(
  page: Page,
  portalRoot: ReturnType<Page['getByTestId']>,
  adapter: CaptainWebAdapter,
  nativeId: string,
) {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC',
    'base64',
  );
  const editor = portalRoot.getByTestId('reply-input');
  const send = portalRoot.getByTestId('send');
  const fileInput = portalRoot.locator('input[type="file"]');

  await editor.waitFor({ state: 'visible' });
  await fileInput.setInputFiles({ name: 'captain-upload.png', mimeType: 'image/png', buffer: png });
  await portalRoot.locator('.draft-photos img[alt="captain-upload.png"]').waitFor();

  const text = '**Captain Image**\n\n<details><summary>more</summary>\n\nsafe\n\n</details>';
  await editor.fill(text);
  const sentReq = page.waitForResponse(
    (res) => res.url().endsWith('/messages') && res.request().method() === 'POST',
  );
  await send.click();
  const res = await sentReq;
  assert.equal(res.status(), 200);
  await portalRoot.locator('.draft-photos').waitFor({ state: 'detached' });
  assert.equal(adapter.sentForNative(nativeId).at(-1), text);
  assert.deepEqual([...adapter.pictures.values()], [png]);

  // Mark the simulated turn completed so subsequent steps run on an idle Captain session
  const session = adapter.sessions.get(nativeId)!;
  const turn = session.turns.at(-1)!;
  turn.status = 'completed';
  session.activityState = 'idle';

  const gallery = portalRoot.getByTestId('turn-images').last();
  await gallery.locator('img[data-image-source="native"]').waitFor();
  const userMsg = portalRoot
    .locator('[data-role="user"]')
    .filter({ hasText: 'Captain Image' })
    .last();
  await userMsg.locator('details.markdown-details summary').waitFor({ state: 'attached' });
  assert.equal(await userMsg.locator('script, [onclick]').count(), 0);
}

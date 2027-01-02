import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Locator, type Page } from 'playwright';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { createCaptainPlugin } from '../plugins/captain/src/index.ts';
import { TriageTestAdapter, V2_TEST_SOURCE } from '../plugins/captain/tests/helpers.ts';

async function setTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((next) => {
    document.documentElement.dataset.theme = next;
    localStorage.setItem('pier.theme', next);
    localStorage.setItem('ai-pier.theme', next);
    for (const el of document.querySelectorAll<HTMLElement>('[data-theme]')) {
      el.dataset.theme = next;
    }
  }, theme);
  await page.waitForTimeout(120);
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(overflow <= 1, `[${label}] horizontal overflow detected: ${overflow}px`);
}

async function editorFill(input: Locator, text: string): Promise<void> {
  const isEditable = await input.evaluate((el) => (el as HTMLElement).isContentEditable);
  await input.click();
  if (isEditable) {
    await input.evaluate((el, value) => {
      const target = el as HTMLElement;
      target.focus();
      target.textContent = value;
      target.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }));
    }, text);
  } else {
    await input.fill(text);
  }
}

async function captureIfRequested(
  page: Page,
  dir: string | undefined,
  name: string,
): Promise<void> {
  if (!dir) return;
  await page.screenshot({ path: join(dir, name) });
}

test(
  'Captain v0.16.60 E2E: 2-capsule dock, self-inbox dedupe, scrollToMessage highlight, clickable XSS-safe links, silent dismiss/reply routing & passive card regression (desktop + 390px × light/dark)',
  { timeout: 120_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-captain-self-e2e-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const screenshotDir = process.env.PIER_SCREENSHOT_DIR?.trim() || undefined;
    if (screenshotDir) {
      await mkdir(screenshotDir, { recursive: true });
    }

    const adapter = new TriageTestAdapter();
    const matterLead = adapter.addSession('支付网关事项主控', dir);
    const journal = new SendJournal(dir);
    const events = new EventStore(dir);

    const server = buildServer({
      journal,
      events,
      service: new PierService([{ adapter, source: V2_TEST_SOURCE }], () => true),
      webRoot: resolve('apps/web/dist'),
      plugins: [createMattersPlugin(), createCaptainPlugin()],
    });
    t.after(() => server.close());

    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const headers = {
      authorization: `Bearer ${journal.token}`,
      'content-type': 'application/json',
    };

    const sessions = (
      (await (await fetch(`${base}/api/sessions`, { headers })).json()) as {
        sessions: Array<{ id: string; nativeId: string }>;
      }
    ).sessions;
    const leadPubId = sessions.find((s) => s.nativeId === matterLead.id)!.id;

    const matterRes = await fetch(`${base}/api/matters/bootstrap`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: '支付网关灰度',
        summary: '验证被动采集决策卡回归',
        coordinatorSessionId: leadPubId,
      }),
    });
    assert.equal(matterRes.status, 200);

    // Start Captain instance
    const startCapRes = await fetch(`${base}/api/plugins/captain/captains/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'cap-e2e-self',
        name: '航线船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      }),
    });
    assert.equal(startCapRes.status, 200);
    const { sessionId: captainPubId } = (await startCapRes.json()) as { sessionId: string };
    const captainNativeId = captainPubId.slice(V2_TEST_SOURCE.length + 1);
    const capSession = adapter.sessions.get(captainNativeId)!;

    // Seed a scrollable Captain conversation with an early anchored morning brief message far above bottom
    const anchorMsgId = 'msg-morning-brief-0620';
    const anchorTurnId = 'turn-morning-brief-0620';
    capSession.messages.push({
      id: anchorMsgId,
      role: 'assistant',
      text: '【06:20 晨报锚点】今日共有 2 项关键待办：1. 审核发布单；2. 查阅项目周报。',
      turnId: anchorTurnId,
    });
    capSession.turns.push({ id: anchorTurnId, status: 'completed' });
    for (let i = 1; i <= 18; i += 1) {
      const tid = `turn-filler-${i}`;
      capSession.messages.push(
        { id: `u-fill-${i}`, role: 'user', text: `日常对话第 ${i} 轮询问`, turnId: tid },
        {
          id: `a-fill-${i}`,
          role: 'assistant',
          text: `日常回复第 ${i} 轮：已记录进展并同步到今日航志，这里包含足够多行文本用于确保对话视口可滚动定位到历史锚点消息。\n详情段落 ${i}-A：一切运行正常。\n详情段落 ${i}-B：无异常告警。`,
          turnId: tid,
        },
      );
      capSession.turns.push({ id: tid, status: 'completed' });
    }
    capSession.updatedAt = new Date().toISOString();

    // Create self-inbox card #1 with dedupeKey, then idempotently update it (must stay 1 card!)
    const postSelfCard = (body: Record<string, unknown>) =>
      fetch(`${base}/api/plugins/captain/inbox`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });

    const c1 = await postSelfCard({
      question: '初版晨报：请查阅 [旧文档](https://example.org/old)',
      dedupeKey: 'e2e-morning-brief',
      sourceMessageId: anchorMsgId,
      sourceTurnId: anchorTurnId,
      severity: 'decision',
    });
    assert.equal(c1.status, 200);

    const c1Update = await postSelfCard({
      question:
        '【晨报待办】请确认 [交付文档](https://example.org/docs/doc-1) 与裸链 https://example.org/report/daily ，忽略 [XSS攻击](javascript:alert(1))',
      whyNeedsUser:
        '需你拍板是否进入灰度；忽略恶意链接 [dataXSS](data:text/html,<script>alert(1)</script>) 和裸 javascript:alert(2)',
      evidence: [
        '验收详情：[灰度验收单](https://example.org/docs/check-9)',
        '巡检看板：https://example.org/ops/monitor',
        '恶意测试：[evil](vbscript:msgbox(1))',
      ],
      severity: 'urgent',
      options: [
        { id: 'silent-ack', label: '已阅关闭（不打扰船长）', action: 'dismiss' },
        {
          id: 'run-check',
          label: '让船长继续巡检',
          effect: '直接发回船长会话继续执行',
          recommended: true,
          action: 'reply',
        },
      ],
      sourceMessageId: anchorMsgId,
      sourceTurnId: anchorTurnId,
      dedupeKey: 'e2e-morning-brief',
    });
    assert.equal(c1Update.status, 200);
    const c1UpdatedJson = (await c1Update.json()) as {
      created: boolean;
      updated: boolean;
      item: { id: string; version: number };
    };
    assert.equal(c1UpdatedJson.created, false);
    assert.equal(c1UpdatedJson.updated, true);
    assert.equal(c1UpdatedJson.item.version, 2);

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const errors: string[] = [];
    const bindErrors = (page: Page, tag: string) => {
      page.on('pageerror', (err) => errors.push(`[${tag}] pageerror: ${err.message}`));
    };

    // =========================================================================
    // DESKTOP 1280x800 (Light + Dark)
    // =========================================================================
    const desktopCtx = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 1280, height: 800 },
    });
    await desktopCtx.addInitScript(() => {
      localStorage.setItem('ai-pier.editor-markdown', '0');
    });
    const desktop = await desktopCtx.newPage();
    desktop.setDefaultTimeout(12_000);
    bindErrors(desktop, 'desktop');

    await desktop.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await desktop.locator('[data-workspace-view-tab="captain"]').first().click();
    const portal = desktop.getByTestId('host-session-portal');
    await portal.getByTestId('captain-decision-panel').waitFor({ state: 'visible' });

    // Scenario 1: Dock has ONLY 2 capsules (待我处理 + 今日航志), NO 运行中 capsule
    assert.equal(await portal.getByTestId('captain-capsule-running').count(), 0);
    assert.equal(
      await portal.locator('[data-testid="captain-capsule-row"] button.pier-cap-capsule').count(),
      2,
      'Desktop dock must render exactly 2 capsules',
    );
    assert.equal(
      await portal.getByTestId('captain-capsule-decisions').getAttribute('data-count'),
      '1',
      'Dedupe update must keep exactly 1 open card',
    );

    // Scenario 3: Clickable external links + strict XSS neutralization
    await portal.getByTestId('captain-evidence-toggle').click();
    await portal.getByTestId('captain-evidence-content').waitFor({ state: 'visible' });

    const linkReport = await portal.getByTestId('captain-decision-panel').evaluate((panel) => {
      const anchors = [...panel.querySelectorAll('a')].map((a) => ({
        text: a.textContent?.trim() ?? '',
        href: a.getAttribute('href') ?? '',
        target: a.getAttribute('target') ?? '',
        rel: a.getAttribute('rel') ?? '',
      }));
      const fullText = panel.textContent ?? '';
      return { anchors, fullText };
    });

    assert.ok(
      linkReport.anchors.some(
        (a) =>
          a.text === '交付文档' &&
          a.href === 'https://example.org/docs/doc-1' &&
          a.target === '_blank' &&
          a.rel.includes('noopener') &&
          a.rel.includes('noreferrer'),
      ),
      `Markdown link in question must render safe <a>, got: ${JSON.stringify(linkReport.anchors)}`,
    );
    assert.ok(
      linkReport.anchors.some(
        (a) =>
          a.href === 'https://example.org/report/daily' &&
          a.target === '_blank' &&
          a.rel.includes('noopener'),
      ),
      'Bare https:// URL in question must render safe <a>',
    );
    assert.ok(
      linkReport.anchors.some((a) => a.href === 'https://example.org/docs/check-9'),
      'Markdown link in evidence must render safe <a>',
    );
    assert.ok(
      linkReport.anchors.some((a) => a.href === 'https://example.org/ops/monitor'),
      'Bare https:// URL in evidence must render safe <a>',
    );
    assert.equal(
      linkReport.anchors.some(
        (a) => !a.href.startsWith('https://') && !a.href.startsWith('http://'),
      ),
      false,
      `Every rendered <a> must strictly use http(s), got: ${JSON.stringify(linkReport.anchors)}`,
    );
    assert.equal(
      linkReport.anchors.some((a) => /javascript:|data:|vbscript:/i.test(a.href)),
      false,
      'Unsafe schemes must never appear in href',
    );

    // Scenario 4a: Self-card hides delegate & learn-progress buttons, shows dismiss button & locate button
    assert.equal(await portal.getByTestId('captain-delegate-btn').count(), 0);
    assert.equal(await portal.getByTestId('captain-learn-progress-btn').count(), 0);
    assert.equal(await portal.getByTestId('captain-dismiss-btn').count(), 1);
    assert.equal(await portal.getByTestId('captain-decision-locate').count(), 1);
    assert.equal(await portal.getByTestId('captain-decision-preview').count(), 0);

    await assertNoHorizontalOverflow(desktop, 'desktop-1280-light-self-card');
    await captureIfRequested(desktop, screenshotDir, 'self-inbox-desktop-light.png');
    await setTheme(desktop, 'dark');
    await assertNoHorizontalOverflow(desktop, 'desktop-1280-dark-self-card');
    await captureIfRequested(desktop, screenshotDir, 'self-inbox-desktop-dark.png');
    await setTheme(desktop, 'light');

    // Scenario 2: Click "定位到消息" -> collapses panel, scrolls historical anchor message into viewport & highlights it!
    await portal.getByTestId('captain-decision-locate').click();
    await desktop.waitForFunction(
      () => document.querySelector('[data-testid="captain-decision-panel"]') === null,
      undefined,
      { timeout: 5_000 },
    );
    await desktop.waitForFunction(
      (msgId) => {
        const el = document.querySelector(`[data-message-id="${msgId}"]`);
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        const transcript = document.querySelector('[data-testid="transcript"]');
        if (!transcript) return false;
        const tRect = transcript.getBoundingClientRect();
        const inView = rect.bottom > tRect.top && rect.top < tRect.bottom;
        return inView && el.getAttribute('data-search-jump-highlight') === 'true';
      },
      anchorMsgId,
      { timeout: 6_000 },
    );
    await captureIfRequested(
      desktop,
      screenshotDir,
      'self-inbox-locate-highlight-desktop-light.png',
    );

    // Scenario 4b: Reopen card & test silent dismiss option (0 messages sent to Captain or Lead)
    await portal.getByTestId('captain-capsule-decisions').click();
    await portal.getByTestId('captain-decision-panel').waitFor({ state: 'visible' });
    const capSentBeforeSilent = adapter.sentFor(captainNativeId).length;
    const leadSentBeforeSilent = adapter.sentFor(matterLead.id).length;

    await portal.getByTestId('captain-decision-option-silent-ack').click();
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-decisions"]')
          ?.getAttribute('data-count') === '0',
      undefined,
      { timeout: 8_000 },
    );
    assert.equal(adapter.sentFor(captainNativeId).length, capSentBeforeSilent);
    assert.equal(adapter.sentFor(matterLead.id).length, leadSentBeforeSilent);

    // Scenario 4c: Create 2 more self-cards -> test footer "已阅关闭" (0 msg) + reply option (routes to Captain) + composer reply (routes to Captain)
    await postSelfCard({
      question: '测试页脚已阅关闭按钮',
      severity: 'attention',
      dedupeKey: 'e2e-footer-dismiss',
    });
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-decisions"]')
          ?.getAttribute('data-count') === '1',
      undefined,
      { timeout: 8_000 },
    );
    await portal.getByTestId('captain-decision-panel').waitFor({ state: 'visible' });
    await portal.getByTestId('captain-dismiss-btn').click();
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-decisions"]')
          ?.getAttribute('data-count') === '0',
      undefined,
      { timeout: 8_000 },
    );
    assert.equal(adapter.sentFor(captainNativeId).length, capSentBeforeSilent);

    // Test action='reply' option -> routes to Captain session (never to Matter lead)
    await postSelfCard({
      question: '请确认是否立即巡检集群？',
      severity: 'decision',
      dedupeKey: 'e2e-reply-opt',
      options: [{ id: 'exec-now', label: '立即巡检', action: 'reply', recommended: true }],
    });
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-decisions"]')
          ?.getAttribute('data-count') === '1',
      undefined,
      { timeout: 8_000 },
    );
    await portal.getByTestId('captain-decision-option-exec-now').click();
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-decisions"]')
          ?.getAttribute('data-count') === '0',
      undefined,
      { timeout: 8_000 },
    );
    assert.equal(adapter.sentFor(captainNativeId).length, capSentBeforeSilent + 1);
    assert.equal(adapter.sentFor(matterLead.id).length, leadSentBeforeSilent);
    assert.ok(adapter.sentFor(captainNativeId).at(-1)?.includes('立即巡检'));

    // Test composer free-text reply on self-card -> routes to Captain session (never to Matter lead)
    await postSelfCard({
      question: '请输入补充发布说明',
      severity: 'decision',
      dedupeKey: 'e2e-composer-reply',
    });
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-decisions"]')
          ?.getAttribute('data-count') === '1',
      undefined,
      { timeout: 8_000 },
    );
    await portal.getByTestId('captain-reply-via-composer').click();
    await portal.getByTestId('captain-route-chip').waitFor({ state: 'visible' });
    const replyInput = portal.getByTestId('reply-input');
    await editorFill(replyInput, '先灰度 10% 观察半小时');
    await portal.getByTestId('send').click();
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-decisions"]')
          ?.getAttribute('data-count') === '0',
      undefined,
      { timeout: 8_000 },
    );
    assert.equal(adapter.sentFor(captainNativeId).length, capSentBeforeSilent + 2);
    assert.equal(adapter.sentFor(matterLead.id).length, leadSentBeforeSilent);
    assert.ok(adapter.sentFor(captainNativeId).at(-1)?.includes('先灰度 10% 观察半小时'));

    // Scenario 5: Passive L0 Matter lead decision card regression (delegate + learn-progress + preview remain intact!)
    const passiveTurnId = adapter.failTurn(
      matterLead.id,
      '支付网关灰度脚本执行异常中断，需要人工确认后续处理。',
      'passive-lead-turn-1',
      { kind: 'unknown', detail: 'gateway rollout script failed', retryable: true },
    );
    await events.queueNative(leadPubId, { type: 'turn.failed', turnId: passiveTurnId });
    await events.publishNative();

    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-decisions"]')
          ?.getAttribute('data-count') === '1',
      undefined,
      { timeout: 10_000 },
    );
    await portal.getByTestId('captain-decision-panel').waitFor({ state: 'visible' });
    assert.equal(
      await portal.getByTestId('captain-decision-panel').getAttribute('data-source-kind'),
      'failed',
    );
    assert.equal(await portal.getByTestId('captain-decision-preview').count(), 1);
    assert.equal(await portal.getByTestId('captain-delegate-btn').count(), 1);
    assert.equal(await portal.getByTestId('captain-learn-progress-btn').count(), 1);
    assert.equal(await portal.getByTestId('captain-dismiss-btn').count(), 0);
    await desktopCtx.close();

    // =========================================================================
    // MOBILE 390x844 (Light + Dark) — verify 2-capsule dock + self-card layout & locate
    // =========================================================================
    await postSelfCard({
      question: '移动端自提卡：[交付文档](https://example.org/m/doc) 请确认',
      whyNeedsUser: '窄屏排版、外链可点与零溢出检查',
      evidence: ['移动端证据：https://example.org/m/ev'],
      severity: 'urgent',
      options: [{ id: 'm-ack', label: '已阅关闭', action: 'dismiss' }],
      sourceMessageId: anchorMsgId,
      sourceTurnId: anchorTurnId,
      dedupeKey: 'e2e-mobile-self-card',
    });

    const mobileCtx = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const mobile = await mobileCtx.newPage();
    mobile.setDefaultTimeout(12_000);
    bindErrors(mobile, 'mobile');

    await mobile.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await mobile.locator('[data-workspace-view-tab="captain"]').first().click();
    const mPortal = mobile.getByTestId('host-session-portal');
    await mPortal.getByTestId('captain-decision-panel').waitFor({ state: 'visible' });

    assert.equal(await mPortal.getByTestId('captain-capsule-running').count(), 0);
    assert.equal(
      await mPortal.locator('[data-testid="captain-capsule-row"] button.pier-cap-capsule').count(),
      2,
      'Mobile dock must render exactly 2 capsules',
    );
    assert.equal(await mPortal.getByTestId('captain-decision-locate').count(), 1);
    assert.equal(await mPortal.getByTestId('captain-delegate-btn').count(), 0);
    assert.equal(await mPortal.getByTestId('captain-dismiss-btn').count(), 1);

    await assertNoHorizontalOverflow(mobile, 'mobile-390-light');
    await captureIfRequested(mobile, screenshotDir, 'self-inbox-mobile-light.png');
    await setTheme(mobile, 'dark');
    await assertNoHorizontalOverflow(mobile, 'mobile-390-dark');
    await captureIfRequested(mobile, screenshotDir, 'self-inbox-mobile-dark.png');
    await mobileCtx.close();

    assert.deepEqual(errors, [], `Unexpected browser errors:\n${errors.join('\n')}`);
  },
);

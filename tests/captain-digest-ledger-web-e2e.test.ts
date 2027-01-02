import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { createCaptainPlugin } from '../plugins/captain/src/index.ts';
import { SqliteCaptainStore } from '../plugins/captain/src/store/sqlite.ts';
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
  await page.waitForTimeout(140);
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(overflow <= 1, `[${label}] horizontal overflow detected: ${overflow}px`);
}

test(
  'Captain v0.16.60 Track C E2E: structured disposal ledger (2-tab switcher, in-place expand with LinkedText & View Session, empty-action fallback & 4-quadrant screenshots)',
  { timeout: 120_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-captain-digest-e2e-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const shotDir = process.env.PIER_DIGEST_SHOT_DIR || join(tmpdir(), 'pier-digest-ledger-shots');
    await mkdir(shotDir, { recursive: true });

    const adapter = new TriageTestAdapter();
    const matterLead = adapter.addSession('结算网关重构主控', dir);
    const opsLead = adapter.addSession('巡检告警治理主控', dir);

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
    const opsPubId = sessions.find((s) => s.nativeId === opsLead.id)!.id;

    const createMatter = async (title: string, coordinatorSessionId: string): Promise<string> => {
      const res = await fetch(`${base}/api/matters/bootstrap`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title, summary: `${title}事项`, coordinatorSessionId }),
      });
      assert.equal(res.status, 200);
      return ((await res.json()) as { matter: { id: string } }).matter.id;
    };

    const billingMatterId = await createMatter('结算网关重构', leadPubId);
    const opsMatterId = await createMatter('巡检告警治理', opsPubId);

    // Start primary Captain (with rich disposals + >60 auto entries)
    const startCap1 = await fetch(`${base}/api/plugins/captain/captains/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'cap-ledger-main',
        name: '主力船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      }),
    });
    assert.equal(startCap1.status, 200);

    // Start secondary Captain (auto-only stream to test empty disposals state)
    const startCap2 = await fetch(`${base}/api/plugins/captain/captains/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'cap-ledger-empty',
        name: '巡航船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      }),
    });
    assert.equal(startCap2.status, 200);

    // Seed structured disposals + 62 newer auto stream rows for cap-ledger-main
    const todayStart = new Date();
    todayStart.setHours(9, 15, 0, 0);
    const seedStore = new SqliteCaptainStore(dir);
    try {
      const mkTs = (offsetMinutes: number) =>
        new Date(todayStart.getTime() + offsetMinutes * 60_000).toISOString();

      seedStore.createDigestEntry({
        id: 'ledger-user-decided',
        captainId: 'cap-ledger-main',
        ownerId: 'admin',
        matterId: billingMatterId,
        matterTitle: '结算网关重构',
        sessionId: leadPubId,
        title: '结算网关重构',
        summary:
          '选择「按 10% 灰度放量并开启影子比对」并发送执行，详见 [发布核查单](https://example.com/release/v0.16.60) 与 https://docs.example.org/checklist，忽略 [恶意链接](javascript:alert(1))',
        kind: 'progress',
        actor: 'user',
        action: 'decided',
        basis:
          '是否将结算网关新版超时重试策略切换至 10% 生产灰度？参考 [变更方案](https://example.com/rfc/retry) 与 [危险载荷](data:text/html,xss)',
        outcome:
          '选择「按 10% 灰度放量并开启影子比对」并发送执行，详见 [发布核查单](https://example.com/release/v0.16.60) 与 https://docs.example.org/checklist，忽略 [恶意链接](javascript:alert(1))',
        createdAt: mkTs(18),
      });

      seedStore.createDigestEntry({
        id: 'ledger-captain-archived',
        captainId: 'cap-ledger-main',
        ownerId: 'admin',
        matterId: opsMatterId,
        matterTitle: '巡检告警治理',
        sessionId: opsPubId,
        title: '巡检告警治理',
        summary: '已归入今日进展；理由：原会话已自动恢复并通过全量回归，无需人工介入。',
        kind: 'filtered',
        actor: 'captain',
        action: 'archived',
        basis: '夜间巡检发现 2 次瞬时延迟升高，已自动重试恢复',
        outcome: '已归入今日进展；理由：原会话已自动恢复并通过全量回归，无需人工介入。',
        createdAt: mkTs(14),
      });

      seedStore.createDigestEntry({
        id: 'ledger-captain-dispatched',
        captainId: 'cap-ledger-main',
        ownerId: 'admin',
        matterId: billingMatterId,
        matterTitle: '结算网关重构',
        sessionId: leadPubId,
        title: '结算网关重构',
        summary: '已派发至事项「结算网关重构」主控执行：补齐幂等键冲突恢复与超时回退回归用例。',
        kind: 'progress',
        actor: 'captain',
        action: 'dispatched',
        basis: '用户要求在发版前补全结算回调超时与幂等键冲突的端到端回归测试',
        outcome: '已派发至事项「结算网关重构」主控执行：补齐幂等键冲突恢复与超时回退回归用例。',
        createdAt: mkTs(9),
      });

      seedStore.createDigestEntry({
        id: 'ledger-captain-raised',
        captainId: 'cap-ledger-main',
        ownerId: 'admin',
        matterId: opsMatterId,
        matterTitle: '巡检告警治理',
        sessionId: opsPubId,
        title: '巡检告警治理',
        summary: '提级待处理卡片：请确认是否将告警阈值从 800ms 收紧到 500ms',
        kind: 'progress',
        actor: 'captain',
        action: 'raised',
        basis: '近 7 天 P99 稳定在 320ms，建议收紧基线并更新看板',
        outcome: '提级待处理卡片：请确认是否将告警阈值从 800ms 收紧到 500ms',
        createdAt: mkTs(5),
      });

      // Seed 62 newer auto stream rows so total > 60 and auto rows are newer than disposals
      for (let i = 0; i < 62; i += 1) {
        seedStore.createDigestEntry({
          id: `auto-stream-${i}`,
          captainId: 'cap-ledger-main',
          ownerId: 'admin',
          matterId: i % 2 === 0 ? billingMatterId : opsMatterId,
          matterTitle: i % 2 === 0 ? '结算网关重构' : '巡检告警治理',
          sessionId: i % 2 === 0 ? leadPubId : opsPubId,
          sourceTurnId: `auto-stream-turn-${i}`,
          title: i % 2 === 0 ? '结算网关重构' : '巡检告警治理',
          summary: `自动巡检第 ${i + 1} 轮汇报：所有核心单测与健康探针均正常通过。`,
          kind: i % 4 === 0 ? 'completed' : 'progress',
          actor: 'auto',
          action: i % 4 === 0 ? 'completed' : 'progress',
          basis: '自动分诊收纳（routine_progress）',
          outcome: `自动巡检第 ${i + 1} 轮汇报：所有核心单测与健康探针均正常通过。`,
          createdAt: new Date(todayStart.getTime() + (30 + i) * 60_000).toISOString(),
        });
      }

      // Seed 2 auto-only rows for cap-ledger-empty to verify empty disposals fallback
      seedStore.createDigestEntry({
        id: 'empty-cap-auto-1',
        captainId: 'cap-ledger-empty',
        ownerId: 'admin',
        matterId: opsMatterId,
        matterTitle: '巡检告警治理',
        sessionId: opsPubId,
        sourceTurnId: 'empty-auto-1',
        title: '巡检告警治理',
        summary: '巡航自动收纳：定时健康检查全部通过。',
        kind: 'completed',
        actor: 'auto',
        action: 'completed',
        createdAt: mkTs(10),
      });
    } finally {
      seedStore.close();
    }

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const errors: string[] = [];
    const bindErrors = (page: Page, tag: string) => {
      page.on('pageerror', (err) => errors.push(`[${tag}] pageerror: ${err.message}`));
    };

    // =========================================================================
    // 1. MOBILE 390x844 (Light + Dark)
    // =========================================================================
    const mobileCtx = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
    });
    const mobile = await mobileCtx.newPage();
    mobile.setDefaultTimeout(12_000);
    bindErrors(mobile, 'mobile');

    await mobile.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await mobile.locator('[data-workspace-view-tab="captain"]').first().click();
    const mPortal = mobile.getByTestId('host-session-portal');
    await mPortal.getByTestId('captain-capsule-digest').waitFor({ state: 'visible' });

    // Dock still has ONLY 2 capsules (待我处理 + 今日航志)
    assert.equal(
      await mPortal.locator('[data-testid="captain-capsule-row"] button.pier-cap-capsule').count(),
      2,
      'Mobile dock must still render only 2 capsules',
    );
    assert.equal(
      await mPortal.getByTestId('captain-capsule-digest').getAttribute('data-count'),
      '66',
      'Daily Log capsule must show total count (4 disposals + 62 auto = 66)',
    );

    // Open Daily Log drawer -> defaults to 'actions' tab with all 4 disposals intact (not evicted by 62 auto rows!)
    await mPortal.getByTestId('captain-capsule-digest').click();
    const mPanel = mPortal.getByTestId('captain-digest-panel');
    await mPanel.waitFor({ state: 'visible' });
    assert.equal(await mPanel.getAttribute('data-active-tab'), 'actions');
    assert.equal(
      await mPanel.getByTestId('captain-digest-tab-actions').getAttribute('data-count'),
      '4',
    );
    assert.equal(
      await mPanel.getByTestId('captain-digest-tab-all').getAttribute('data-count'),
      '66',
    );

    const mBadges = await mPanel.getByTestId('captain-digest-entry-badge').allInnerTexts();
    assert.ok(mBadges.includes('我 · 已拍板'), `missing 我 · 已拍板 in ${JSON.stringify(mBadges)}`);
    assert.ok(
      mBadges.includes('船长 · 已归档'),
      `missing 船长 · 已归档 in ${JSON.stringify(mBadges)}`,
    );
    assert.ok(
      mBadges.includes('船长 · 已派发'),
      `missing 船长 · 已派发 in ${JSON.stringify(mBadges)}`,
    );
    assert.ok(
      mBadges.includes('船长 · 已提卡'),
      `missing 船长 · 已提卡 in ${JSON.stringify(mBadges)}`,
    );

    // Verify HH:mm timestamps and full readable collapsed text (no 18-char truncation)
    const mTimes = await mPanel.getByTestId('captain-digest-entry-time').allInnerTexts();
    assert.ok(
      mTimes.length === 4 && mTimes.every((ts) => /^\d{2}:\d{2}$/.test(ts.trim())),
      `All entries must display local HH:mm timestamps, got: ${JSON.stringify(mTimes)}`,
    );
    const firstRowCollapsed = await mPanel
      .locator('[data-entry-id="ledger-user-decided"] [data-testid="captain-digest-collapsed"]')
      .innerText();
    assert.ok(
      firstRowCollapsed.includes('按 10% 灰度放量并开启影子比对') &&
        firstRowCollapsed.includes('依据：'),
      `Collapsed row must display full readable outcome and basis without 18-char cutoff, got: ${firstRowCollapsed}`,
    );

    await assertNoHorizontalOverflow(mobile, 'mobile-390-light-actions');
    await mobile.screenshot({ path: join(shotDir, 'digest-mobile-390-light-actions.png') });

    // Click entire row -> expands in-place (MUST NOT navigate away!)
    const mUserRow = mPanel.locator('[data-entry-id="ledger-user-decided"]');
    await mUserRow.click();
    assert.equal(await mUserRow.getAttribute('aria-expanded'), 'true');
    const mDetail = mUserRow.getByTestId('captain-digest-detail');
    await mDetail.waitFor({ state: 'visible' });
    assert.ok(await mPanel.isVisible(), 'Expanding row must stay inside Captain Daily Log drawer');

    // Verify safe https:// links rendered and javascript:/data: neutralized
    const mLinks = await mDetail.evaluate((el) =>
      [...el.querySelectorAll('a')].map((a) => ({
        text: a.textContent?.trim() ?? '',
        href: a.getAttribute('href') ?? '',
        target: a.getAttribute('target') ?? '',
        rel: a.getAttribute('rel') ?? '',
      })),
    );
    assert.ok(
      mLinks.some(
        (l) =>
          l.text === '发布核查单' &&
          l.href === 'https://example.com/release/v0.16.60' &&
          l.target === '_blank' &&
          l.rel.includes('noopener'),
      ),
      `Outcome link must render safely, got: ${JSON.stringify(mLinks)}`,
    );
    assert.ok(
      mLinks.some((l) => l.href === 'https://docs.example.org/checklist'),
      'Bare https link in outcome must render safely',
    );
    assert.ok(
      mLinks.some((l) => l.href === 'https://example.com/rfc/retry'),
      'Basis link must render safely',
    );
    assert.equal(
      mLinks.some((l) => /javascript:|data:|vbscript:/i.test(l.href)),
      false,
      'XSS schemes must never become clickable hrefs',
    );

    // Ensure geometry of tab strip and expanded detail has zero overlap & 0 horizontal overflow
    const mGeom = await mPanel.evaluate((panel) => {
      const tabs = panel
        .querySelector('[data-testid="captain-digest-tab-actions"]')
        ?.getBoundingClientRect();
      const allTab = panel
        .querySelector('[data-testid="captain-digest-tab-all"]')
        ?.getBoundingClientRect();
      return {
        tabsRight: tabs?.right ?? 0,
        allTabLeft: allTab?.left ?? 0,
        panelOverflow: panel.scrollWidth - panel.clientWidth,
      };
    });
    assert.ok(mGeom.tabsRight <= mGeom.allTabLeft + 1, 'Segmented tabs must not overlap');
    assert.ok(
      mGeom.panelOverflow <= 1,
      `Panel must not overflow horizontally: ${mGeom.panelOverflow}`,
    );

    await assertNoHorizontalOverflow(mobile, 'mobile-390-light-expanded');
    await mobile.screenshot({ path: join(shotDir, 'digest-mobile-390-light-expanded.png') });

    // Switch to Dark theme at 390px while expanded
    await setTheme(mobile, 'dark');
    await assertNoHorizontalOverflow(mobile, 'mobile-390-dark-expanded');
    await mobile.screenshot({ path: join(shotDir, 'digest-mobile-390-dark-expanded.png') });

    // Switch to "All Activity (66)" tab in dark mobile -> shows 自动 · 进展 / 自动 · 已完成
    await mPanel.getByTestId('captain-digest-tab-all').click();
    assert.equal(await mPanel.getAttribute('data-active-tab'), 'all');
    assert.equal(
      await mPanel.getByTestId('captain-digest-tab-all').getAttribute('aria-selected'),
      'true',
    );
    assert.equal(
      await mPanel.getByTestId('captain-digest-tab-actions').getAttribute('aria-selected'),
      'false',
    );
    await mobile.waitForFunction(
      () =>
        [...document.querySelectorAll('[data-testid="captain-digest-entry-badge"]')].some((el) =>
          (el.textContent ?? '').includes('自动 ·'),
        ),
      undefined,
      { timeout: 6_000 },
    );
    const activeTabVisuals = await mobile.evaluate(() => {
      const actionsEl = document.querySelector('[data-testid="captain-digest-tab-actions"]');
      const allEl = document.querySelector('[data-testid="captain-digest-tab-all"]');
      return {
        actionsClass: actionsEl?.className ?? '',
        allClass: allEl?.className ?? '',
        actionsBg: actionsEl ? getComputedStyle(actionsEl).backgroundColor : '',
        allBg: allEl ? getComputedStyle(allEl).backgroundColor : '',
      };
    });
    assert.ok(
      activeTabVisuals.allClass.includes('is-active') &&
        !activeTabVisuals.actionsClass.includes('is-active'),
      `Tab active classes must switch cleanly: ${JSON.stringify(activeTabVisuals)}`,
    );
    assert.notEqual(
      activeTabVisuals.allBg,
      activeTabVisuals.actionsBg,
      `Active All tab must visually highlight over inactive Actions tab: ${JSON.stringify(activeTabVisuals)}`,
    );
    await assertNoHorizontalOverflow(mobile, 'mobile-390-dark-all-stream');
    await mobile.screenshot({ path: join(shotDir, 'digest-mobile-390-dark-all-stream.png') });

    await mobileCtx.close();

    // =========================================================================
    // 2. DESKTOP 1280x800 (Light + Dark + View Original Session + Empty Disposals)
    // =========================================================================
    const desktopCtx = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 1280, height: 800 },
    });
    const desktop = await desktopCtx.newPage();
    desktop.setDefaultTimeout(12_000);
    bindErrors(desktop, 'desktop');

    await desktop.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await desktop.locator('[data-workspace-view-tab="captain"]').first().click();
    const dPortal = desktop.getByTestId('host-session-portal');
    await dPortal.getByTestId('captain-capsule-digest').waitFor({ state: 'visible' });

    assert.equal(
      await dPortal.locator('[data-testid="captain-capsule-row"] button.pier-cap-capsule').count(),
      2,
      'Desktop dock must still render only 2 capsules',
    );

    await dPortal.getByTestId('captain-capsule-digest').click();
    const dPanel = dPortal.getByTestId('captain-digest-panel');
    await dPanel.waitFor({ state: 'visible' });
    assert.equal(await dPanel.getAttribute('data-active-tab'), 'actions');

    // Expand first row in desktop light & capture
    const dUserRow = dPanel.locator('[data-entry-id="ledger-user-decided"]');
    await dUserRow.click();
    await dUserRow.getByTestId('captain-digest-detail').waitFor({ state: 'visible' });
    await assertNoHorizontalOverflow(desktop, 'desktop-1280-light-expanded');
    await desktop.screenshot({ path: join(shotDir, 'digest-desktop-1280-light-expanded.png') });

    // Collapse back via header row click and switch to desktop dark & capture actions list
    await dUserRow.locator('.pier-cap-ledger-top').click();
    assert.equal(await dUserRow.getAttribute('aria-expanded'), 'false');
    await setTheme(desktop, 'dark');
    await assertNoHorizontalOverflow(desktop, 'desktop-1280-dark-actions');
    await desktop.screenshot({ path: join(shotDir, 'digest-desktop-1280-dark-actions.png') });
    await setTheme(desktop, 'light');

    // Re-expand via keyboard Enter and click "看原会话 ›" -> opens preview / navigates to leadPubId
    await dUserRow.focus();
    await desktop.keyboard.press('Enter');
    assert.equal(await dUserRow.getAttribute('aria-expanded'), 'true');
    const previewBtn = dUserRow.getByTestId('captain-digest-preview-ledger-user-decided');
    await previewBtn.waitFor({ state: 'visible' });
    assert.ok((await previewBtn.innerText()).includes('看原会话'));
    await previewBtn.click();
    await desktop.waitForFunction(
      (targetSession) => {
        const text = document.body.innerText;
        return (
          text.includes('结算网关重构主控') ||
          document.querySelector(`[data-session-id="${targetSession}"]`) !== null
        );
      },
      leadPubId,
      { timeout: 8_000 },
    );

    // Close preview drawer if open so we can switch Captain to test empty disposals state
    await desktop.keyboard.press('Escape');
    await desktop.waitForTimeout(150);

    // Switch to secondary Captain ('巡航船长') with 0 disposals and 1 auto stream row
    await desktop.getByTestId('captain-switcher').click();
    await desktop.getByRole('option', { name: /巡航船长/ }).click();

    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="captain-capsule-digest"]')
          ?.getAttribute('data-count') === '1',
      undefined,
      { timeout: 8_000 },
    );
    if ((await dPortal.getByTestId('captain-digest-panel').count()) === 0) {
      await dPortal.getByTestId('captain-capsule-digest').click();
    }
    const emptyPanel = dPortal.getByTestId('captain-digest-panel');
    await emptyPanel.waitFor({ state: 'visible' });
    if ((await emptyPanel.getAttribute('data-active-tab')) !== 'actions') {
      await emptyPanel.getByTestId('captain-digest-tab-actions').click();
    }
    const emptyText = await emptyPanel.getByTestId('captain-digest-empty').innerText();
    assert.ok(
      emptyText.includes('今日暂无人工或船长处置记录'),
      `Empty disposals tab must display helpful message, got: ${emptyText}`,
    );
    await emptyPanel.getByTestId('captain-digest-switch-all').click();
    assert.equal(await emptyPanel.getAttribute('data-active-tab'), 'all');
    assert.ok(
      (await emptyPanel.innerText()).includes('巡航自动收纳：定时健康检查全部通过'),
      'One-click switch to All Activity must show auto stream rows',
    );

    await desktopCtx.close();
    assert.deepEqual(errors, [], `Unexpected browser errors: ${errors.join('; ')}`);
  },
);

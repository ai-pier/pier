import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { PierService } from '../../../packages/core/src/service.ts';
import { EventStore } from '../../../apps/daemon/src/event-store.ts';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { createMattersPlugin } from '../../matters/src/index.ts';
import { createCaptainPlugin } from '../src/index.ts';
import { TriageTestAdapter, V2_TEST_SOURCE } from './helpers.ts';

async function setTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((next) => {
    document.documentElement.dataset.theme = next;
    localStorage.setItem('ai-pier.theme', next);
  }, theme);
  await page.waitForTimeout(80);
}

async function assertDecisionCardGeometry(
  page: Page,
  label: string,
  viewportHeight: number,
): Promise<void> {
  const portal = page.getByTestId('host-session-portal');
  const panel = portal.getByTestId('captain-decision-panel');
  await panel.waitFor({ state: 'visible' });

  const inspect = async (stage: string) => {
    const metrics = await panel.evaluate((el) => {
      const panelRect = el.getBoundingClientRect();
      const bodyEl = el.querySelector('.pier-cap-decision-body');
      const footEl = el.querySelector('[data-testid="captain-decision-foot"]');
      const foldEl = el.querySelector('[data-testid="captain-evidence-fold"]');
      const toggleEl = el.querySelector('[data-testid="captain-evidence-toggle"]');
      const questionEl = el.querySelector('[data-testid="captain-decision-question"]');
      const buttons = [
        'captain-reply-via-composer',
        'captain-delegate-btn',
        'captain-learn-progress-btn',
      ].map((id) => {
        const node = el.querySelector(`[data-testid="${id}"]`);
        const rect = node?.getBoundingClientRect();
        return {
          id,
          present: Boolean(node),
          text: node?.textContent?.trim() ?? '',
          top: rect?.top ?? -1,
          bottom: rect?.bottom ?? -1,
          height: rect?.height ?? 0,
          clientWidth: node?.clientWidth ?? 0,
          scrollWidth: node?.scrollWidth ?? 0,
          clientHeight: node?.clientHeight ?? 0,
          scrollHeight: node?.scrollHeight ?? 0,
        };
      });

      return {
        horizontalOverflow: document.documentElement.scrollWidth - window.innerWidth,
        panelRect: {
          top: panelRect.top,
          bottom: panelRect.bottom,
          height: panelRect.height,
        },
        footInsideBody: Boolean(bodyEl && footEl && bodyEl.contains(footEl)),
        foldHeight: foldEl?.getBoundingClientRect().height ?? 0,
        toggleRectHeight: toggleEl?.getBoundingClientRect().height ?? 0,
        toggleClientHeight: toggleEl?.clientHeight ?? 0,
        toggleScrollHeight: toggleEl?.scrollHeight ?? 0,
        footBottom: footEl?.getBoundingClientRect().bottom ?? -1,
        questionText: questionEl?.textContent ?? '',
        buttons,
      };
    });

    assert.ok(
      metrics.horizontalOverflow <= 1,
      `[${label}/${stage}] unexpected horizontal overflow: ${metrics.horizontalOverflow}px`,
    );
    assert.equal(
      metrics.footInsideBody,
      false,
      `[${label}/${stage}] decision footer must be pinned outside scrollable body`,
    );
    assert.ok(
      metrics.foldHeight >= 26,
      `[${label}/${stage}] evidence fold must never squish to a sliver, got ${metrics.foldHeight}px`,
    );
    assert.ok(
      metrics.toggleRectHeight >= 24 &&
        metrics.toggleScrollHeight <= metrics.toggleClientHeight + 2,
      `[${label}/${stage}] evidence toggle text clipped: rect=${metrics.toggleRectHeight}, client=${metrics.toggleClientHeight}, scroll=${metrics.toggleScrollHeight}`,
    );
    assert.ok(
      metrics.footBottom <= metrics.panelRect.bottom + 1.5,
      `[${label}/${stage}] footer clipped below panel: footBottom=${metrics.footBottom}, panelBottom=${metrics.panelRect.bottom}`,
    );
    for (const btn of metrics.buttons) {
      assert.equal(btn.present, true, `[${label}/${stage}] missing button ${btn.id}`);
      assert.ok(
        btn.height >= 24,
        `[${label}/${stage}] button ${btn.id} height too small: ${btn.height}px`,
      );
      assert.ok(
        btn.top >= metrics.panelRect.top - 1 && btn.bottom <= metrics.panelRect.bottom + 1.5,
        `[${label}/${stage}] button ${btn.id} clipped by panel (${btn.top}..${btn.bottom} vs ${metrics.panelRect.top}..${metrics.panelRect.bottom})`,
      );
      assert.ok(
        btn.bottom <= viewportHeight + 1,
        `[${label}/${stage}] button ${btn.id} extends past viewport (${btn.bottom} > ${viewportHeight})`,
      );
      assert.ok(
        btn.scrollWidth <= btn.clientWidth + 2 && btn.scrollHeight <= btn.clientHeight + 2,
        `[${label}/${stage}] button ${btn.id} text clipped: ${btn.scrollWidth}x${btn.scrollHeight} vs ${btn.clientWidth}x${btn.clientHeight}`,
      );
      if (btn.id === 'captain-delegate-btn') {
        assert.equal(
          btn.text,
          '交给船长甄别',
          `[${label}/${stage}] delegate button copy must be updated to 交给船长甄别, got "${btn.text}"`,
        );
      }
    }
    assert.ok(
      !metrics.questionText.includes('**') &&
        !metrics.questionText.includes('`') &&
        !metrics.questionText.includes('https://'),
      `[${label}/${stage}] raw Markdown leaked into card question: ${metrics.questionText}`,
    );
  };

  // 1. Default collapsed evidence fold: no 4px squish and all footer buttons fully visible.
  await inspect('collapsed');

  // 2. Expanded evidence fold: body scrolls internally while pinned footer remains unclipped.
  await panel.getByTestId('captain-evidence-toggle').click();
  await panel.getByTestId('captain-evidence-content').waitFor({ state: 'visible' });
  await inspect('expanded');

  // Collapse back so next quadrant starts from default state.
  await panel.getByTestId('captain-evidence-toggle').click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="captain-evidence-content"]') === null,
    undefined,
    { timeout: 5_000 },
  );
}

test(
  'Captain v2 DecisionCard layout regression: no 4px evidence squish on desktop and no clipped footer actions on 390px mobile (light + dark)',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-captain-card-layout-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const adapter = new TriageTestAdapter();
    const lead = adapter.addSession('发布评审主控', dir);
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

    const sessionsRes = await fetch(`${base}/api/sessions`, { headers });
    const { sessions } = (await sessionsRes.json()) as {
      sessions: Array<{ id: string; nativeId: string }>;
    };
    const leadPubId = sessions.find((s) => s.nativeId === lead.id)!.id;

    const matterRes = await fetch(`${base}/api/matters/bootstrap`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: '控制台链路收薄',
        summary: '发布前确认与回归',
        coordinatorSessionId: leadPubId,
      }),
    });
    assert.equal(matterRes.status, 200);
    const matterId = ((await matterRes.json()) as { matter: { id: string } }).matter.id;

    const startCapRes = await fetch(`${base}/api/plugins/captain/captains/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'cap-layout',
        name: '排版回归船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      }),
    });
    assert.equal(startCapRes.status, 200);

    // Seed a realistic long Markdown decision with 2 multi-line options (default confirm/hold
    // each have effect subtitles) and evidence lines — exact geometry that triggered both bugs.
    const longQuestion = [
      '已基于统一容器底座 MR **[!2048](https://example.org/org/repo/merge_requests/2048)** (`origin/main@abc1234def`) 在隔离分支完成链路整理与二轮独立复审 **`PASS`**（**未 `git push`，请确认是否立即推送并合入主干？**）',
      '验证清单：单测与构建全部通过，变更范围仅限隔离分支，待你最终确认。',
    ].join('\n');
    const turnId = adapter.completeTurn(lead.id, longQuestion, 'layout-turn-1');
    await events.publishPluginEvent('matters', {
      type: 'matter.escalated',
      resourceId: matterId,
      sessionId: leadPubId,
      ownerId: 'admin',
      payload: {
        matterId,
        matterTitle: 'AI Pier',
        reason: longQuestion,
        turnId,
      },
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    // 1. Desktop 1440x900 Light + Dark
    const desktopCtx = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    const desktop = await desktopCtx.newPage();
    desktop.setDefaultTimeout(12_000);
    await desktop.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await desktop.locator('[data-workspace-view-tab="captain"]').first().click();
    await desktop.getByTestId('captain-view-root').waitFor();
    await assertDecisionCardGeometry(desktop, 'desktop-1440-light', 900);

    await setTheme(desktop, 'dark');
    await assertDecisionCardGeometry(desktop, 'desktop-1440-dark', 900);
    await desktopCtx.close();

    // 2. Mobile 390x844 Light + Dark
    const mobileCtx = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const mobile = await mobileCtx.newPage();
    mobile.setDefaultTimeout(12_000);
    await mobile.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await mobile.locator('[data-workspace-view-tab="captain"]').first().click();
    await mobile.getByTestId('captain-view-root').waitFor();
    await assertDecisionCardGeometry(mobile, 'mobile-390-light', 844);

    await setTheme(mobile, 'dark');
    await assertDecisionCardGeometry(mobile, 'mobile-390-dark', 844);

    // Ensure native Composer remains fully inside the 844px viewport on 390px mobile.
    const composerBox = await mobile
      .getByTestId('host-session-portal')
      .getByTestId('reply-input')
      .boundingBox();
    assert.ok(
      composerBox && composerBox.y + composerBox.height <= 844,
      `Composer must stay inside 844px mobile viewport, got bottom=${composerBox ? composerBox.y + composerBox.height : 'null'}`,
    );
    await mobileCtx.close();
  },
);

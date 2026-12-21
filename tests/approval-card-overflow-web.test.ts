import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Browser } from 'playwright';
import { PierClient } from '../packages/sdk/src/index.ts';
import type { Adapter, Approval, Decision, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

function buildLongCommand(lines: number): string {
  const body = Array.from(
    { length: lines },
    (_, i) => `  console.log("step_${String(i + 1).padStart(2, '0')}", { ok: true, index: ${i} });`,
  ).join('\n');
  return `/workspace/project\nnode -e '\n(async () => {\n${body}\n})();\n'`;
}

async function createFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pier-approval-overflow-'));
  const singleId = 'approval-long-single';
  const multiId = 'approval-long-multi';
  const now = new Date().toISOString();

  const decisions: Array<{ id: string; key: string; decision: Decision }> = [];
  let singleApprovals: Approval[] = [
    {
      key: 'appr-long-1',
      title: 'Agy CLI 请求执行命令',
      description: buildLongCommand(60),
      choices: ['accept', 'always', 'decline'],
    },
  ];
  const multiApprovals: Approval[] = [1, 2, 3].map((n) => ({
    key: `appr-multi-${n}`,
    title: `待确认命令 #${n}`,
    description: buildLongCommand(40),
    choices: ['accept', 'decline'],
  }));

  const sessions = new Map<string, NativeSession>([
    [
      singleId,
      {
        nativeId: singleId,
        title: '长命令审批回归会话',
        cwd: root,
        updatedAt: now,
        activity: { state: 'waiting-approval' },
      },
    ],
    [
      multiId,
      {
        nativeId: multiId,
        title: '多张审批卡回归会话',
        cwd: root,
        updatedAt: now,
        activity: { state: 'waiting-approval' },
      },
    ],
  ]);

  const adapter: Adapter = {
    agent: 'agy',
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      const s = sessions.get(id);
      if (!s) throw new Error('not_found');
      return s;
    },
    async read(id) {
      const session = sessions.get(id);
      if (!session) throw new Error('not_found');
      const approvals = id === singleId ? singleApprovals : multiApprovals;
      return {
        session,
        messages: [
          {
            id: 'm1',
            role: 'user',
            text: '请帮我运行页面回归检查并汇报结果',
            at: now,
          },
          {
            id: 'm2',
            role: 'assistant',
            text: '准备执行无头浏览器校验脚本，等待命令审批。',
            at: now,
          },
        ],
        access: { mode: 'read-only', reason: 'approval-pending' },
        canReview: true,
        approvals,
      };
    },
    async inspectApprovals(id) {
      return id === singleId ? singleApprovals : multiApprovals;
    },
    async decideApproval(id, key, decision) {
      decisions.push({ id, key, decision });
      if (id === singleId) {
        singleApprovals = singleApprovals.filter((a) => a.key !== key);
      }
    },
    async create() {
      return { nativeId: randomUUID() };
    },
    async send(id) {
      return { nativeId: id };
    },
  };

  const service = new PierService([{ adapter, source: 'agy-src', label: 'Agy CLI' }], () => true);
  const journal = new SendJournal(join(root, 'state'));
  const app = buildServer({ service, journal, webRoot: resolve('apps/web/dist') });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const listed = await client.list();
  const singlePublicId = listed.sessions.find((s) => s.title === '长命令审批回归会话')!.id;
  const multiPublicId = listed.sessions.find((s) => s.title === '多张审批卡回归会话')!.id;

  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  return {
    baseUrl,
    token: journal.token,
    singlePublicId,
    multiPublicId,
    decisions,
  };
}

async function openSessionPage(
  browser: Browser,
  baseUrl: string,
  token: string,
  sessionId: string,
  opts: { theme: 'light' | 'dark'; width: number; height: number },
) {
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: opts.width, height: opts.height },
    hasTouch: opts.width < 600,
    isMobile: opts.width < 600,
  });
  await context.addInitScript(
    ({ token, theme }) => {
      sessionStorage.setItem('ai-pier.token', token);
      localStorage.setItem('ai-pier.theme', theme);
      localStorage.setItem('ai-pier.locale', 'zh');
    },
    { token, theme: opts.theme },
  );
  const page = await context.newPage();
  await page.goto(`${baseUrl}/#session=${encodeURIComponent(sessionId)}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.getByTestId('approval-card').first().waitFor({ state: 'visible', timeout: 15_000 });
  return { context, page };
}

test('long approval card command stays bounded, scrollable, and action buttons remain clickable across desktop and mobile light/dark', async (t) => {
  const fixture = await createFixture(t);
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    args: ['--no-sandbox'],
  });
  t.after(() => browser.close());

  const matrix: Array<{ label: string; theme: 'light' | 'dark'; width: number; height: number }> = [
    { label: 'desktop-dark', theme: 'dark', width: 1280, height: 800 },
    { label: 'desktop-light', theme: 'light', width: 1280, height: 800 },
    { label: 'mobile-dark', theme: 'dark', width: 390, height: 844 },
    { label: 'mobile-light-compact', theme: 'light', width: 390, height: 667 },
  ];

  for (const cfg of matrix) {
    const { context, page } = await openSessionPage(
      browser,
      fixture.baseUrl,
      fixture.token,
      fixture.singlePublicId,
      cfg,
    );
    try {
      const metrics = await page.evaluate(() => {
        const approvals = document.querySelector(
          '[data-testid="approvals-section"]',
        ) as HTMLElement;
        const card = approvals.querySelector('[data-testid="approval-card"]') as HTMLElement;
        const pre = approvals.querySelector('.approval-card pre') as HTMLElement;
        const accept = approvals.querySelector(
          '[data-testid="approval-decision-accept"]',
        ) as HTMLElement;
        const decline = approvals.querySelector(
          '[data-testid="approval-decision-decline"]',
        ) as HTMLElement;
        const transcript = document.querySelector('[data-testid="transcript"]') as HTMLElement;
        const composer = document.querySelector('.composer') as HTMLElement;
        const aRect = approvals.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        const preRect = pre.getBoundingClientRect();
        const acceptRect = accept.getBoundingClientRect();
        const declineRect = decline.getBoundingClientRect();
        const tRect = transcript.getBoundingClientRect();
        const cRect = composer.getBoundingClientRect();
        return {
          vh: window.innerHeight,
          vw: window.innerWidth,
          approvalsH: aRect.height,
          approvalsBottom: aRect.bottom,
          cardBottom: cardRect.bottom,
          preH: preRect.height,
          preScrollH: pre.scrollHeight,
          preClientH: pre.clientHeight,
          acceptTop: acceptRect.top,
          acceptBottom: acceptRect.bottom,
          acceptRight: acceptRect.right,
          declineBottom: declineRect.bottom,
          declineRight: declineRect.right,
          transcriptH: tRect.height,
          composerH: cRect.height,
          composerBottom: cRect.bottom,
        };
      });

      assert.ok(
        metrics.approvalsH <= metrics.vh * 0.55,
        `${cfg.label}: approvals section (${metrics.approvalsH}px) must stay bounded within viewport (${metrics.vh}px)`,
      );
      assert.ok(
        metrics.cardBottom <= metrics.approvalsBottom + 1,
        `${cfg.label}: single approval card bottom border (${metrics.cardBottom}) must not be clipped by approvals container (${metrics.approvalsBottom})`,
      );
      assert.ok(
        metrics.preScrollH > metrics.preClientH + 100,
        `${cfg.label}: long command <pre> must overflow internally (${metrics.preScrollH} vs ${metrics.preClientH})`,
      );
      assert.ok(
        metrics.acceptTop >= 0 &&
          metrics.acceptBottom <= metrics.vh &&
          metrics.acceptRight <= metrics.vw,
        `${cfg.label}: accept button must remain fully inside viewport (${JSON.stringify(metrics)})`,
      );
      assert.ok(
        metrics.declineBottom <= metrics.vh && metrics.declineRight <= metrics.vw,
        `${cfg.label}: decline button must remain fully inside viewport (${JSON.stringify(metrics)})`,
      );
      assert.ok(
        metrics.transcriptH > 80,
        `${cfg.label}: transcript must remain visible above approval card (${metrics.transcriptH}px)`,
      );
      assert.ok(
        metrics.composerH > 20 && metrics.composerBottom <= metrics.vh + 2,
        `${cfg.label}: composer must stay visible inside viewport (${JSON.stringify(metrics)})`,
      );

      if (process.env.APPROVAL_QA_SHOTS_DIR) {
        await page.screenshot({
          path: join(process.env.APPROVAL_QA_SHOTS_DIR, `${cfg.label}.png`),
        });
      }

      if (cfg.label === 'mobile-light-compact') {
        await page.getByTestId('approval-decision-accept').click();
        await page.waitForFunction(
          () => document.querySelectorAll('[data-testid="approval-card"]').length === 0,
          { timeout: 10_000 },
        );
        assert.equal(fixture.decisions.length, 1);
        assert.deepEqual(fixture.decisions[0], {
          id: 'approval-long-single',
          key: 'appr-long-1',
          decision: 'accept',
        });
      }
    } finally {
      await context.close();
    }
  }

  // Multi-card case: 3 long cards must scroll inside .approvals without crushing composer/transcript.
  const { context, page } = await openSessionPage(
    browser,
    fixture.baseUrl,
    fixture.token,
    fixture.multiPublicId,
    { theme: 'dark', width: 1280, height: 800 },
  );
  try {
    const multi = await page.evaluate(() => {
      const approvals = document.querySelector('[data-testid="approvals-section"]') as HTMLElement;
      const composer = document.querySelector('.composer') as HTMLElement;
      const transcript = document.querySelector('[data-testid="transcript"]') as HTMLElement;
      return {
        vh: window.innerHeight,
        cardCount: approvals.querySelectorAll('[data-testid="approval-card"]').length,
        approvalsH: approvals.getBoundingClientRect().height,
        approvalsScrollH: approvals.scrollHeight,
        approvalsClientH: approvals.clientHeight,
        composerBottom: composer.getBoundingClientRect().bottom,
        transcriptH: transcript.getBoundingClientRect().height,
      };
    });
    assert.equal(multi.cardCount, 3);
    assert.ok(multi.approvalsH <= multi.vh * 0.55);
    assert.ok(multi.approvalsScrollH > multi.approvalsClientH);
    assert.ok(multi.composerBottom <= multi.vh + 2);
    assert.ok(multi.transcriptH > 80);
  } finally {
    await context.close();
  }
});

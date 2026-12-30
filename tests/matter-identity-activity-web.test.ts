import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium } from 'playwright';
import {
  isBlockingSessionActivity,
  isLiveRunningActivity,
  projectSessionActivity,
  reconcileSessionActivitySnapshot,
  type Adapter,
  type Approval,
  type NativeChange,
  type NativeSession,
  type PendingQuestion,
} from '../packages/core/src/index.ts';
import { createHubStorage, createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';

test('session-activity projection prioritizes blocking approvals/questions, preserves waiting[], and rejects stale snapshots', () => {
  const waiting = [{ kind: 'subagent' as const, label: 'subtask-1' }];

  // Blocking approval wins over running while preserving waiting[] and since.
  const approval = projectSessionActivity({
    activity: { state: 'running', since: '2026-12-30T10:00:00.000Z', waiting },
    approvalsCount: 1,
  });
  assert.equal(approval.state, 'waiting-approval');
  assert.equal(approval.since, '2026-12-30T10:00:00.000Z');
  assert.deepEqual(approval.waiting, waiting);
  assert.equal(isBlockingSessionActivity(approval), true);
  assert.equal(isLiveRunningActivity(approval), false);

  // Blocking pending question wins over running/idle.
  const question = projectSessionActivity({
    activity: { state: 'running', waiting },
    pendingQuestionsCount: 1,
  });
  assert.equal(question.state, 'waiting-input');
  assert.equal(isBlockingSessionActivity(question), true);

  // Non-blocking waiting[] keeps live running semantics.
  const nonBlocking = projectSessionActivity({
    activity: { state: 'idle', waiting },
  });
  assert.equal(nonBlocking.state, 'idle');
  assert.equal(isBlockingSessionActivity(nonBlocking), false);
  assert.equal(isLiveRunningActivity(nonBlocking), true);

  // B08: Late stale snapshot (lower revision or older timestamp) must NOT roll back newer activity.
  const newer = reconcileSessionActivitySnapshot(undefined, {
    sessionId: 'codex.fixture.s1',
    activity: { state: 'running', since: '2026-12-30T10:05:00.000Z' },
    revision: 12,
    updatedAt: '2026-12-30T10:05:00.000Z',
  });
  const afterStaleRev = reconcileSessionActivitySnapshot(newer, {
    sessionId: 'codex.fixture.s1',
    activity: { state: 'idle' },
    revision: 10,
    updatedAt: '2026-12-30T10:06:00.000Z',
  });
  assert.equal(afterStaleRev.activity.state, 'running');
  assert.equal(afterStaleRev.revision, 12);

  const afterStaleTs = reconcileSessionActivitySnapshot(newer, {
    sessionId: 'codex.fixture.s1',
    activity: { state: 'idle' },
    updatedAt: '2026-12-30T10:04:00.000Z',
  });
  assert.equal(afterStaleTs.activity.state, 'running');

  const afterNewerRev = reconcileSessionActivitySnapshot(newer, {
    sessionId: 'codex.fixture.s1',
    activity: { state: 'idle' },
    revision: 13,
    updatedAt: '2026-12-30T10:06:00.000Z',
  });
  assert.equal(afterNewerRev.activity.state, 'idle');
  assert.equal(afterNewerRev.revision, 13);
});

test(
  'Matter vs CWD icon disambiguation & unified session activity E2E across 4 quadrants (1440/390 x Light/Dark, ZH/EN, plugin-free)',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-matter-identity-e2e-'));
    const stateDir = join(workDir, 'state');
    const cwdSameName = join(workDir, 'ComplianceCenter');
    const cwdLongPath = join(
      workDir,
      'very-long-workspace-root-segment',
      '超长中文项目工作目录名称用于验证窄屏不溢出',
    );
    await mkdir(cwdSameName, { recursive: true });
    await mkdir(cwdLongPath, { recursive: true });
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const now = Date.now();
    const sessions = new Map<string, NativeSession>([
      [
        'lead-1',
        {
          nativeId: 'lead-1',
          cwd: cwdSameName,
          title: 'Lead Governance Session',
          updatedAt: new Date(now).toISOString(),
          activity: { state: 'running', since: new Date(now).toISOString() },
        },
      ],
      [
        'child-1',
        {
          nativeId: 'child-1',
          cwd: cwdLongPath,
          title: 'Child Escalated Task',
          updatedAt: new Date(now - 5_000).toISOString(),
          activity: { state: 'idle' },
        },
      ],
    ]);

    const approvalsByNative = new Map<string, Approval[]>();
    const questionsByNative = new Map<string, PendingQuestion[]>();
    let notify: ((change: NativeChange) => void) | undefined;
    let leadId = '';
    let childId = '';

    const adapter: Adapter = {
      agent: 'codex',
      supportsPierMcp: true,
      async list() {
        return [...sessions.values()];
      },
      async lookup(nativeId) {
        const found = sessions.get(nativeId);
        if (!found) throw new Error(`missing ${nativeId}`);
        return found;
      },
      async read(nativeId) {
        const session = sessions.get(nativeId);
        if (!session) throw new Error(`missing ${nativeId}`);
        return {
          session,
          access: { mode: 'reply' },
          messages: [
            {
              id: `${nativeId}-m1`,
              turnId: `${nativeId}-t1`,
              role: 'assistant',
              text:
                nativeId === 'lead-1'
                  ? `Inspect [Child Task](#session=${encodeURIComponent(childId)})`
                  : 'Child details.',
            },
          ],
          approvals: approvalsByNative.get(nativeId) ?? [],
          pendingQuestions: questionsByNative.get(nativeId) ?? [],
        };
      },
      async send(nativeId) {
        return { nativeId };
      },
      async observe(onChange) {
        notify = onChange;
        return () => {
          notify = undefined;
        };
      },
    };

    const storage = createHubStorage({
      stateDir,
      name: 'matter-identity-activity-test',
      env: {},
    });
    const mattersPlugin = createMattersPlugin();
    const hub = await createPierHub({
      stateDir,
      storage,
      plugins: [mattersPlugin],
      bindings: [{ source: 'fixture', adapter }],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => hub.close());

    const listed = await hub.service.list();
    leadId = listed.sessions.find((s) => s.nativeId === 'lead-1')!.id;
    childId = listed.sessions.find((s) => s.nativeId === 'child-1')!.id;

    const baseUrl = await hub.listen();
    const client = new PierClient({ baseUrl, token: hub.masterToken });
    const matters = new MattersClient(client);

    // B03: Matter title intentionally matches CWD basename ("ComplianceCenter") to verify icon & accessible-name disambiguation!
    const matterA = await matters.createMatter({ title: 'ComplianceCenter' });
    const matterB = await matters.createMatter({
      title: '超长中文事项名称用于验证窄屏截断与完整提示信息',
    });
    await matters.assignSessionMatter(matterA.id, { sessionId: leadId, role: 'coordinator' });
    await matters.assignSessionMatter(matterB.id, { sessionId: childId, role: 'member' });
    const del = await matters.createDelegation({
      matterId: matterA.id,
      supervisorSessionId: leadId,
      childSessionId: childId,
      goal: 'Review policy update',
    });
    await matters.updateDelegation(del.id, {
      status: 'needs-human',
      escalation: {
        reason: 'Need human sign-off on child task',
        options: ['Approve'],
        raisedBy: childId,
        raisedAt: new Date(now).toISOString(),
      },
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const quadrants = [
      { name: 'desktop-light-zh', width: 1440, height: 1000, theme: 'light', locale: 'zh' },
      { name: 'desktop-dark-en', width: 1440, height: 1000, theme: 'dark', locale: 'en' },
      { name: 'mobile-light-zh', width: 390, height: 844, theme: 'light', locale: 'zh' },
      { name: 'mobile-dark-en', width: 390, height: 844, theme: 'dark', locale: 'en' },
    ] as const;

    for (const q of quadrants) {
      const context = await browser.newContext({ viewport: { width: q.width, height: q.height } });
      await context.addInitScript(
        ({ theme, locale }: { theme: string; locale: string }) => {
          localStorage.setItem('ai-pier.theme', theme);
          localStorage.setItem('ai-pier.showcase-lang', locale);
        },
        { theme: q.theme, locale: q.locale },
      );
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(
        `${baseUrl}/?lang=${q.locale}#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(leadId)}`,
      );
      await page.getByTestId('thread-title').getByText('Lead Governance Session').waitFor();

      // B01/B02/B03: Disambiguate Matter badge (diamond "matter") vs Matter menu ("sliders") vs Composer CWD ("folder" + Dir/目录).
      if (q.width >= 1024) {
        const badge = page.getByTestId('thread-matter-badge');
        await badge.waitFor();
        assert.equal(await badge.locator('svg').first().getAttribute('data-icon'), 'matter');
        const badgeAria = (await badge.getAttribute('aria-label')) ?? '';
        assert.ok(
          q.locale === 'en'
            ? badgeAria.includes('Matter · ComplianceCenter')
            : badgeAria.includes('所属事项 · ComplianceCenter'),
        );

        const menuBtn = page.getByTestId('thread-matter-menu');
        await menuBtn.waitFor();
        assert.equal(await menuBtn.locator('svg').first().getAttribute('data-icon'), 'sliders');
      }

      const cwdEl = page.getByTestId('composer-cwd').first();
      await cwdEl.waitFor();
      assert.equal(await cwdEl.getAttribute('data-cwd'), cwdSameName);
      const cwdText = (await cwdEl.innerText()).trim();
      assert.ok(
        q.locale === 'en'
          ? cwdText.includes('Dir · ComplianceCenter')
          : cwdText.includes('目录 · ComplianceCenter'),
        `${q.name}: unexpected CWD label "${cwdText}"`,
      );
      const cwdTitle = (await cwdEl.getAttribute('title')) ?? '';
      assert.ok(cwdTitle.includes(cwdSameName));

      // B07: Running supervisor A stays "running" even while child B has a pending escalation.
      const headerActivity = page.locator('.thread-head [data-activity]').first();
      await headerActivity.waitFor();
      assert.equal(await headerActivity.getAttribute('data-activity'), 'running');
      if (q.width >= 1024) {
        const sidebarActivity = page
          .locator(`[data-testid="session-row"][data-session-id="${leadId}"] [data-activity]`)
          .first();
        await sidebarActivity.waitFor();
        assert.equal(await sidebarActivity.getAttribute('data-activity'), 'running');
      }

      // B09 & B11: Open child session (different matter & long CWD) in side pane; main session CWD stays unchanged and zero overflow.
      await page.getByTestId('session-markdown-link').filter({ hasText: 'Child Task' }).click();
      await page.locator('.pier-side-pane [data-testid="composer-cwd"]').waitFor();
      assert.equal(
        await page.locator('.pier-side-pane [data-testid="composer-cwd"]').getAttribute('data-cwd'),
        cwdLongPath,
      );
      assert.equal(await cwdEl.getAttribute('data-cwd'), cwdSameName);

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(overflow <= 1, `${q.name}: horizontal overflow detected (${overflow}px)`);
      assert.deepEqual(pageErrors, []);
      await context.close();
    }

    // B04/B05/B06: Live native activity transitions running -> waiting-approval -> waiting-input -> idle stay synchronized.
    const liveCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const livePage = await liveCtx.newPage();
    livePage.setDefaultTimeout(12_000);
    await livePage.goto(
      `${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(leadId)}`,
    );
    await livePage.getByTestId('thread-title').getByText('Lead Governance Session').waitFor();
    await livePage.locator('.thread-head [data-activity="running"]').waitFor();
    await livePage.waitForTimeout(400);

    // Transition to waiting-approval
    sessions.set('lead-1', {
      ...sessions.get('lead-1')!,
      updatedAt: new Date(Date.now() + 1_000).toISOString(),
      activity: { state: 'waiting-approval' },
    });
    approvalsByNative.set('lead-1', [
      {
        key: 'app-1',
        title: 'Approve command',
        description: 'Run migration check',
        choices: ['accept', 'decline'],
      },
    ]);
    notify?.({ nativeId: 'lead-1', scope: 'session' });
    notify?.({ nativeId: 'lead-1', scope: 'messages' });
    await client.refreshCatalog();
    await livePage.locator('.thread-head [data-activity="waiting-approval"]').waitFor();
    await livePage
      .locator(
        `[data-testid="session-row"][data-session-id="${leadId}"] [data-activity="waiting-approval"]`,
      )
      .waitFor();

    // Transition to waiting-input
    approvalsByNative.delete('lead-1');
    sessions.set('lead-1', {
      ...sessions.get('lead-1')!,
      updatedAt: new Date(Date.now() + 2_000).toISOString(),
      activity: { state: 'waiting-input' },
    });
    questionsByNative.set('lead-1', [
      {
        key: 'q-1',
        turnId: 't-1',
        blocking: true,
        skip: 'none',
        questions: [
          {
            id: 'choice',
            title: 'Select environment',
            allowCustom: false,
            options: [{ label: 'Staging', value: 'staging' }],
          },
        ],
      },
    ]);
    notify?.({ nativeId: 'lead-1', scope: 'messages' });
    await client.refreshCatalog();
    await livePage.locator('.thread-head [data-activity="waiting-input"]').waitFor();
    await livePage
      .locator(
        `[data-testid="session-row"][data-session-id="${leadId}"] [data-activity="waiting-input"]`,
      )
      .waitFor();

    // Transition back to idle
    questionsByNative.delete('lead-1');
    sessions.set('lead-1', {
      ...sessions.get('lead-1')!,
      updatedAt: new Date(Date.now() + 3_000).toISOString(),
      activity: { state: 'idle' },
    });
    notify?.({ nativeId: 'lead-1', scope: 'messages' });
    await client.refreshCatalog();
    await livePage.locator('.thread-head [data-activity="idle"]').waitFor();
    await liveCtx.close();

    // B10: With Matters plugin disabled, matter badge disappears while Composer CWD still renders.
    const bareDir = await mkdtemp(join(tmpdir(), 'pier-cwd-bare-'));
    t.after(() => rm(bareDir, { recursive: true, force: true }));
    const bareHub = await createPierHub({
      stateDir: bareDir,
      plugins: [],
      bindings: [{ source: 'fixture', adapter }],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => bareHub.close());
    const bareUrl = await bareHub.listen();
    const bareListed = await bareHub.service.list();
    const bareLeadId = bareListed.sessions.find((s) => s.nativeId === 'lead-1')!.id;
    const barePage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    barePage.setDefaultTimeout(10_000);
    await barePage.goto(
      `${bareUrl}/#token=${encodeURIComponent(bareHub.masterToken)}&session=${encodeURIComponent(bareLeadId)}`,
    );
    await barePage.getByTestId('composer-cwd').waitFor();
    assert.equal(await barePage.getByTestId('thread-matter-badge').count(), 0);
    await barePage.close();
  },
);

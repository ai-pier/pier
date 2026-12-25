import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium } from 'playwright';
import { PierClient } from '../packages/sdk/src/index.ts';
import { openMobileSessionList } from './helpers/mobile-nav.ts';
import {
  assertNoHorizontalOverflow,
  attachPageGuards,
  initJourneyGitWorkspace,
  writeJourneyRuntime,
} from '../scripts/release-confidence/journey-fixture.ts';
import {
  buildAllOfficialPluginManifest,
  isPidAlive,
  spawnIsolatedPierServe,
  waitForCondition,
} from '../scripts/release-confidence/process-harness.ts';

const repoRoot = resolve(import.meta.dirname, '..');

test(
  'Release Confidence Layer 1: full-stack 5 golden user journeys with all 12 official plugins and restart recovery',
  { timeout: 180_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-rc-journeys-'));
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const stateDir = join(workDir, 'state');
    const homeDir = join(workDir, 'home');
    const projectDir = join(workDir, 'repo');

    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      initJourneyGitWorkspace(projectDir),
    ]);
    const pluginsManifest = buildAllOfficialPluginManifest(repoRoot);
    await writeFile(
      join(stateDir, 'plugins.json'),
      JSON.stringify(pluginsManifest, null, 2),
      'utf8',
    );
    const runtimeConfig = await writeJourneyRuntime(workDir, projectDir);

    let daemon = await spawnIsolatedPierServe({
      repoRoot,
      stateDir,
      homeDir,
      projectDir,
      runtimeConfig,
    });
    t.after(async () => {
      await daemon.stopGracefully(5_000).catch(() => undefined);
    });

    const api = new PierClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    let leadSessionId = '';
    let busySessionId = '';
    let workerSessionId = '';
    await waitForCondition(
      async () => {
        const listed = await api.list();
        const lead = listed.sessions.find((s) => s.nativeId === 'journey-lead');
        const busy = listed.sessions.find((s) => s.nativeId === 'journey-busy');
        const worker = listed.sessions.find((s) => s.nativeId === 'journey-worker');
        if (lead && busy && worker) {
          leadSessionId = lead.id;
          busySessionId = busy.id;
          workerSessionId = worker.id;
          return true;
        }
        return false;
      },
      'journey fixture sessions discovered',
      20_000,
    );

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    // -------------------------------------------------------------------------
    // Journey 1: First-paint & Light/Dark + Mobile 390px sweep
    // -------------------------------------------------------------------------
    const quadrants = [
      {
        name: 'desktop-light',
        viewport: { width: 1440, height: 900 },
        theme: 'light',
        mobile: false,
      },
      {
        name: 'desktop-dark',
        viewport: { width: 1440, height: 900 },
        theme: 'dark',
        mobile: false,
      },
      { name: 'mobile-light', viewport: { width: 390, height: 844 }, theme: 'light', mobile: true },
      { name: 'mobile-dark', viewport: { width: 390, height: 844 }, theme: 'dark', mobile: true },
    ] as const;

    for (const q of quadrants) {
      const ctx = await browser.newContext({ viewport: q.viewport, locale: 'en-US' });
      await ctx.addInitScript((theme: string) => {
        window.localStorage.setItem('ai-pier.theme', theme);
      }, q.theme);
      const page = await ctx.newPage();
      page.setDefaultTimeout(15_000);
      const guard = attachPageGuards(page);
      try {
        await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, {
          waitUntil: 'domcontentloaded',
        });
        await page.waitForFunction(
          (expected: string) => document.documentElement.dataset.theme === expected,
          q.theme,
          { timeout: 15_000 },
        );
        if (q.mobile) {
          await openMobileSessionList(page);
        }
        await page
          .getByTestId('session-row')
          .filter({ hasText: 'Release Journey Lead Session' })
          .waitFor();
        await assertNoHorizontalOverflow(page, q.name);
        guard.assertClean(q.name);
      } finally {
        await ctx.close();
      }
    }

    // -------------------------------------------------------------------------
    // Journey 2: Core conversation, draft persistence across reload, reply & queue
    // -------------------------------------------------------------------------
    const mainCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: 'en-US',
    });
    t.after(() => mainCtx.close());
    const page = await mainCtx.newPage();
    page.setDefaultTimeout(15_000);
    const mainGuard = attachPageGuards(page);

    await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, {
      waitUntil: 'domcontentloaded',
    });
    await page
      .getByTestId('session-row')
      .filter({ hasText: 'Release Journey Lead Session' })
      .click();
    await page
      .getByTestId('transcript')
      .getByText('Release verification lead session is ready.')
      .waitFor();

    const draftText = 'Release confidence draft survives page reload cleanly.';
    const input = page.getByTestId('reply-input');
    await input.waitFor();
    await input.click();
    await input.fill(draftText);

    await waitForCondition(
      async () =>
        page.evaluate(
          ([sid, expected]) =>
            Object.keys(window.localStorage).some(
              (key) =>
                key.startsWith('ai-pier.draft.') &&
                key.includes(sid) &&
                Boolean(window.localStorage.getItem(key)?.includes(expected)),
            ),
          [leadSessionId, draftText] as const,
        ),
      'draft persisted to localStorage',
      5_000,
    );

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByTestId('reply-input').waitFor();
    await waitForCondition(
      async () =>
        page.evaluate(
          (expected: string) =>
            document
              .querySelector('[data-testid="reply-input"]')
              ?.textContent?.includes(expected) ?? false,
          draftText,
        ),
      'draft restored in composer after reload',
      10_000,
    );

    await page.getByTestId('send').click();
    await page
      .getByTestId('transcript')
      .getByText(`Streamed reply confirmed: ${draftText}`)
      .waitFor({ timeout: 15_000 });

    await page
      .getByTestId('session-row')
      .filter({ hasText: 'Release Journey Running Session' })
      .click();
    await page.getByTestId('transcript').getByText('Run long-running build job.').waitFor();
    await page.getByTestId('composer-delivery-pill').waitFor();
    const busyInput = page.getByTestId('reply-input');
    await busyInput.fill('Queued follow-up while session is running');
    await page.getByTestId('send').click();
    await page.getByTestId('reply-queue').waitFor({ timeout: 10_000 });

    // -------------------------------------------------------------------------
    // Journey 3: Matters collaboration loop (doneWhen + coordinator never marked done)
    // -------------------------------------------------------------------------
    const createdMatter = await api.requestJson<{ id: string; title: string }>('/api/matters', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Release Confidence Matter',
        summary: 'End-to-end verification of matter collaboration and coordinator invariants.',
      }),
    });
    assert.equal(createdMatter.title, 'Release Confidence Matter');

    await api.requestJson(`/api/matters/${createdMatter.id}/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: leadSessionId, role: 'coordinator' }),
    });
    await api.requestJson(`/api/matters/${createdMatter.id}/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: workerSessionId, role: 'member' }),
    });

    const createdDelegation = await api.requestJson<{
      id: string;
      status: string;
      doneWhen?: Array<{ text: string; checked: boolean }>;
    }>('/api/matters/delegations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        matterId: createdMatter.id,
        supervisorSessionId: leadSessionId,
        childSessionId: workerSessionId,
        goal: 'Complete release confidence verification checklist',
        doneWhen: ['All 5 golden journeys green', 'Zero 5xx or pageerror'],
      }),
    });
    assert.equal(createdDelegation.status, 'active');
    assert.equal(createdDelegation.doneWhen?.length, 2);

    const workspaceSnap = await api.requestJson<{
      matters: Array<{ id: string; title: string }>;
      bindings: Array<{ sessionId: string; role: string; workState?: string }>;
      delegations: Array<{ id: string; doneWhen?: Array<{ text: string }> }>;
    }>('/api/matters/workspace');
    assert.ok(workspaceSnap.matters.some((m) => m.id === createdMatter.id));
    const leadBinding = workspaceSnap.bindings.find((b) => b.sessionId === leadSessionId);
    assert.equal(leadBinding?.role, 'coordinator');
    assert.notEqual(
      leadBinding?.workState,
      'done',
      'coordinator must never be falsely marked done',
    );
    assert.equal(
      workspaceSnap.delegations.find((d) => d.id === createdDelegation.id)?.doneWhen?.length,
      2,
    );

    await page.waitForSelector('aside.sidebar [data-plugin="matters"]', { timeout: 15_000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector('aside.sidebar [data-plugin="matters"]')
          ?.textContent?.includes('Release Confidence Matter') ?? false,
      undefined,
      { timeout: 15_000 },
    );

    // -------------------------------------------------------------------------
    // Journey 4: Multi-plugin endpoints + read-only Share security boundary (403)
    // -------------------------------------------------------------------------
    const pluginEndpoints = [
      `/api/plugins/files/tree?sessionId=${encodeURIComponent(leadSessionId)}`,
      `/api/plugins/git/status?sessionId=${encodeURIComponent(leadSessionId)}`,
      '/api/plugins/usage/summary',
      '/api/plugins/world/snapshot',
      '/api/plugins/cron/jobs',
      '/api/plugins/terminal/devices',
      '/api/plugins/preview/targets',
      '/api/notify/status',
      '/api/sync/status',
    ];
    for (const path of pluginEndpoints) {
      const res = await fetch(`${daemon.baseUrl}${path}`, {
        headers: { authorization: `Bearer ${daemon.token}` },
      });
      assert.equal(res.status, 200, `Expected 200 for ${path}, got ${res.status}`);
      await res.json();
    }

    const share = await api.createSessionShare(leadSessionId, {
      password: 'rc-readonly-pass-123',
      mode: 'read-only',
      ttlHours: 12,
    });
    const anonClient = new PierClient({ baseUrl: daemon.baseUrl });
    const guestAuth = await anonClient.loginShare(share.id, 'rc-readonly-pass-123');
    assert.equal(guestAuth.mode, 'read-only');

    const forbiddenChecks = [
      {
        label: 'guest send on read-only share',
        url: `${daemon.baseUrl}/api/sessions/${encodeURIComponent(leadSessionId)}/messages`,
        method: 'POST',
        body: JSON.stringify({ text: 'unauthorized write', requestId: randomUUID() }),
      },
      {
        label: 'guest admin devices listing',
        url: `${daemon.baseUrl}/api/devices`,
        method: 'GET',
      },
      {
        label: 'guest matter creation',
        url: `${daemon.baseUrl}/api/matters`,
        method: 'POST',
        body: JSON.stringify({ title: 'Unauthorized Matter' }),
      },
    ];
    for (const check of forbiddenChecks) {
      const res = await fetch(check.url, {
        method: check.method,
        headers: {
          authorization: `Bearer ${guestAuth.token}`,
          ...(check.body ? { 'content-type': 'application/json' } : {}),
        },
        body: check.body,
      });
      assert.equal(res.status, 403, `Expected 403 for ${check.label}, got ${res.status}`);
    }

    const guestCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: 'en-US',
    });
    const guestPage = await guestCtx.newPage();
    guestPage.setDefaultTimeout(15_000);
    const guestGuard = attachPageGuards(guestPage);
    try {
      await guestPage.goto(`${daemon.baseUrl}/#share=${encodeURIComponent(share.id)}`, {
        waitUntil: 'domcontentloaded',
      });
      const pwdInput = guestPage.locator('input[type="password"]');
      await pwdInput.waitFor({ timeout: 15_000 });
      await pwdInput.fill('rc-readonly-pass-123');
      await guestPage.locator('button[type="submit"]').click();
      await guestPage
        .getByTestId('transcript')
        .getByText('Release verification lead session is ready.')
        .waitFor({ timeout: 15_000 });
      guestGuard.assertClean('readonly-share-guest');
    } finally {
      await guestCtx.close();
    }

    await page
      .getByTestId('session-row')
      .filter({ hasText: 'Release Journey Lead Session' })
      .click();
    const preRestartDraft = 'Draft retained across daemon restart';
    await page.getByTestId('reply-input').fill(preRestartDraft);
    await waitForCondition(
      async () =>
        page.evaluate(
          ([sid, expected]) =>
            Object.keys(window.localStorage).some(
              (key) =>
                key.startsWith('ai-pier.draft.') &&
                key.includes(sid) &&
                Boolean(window.localStorage.getItem(key)?.includes(expected)),
            ),
          [leadSessionId, preRestartDraft] as const,
        ),
      'pre-restart draft stored',
      5_000,
    );

    mainGuard.assertClean('pre-restart-main');
    await page.close();

    // -------------------------------------------------------------------------
    // Journey 5: Cross-restart self-healing on the exact same stateDir
    // -------------------------------------------------------------------------
    const oldPid = daemon.pid;
    const oldPort = daemon.port;
    const stopRes = await daemon.stopGracefully(10_000);
    assert.ok(stopRes.elapsedMs < 10_000, 'daemon must stop cleanly');
    assert.equal(isPidAlive(oldPid), false, 'old daemon PID must not linger after shutdown');

    daemon = await spawnIsolatedPierServe({
      repoRoot,
      stateDir,
      homeDir,
      projectDir,
      port: oldPort,
      runtimeConfig,
    });
    const restartedApi = new PierClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    const leadDetailAfter = await restartedApi.read(leadSessionId);
    assert.ok(
      leadDetailAfter.messages.some((m) =>
        m.text.includes(`Streamed reply confirmed: ${draftText}`),
      ),
      'sent conversation history must survive daemon restart',
    );

    const busyDetailAfter = await restartedApi.read(busySessionId);
    assert.ok(
      (busyDetailAfter.queuedMessages?.length ?? 0) >= 1,
      'daemon message queue must survive restart',
    );

    const wsAfter = await restartedApi.requestJson<{
      matters: Array<{ id: string }>;
      bindings: Array<{ sessionId: string; role: string; workState?: string }>;
      delegations: Array<{ id: string; doneWhen?: Array<{ text: string }> }>;
    }>('/api/matters/workspace');
    assert.ok(wsAfter.matters.some((m) => m.id === createdMatter.id));
    const leadBindingAfter = wsAfter.bindings.find((b) => b.sessionId === leadSessionId);
    assert.equal(leadBindingAfter?.role, 'coordinator');
    assert.notEqual(leadBindingAfter?.workState, 'done');
    assert.equal(
      wsAfter.delegations.find((d) => d.id === createdDelegation.id)?.doneWhen?.length,
      2,
    );

    const postPage = await mainCtx.newPage();
    postPage.setDefaultTimeout(15_000);
    const postGuard = attachPageGuards(postPage);
    await postPage.goto(
      `${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}&session=${encodeURIComponent(leadSessionId)}`,
      { waitUntil: 'domcontentloaded' },
    );
    await postPage.getByTestId('reply-input').waitFor();
    await waitForCondition(
      async () =>
        postPage.evaluate(
          (expected: string) =>
            document
              .querySelector('[data-testid="reply-input"]')
              ?.textContent?.includes(expected) ?? false,
          preRestartDraft,
        ),
      'draft restored after daemon restart',
      10_000,
    );
    postGuard.assertClean('post-restart-main');
  },
);

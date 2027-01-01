import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { QuotaExhaustionStore } from '../apps/daemon/src/quota-exhaustion.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import { createStandbyPlugin, StandbyClient } from '../plugins/standby/src/index.ts';

const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));
const screenshotDir = process.env.PIER_STANDBY_SCREENSHOT_DIR || '';

async function maybeCapture(page: import('playwright').Page, filename: string): Promise<void> {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: join(screenshotDir, filename), fullPage: false });
}

function createMockAdapter(cwd: string) {
  const sessions = new Map<string, NativeSession>();
  const providerByNativeId = new Map<string, string>();
  const failedTurns = new Set<string>();
  let seq = 0;

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const s = sessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', '会话不存在。', 404);
      return s;
    },
    async read(nativeId) {
      const s = await this.lookup(nativeId);
      const isQuotaFailed = failedTurns.has(nativeId);
      const prov = providerByNativeId.get(nativeId);
      return {
        session: s,
        ...(prov && { provider: prov }),
        ...(isQuotaFailed && {
          lastFailure: {
            kind: 'quota_exhausted' as const,
            agent: 'codex',
            providerId: 'native',
            code: 'quota_exhausted',
            detail: 'Quota exhausted for primary channel',
            retryable: false,
            observedAt: s.updatedAt,
          },
        }),
        messages: [
          {
            id: `u-${nativeId}`,
            turnId: `t-${nativeId}`,
            role: 'user',
            text: '帮我把回归测试跑完并确认发版清单。',
            at: s.updatedAt,
          },
          {
            id: `a-${nativeId}`,
            turnId: `t-${nativeId}`,
            role: 'assistant',
            text: '已接手当前进展，正在继续推进回归测试并在完成后同步结果。',
            at: s.updatedAt,
          },
        ],
        turns: [{ id: `t-${nativeId}`, status: isQuotaFailed ? 'failed' : 'completed' }],
        access: { mode: 'reply' },
      };
    },
    sessionProvider(nativeId) {
      return providerByNativeId.get(nativeId);
    },
    async create(targetCwd, _text, _images, settings) {
      seq += 1;
      const nativeId = `lead-gen-${seq + 1}`;
      const prov = settings?.provider;
      if (prov) providerByNativeId.set(nativeId, prov);
      sessions.set(nativeId, {
        nativeId,
        title: `核心研发主控 · 第${seq + 1}代`,
        cwd: targetCwd,
        ...(prov && { provider: prov }),
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId, turnId: `t-create-${seq}` };
    },
    async send(nativeId) {
      await this.lookup(nativeId);
      return { nativeId, turnId: `turn-${randomUUID().slice(0, 6)}` };
    },
  };

  sessions.set('lead-main', {
    nativeId: 'lead-main',
    title: '核心研发主控',
    cwd,
    updatedAt: new Date().toISOString(),
    activity: { state: 'idle' },
  });

  return {
    adapter,
    markQuotaFailed(nativeId: string, failed: boolean) {
      if (failed) failedTurns.add(nativeId);
      else failedTurns.delete(nativeId);
    },
  };
}

test('Auto Standby Web E2E: 3-step minimalist flow (setup -> auto failover -> manual switch -> recovery return) in 1280px & 390px light/dark', async (t) => {
  let nowMs = Date.now();
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-standby-web-'));
  const mock = createMockAdapter(stateDir);
  const service = new PierService([{ adapter: mock.adapter, source: stateDir }], () => true);
  const journal = new SendJournal(stateDir);
  const quotaExhaustions = new QuotaExhaustionStore(stateDir, { clock: () => nowMs });
  const quotaProofPlugin = {
    protocolVersion: 1 as const,
    id: 'test-quota-proof',
    name: 'Test Quota Proof',
    server(host: import('../packages/core/src/plugin.ts').PierPluginServerHost) {
      host.registerQuotaOverviewProvider?.(async () => [
        {
          deviceId: 'local',
          status: 'ready' as const,
          views: [
            {
              target: {
                deviceId: 'local',
                sourceBindingId: 'codex',
                owner: { kind: 'runtime' as const, agent: 'codex' },
                quotaScopeId: 'scope-codex',
                accountGeneration: 'gen-1',
              },
              capabilities: { active: 'supported' as const, passive: false },
              freshness: 'fresh' as const,
              connectivity: 'online' as const,
              fetchedAt: new Date(nowMs).toISOString(),
              current: {
                kind: 'available' as const,
                snapshot: {
                  version: 1 as const,
                  target: {
                    deviceId: 'local',
                    sourceBindingId: 'codex',
                    owner: { kind: 'runtime' as const, agent: 'codex' },
                    quotaScopeId: 'scope-codex',
                    accountGeneration: 'gen-1',
                  },
                  label: 'Codex',
                  observedAt: new Date(nowMs).toISOString(),
                  completeness: 'complete' as const,
                  windows: [
                    {
                      id: 'w1',
                      label: '5h',
                      metric: {
                        kind: 'percent' as const,
                        usedPercent: 20,
                        remainingPercent: 80,
                      },
                      modelMatch: { kind: 'all' as const },
                      source: 'active' as const,
                      observedAt: new Date(nowMs).toISOString(),
                      windowSeconds: 18000,
                    },
                  ],
                },
              },
            },
          ],
        },
      ]);
    },
  };
  const app = buildServer({
    service,
    journal,
    quotaExhaustions,
    webRoot: webDistDir,
    plugins: [
      createMattersPlugin({ coalesceMs: 25 }),
      createStandbyPlugin({ clock: () => nowMs }),
      quotaProofPlugin,
    ],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(api);
  const standby = new StandbyClient(api);
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });

  t.after(async () => {
    await browser.close();
    await app.close();
    quotaExhaustions.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  // Register two clean backup proxy providers
  await api.requestJson('/api/providers/backup-balanced', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      label: 'Backup Balanced',
      wireApi: 'openai-responses',
      baseUrl: 'https://balanced.example.test/v1',
      defaultModel: 'sol-balanced',
    }),
  });
  await api.requestJson('/api/providers/backup-fallback', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      label: 'Backup Fallback',
      wireApi: 'openai-responses',
      baseUrl: 'https://fallback.example.test/v1',
      defaultModel: 'sol-fallback',
    }),
  });

  const listed = (await service.list()).sessions;
  const originSessionId = listed.find((s) => s.nativeId === 'lead-main')!.id;
  const matter = await matters.createMatter({ title: 'Core Release' });
  await matters.assignSessionMatter(matter.id, {
    sessionId: originSessionId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const attachErrorListeners = (page: import('playwright').Page, label: string) => {
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
        consoleErrors.push(`[${label}] ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => pageErrors.push(`[${label}] ${err.message}`));
  };

  // --- STEP 1: Desktop 1280x800 Light — Setup in Plugin Settings ---
  const setupCtx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
  });
  const setupPage = await setupCtx.newPage();
  attachErrorListeners(setupPage, 'desktop-setup');
  await setupPage.addInitScript(() => {
    localStorage.setItem('pier.theme', 'light');
    localStorage.setItem('pier.locale', 'zh');
  });

  await setupPage.goto(
    `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(originSessionId)}`,
    { waitUntil: 'domcontentloaded' },
  );

  // Verify idle session has ZERO standby thread banner (0px invisible when not on duty)
  await setupPage
    .locator('[data-testid="reply-input"]')
    .first()
    .waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await setupPage.locator('[data-testid="standby-duty-banner"]').count(), 0);
  assert.equal(await setupPage.locator('[data-testid="standby-recovered-banner"]').count(), 0);

  // Navigate to Plugins -> Auto Standby Configure
  const pluginsNav = setupPage
    .locator('button, a')
    .filter({ hasText: /插件|Plugins/ })
    .first();
  await pluginsNav.click();
  const standbyRow = setupPage.locator('[data-testid="plugin-standby"]');
  await standbyRow.waitFor({ state: 'visible', timeout: 10_000 });
  await standbyRow
    .locator('button')
    .filter({ hasText: /配置|Configure/ })
    .click();

  const settingsPanel = setupPage.locator('[data-testid="standby-settings-panel"]');
  await settingsPanel.waitFor({ state: 'visible', timeout: 10_000 });

  // Toggle master switch ON
  const masterToggle = setupPage.locator('[data-testid="standby-master-toggle"]');
  await masterToggle.click();
  await setupPage.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="standby-master-toggle"]')
        ?.getAttribute('aria-checked') === 'true',
  );

  // Expand collapsed legacy backup channel pool and add Backup Balanced (#1) and Backup Fallback (#2)
  const legacyPoolDetails = setupPage.locator('[data-testid="standby-legacy-pool-details"]');
  if ((await legacyPoolDetails.getAttribute('open')) === null) {
    await legacyPoolDetails.locator('summary').click();
  }
  await setupPage.locator('[data-testid="standby-add-channel-btn"]').click();
  await setupPage.locator('[data-testid="standby-pick-codex:backup-balanced"]').click();
  await setupPage.locator('[data-testid="standby-pool-item-1"]').waitFor({ state: 'visible' });

  await setupPage.locator('[data-testid="standby-add-channel-btn"]').click();
  await setupPage.locator('[data-testid="standby-pick-codex:backup-fallback"]').click();
  await setupPage.locator('[data-testid="standby-pool-item-2"]').waitFor({ state: 'visible' });

  // Verify zero horizontal overflow in settings
  const setupOverflow = await setupPage.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(setupOverflow <= 2, `desktop-setup overflow ${setupOverflow}px`);
  await maybeCapture(setupPage, 'standby-e2e-desktop-setup.png');
  await setupCtx.close();

  // --- STEP 2: Trigger passive quota exhaustion -> Auto failover -> Verify amber banner & capsule & manual switch ---
  mock.markQuotaFailed('lead-main', true);
  quotaExhaustions.record({
    agent: 'codex',
    providerId: 'native',
    code: 'quota_exhausted',
    nowMs,
  });

  // Poll briefly for passive event-driven handover to persist active duty
  let standbySessionId = '';
  for (let i = 0; i < 30; i++) {
    const st = await standby.getStatus();
    if (st.activeDuties.length > 0) {
      standbySessionId = st.activeDuties[0]!.standbySessionId;
      break;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.ok(standbySessionId, 'passive quota exhaustion should create standby duty');

  const dutyCtx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
  });
  const dutyPage = await dutyCtx.newPage();
  attachErrorListeners(dutyPage, 'desktop-duty');
  await dutyPage.addInitScript(() => {
    localStorage.setItem('pier.theme', 'light');
    localStorage.setItem('pier.locale', 'zh');
  });

  await dutyPage.goto(
    `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(standbySessionId)}`,
    { waitUntil: 'domcontentloaded' },
  );

  const dutyBanner = dutyPage.locator('[data-testid="standby-duty-banner"]');
  await dutyBanner.waitFor({ state: 'visible', timeout: 10_000 });
  // V5: Core native SessionGroupSwitcher owns the topbar switcher pill (zero duplicate standby capsule)
  const groupSwitcher = dutyPage.locator('[data-testid="session-group-switcher"]');
  await groupSwitcher.waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await dutyPage.locator('[data-testid="standby-compact-capsule"]').count(), 0);
  assert.equal(await dutyPage.locator('[data-standby-capsule="true"]').count(), 0);

  const dutyOverflow = await dutyPage.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(dutyOverflow <= 2, `desktop-duty overflow ${dutyOverflow}px`);
  await maybeCapture(dutyPage, 'standby-e2e-desktop-duty.png');

  // Manually switch to Backup Fallback (#2) via ThreadBanner inline picker
  await dutyPage.locator('[data-testid="standby-banner-switch-other"]').click();
  await dutyPage.locator('[data-testid="standby-banner-picker"]').waitFor({ state: 'visible' });
  const switchDone = dutyPage.waitForResponse(
    (res) => res.url().includes('/api/plugins/standby/switch') && res.status() === 200,
  );
  await dutyPage
    .locator('[data-testid="standby-banner-picker"] button')
    .filter({ hasText: /Backup Fallback|sol-fallback/ })
    .first()
    .click();
  const switchRes = await switchDone;
  const switchedBody = (await switchRes.json()) as { newSessionId: string };
  standbySessionId = switchedBody.newSessionId;
  await dutyPage.waitForFunction(
    (sid) =>
      window.location.hash.includes(encodeURIComponent(sid)) || window.location.hash.includes(sid),
    standbySessionId,
    { timeout: 10_000 },
  );
  await dutyCtx.close();

  // --- STEP 3: Advance past 30m hysteresis & trigger origin recovery -> Verify green 1-line banner & mobile 390px light/dark & return ---
  mock.markQuotaFailed('lead-main', false);
  nowMs += 35 * 60_000;
  quotaExhaustions.clear('codex', 'native', 'turn_succeeded', nowMs);
  for (let i = 0; i < 30; i++) {
    const st = await standby.getStatus();
    if (st.activeDuties[0]?.status === 'origin_recovered') break;
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.equal((await standby.getStatus()).activeDuties[0]?.status, 'origin_recovered');

  // Mobile 390x844 Light
  const mobLightCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: 'light',
  });
  const mobLightPage = await mobLightCtx.newPage();
  attachErrorListeners(mobLightPage, 'mobile-390-light');
  await mobLightPage.addInitScript(() => {
    localStorage.setItem('pier.theme', 'light');
    localStorage.setItem('pier.locale', 'zh');
  });
  await mobLightPage.goto(
    `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(standbySessionId)}`,
    { waitUntil: 'domcontentloaded' },
  );
  await mobLightPage
    .locator('[data-testid="standby-recovered-banner"]')
    .waitFor({ state: 'visible', timeout: 10_000 });
  const mobLightOverflow = await mobLightPage.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(mobLightOverflow <= 2, `mobile-390-light overflow ${mobLightOverflow}px`);
  await maybeCapture(mobLightPage, 'standby-e2e-mobile-390-light.png');
  await mobLightCtx.close();

  // Mobile 390x844 Dark
  const mobDarkCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: 'dark',
  });
  const mobDarkPage = await mobDarkCtx.newPage();
  attachErrorListeners(mobDarkPage, 'mobile-390-dark');
  await mobDarkPage.addInitScript(() => {
    localStorage.setItem('pier.theme', 'dark');
    localStorage.setItem('pier.locale', 'zh');
  });
  await mobDarkPage.goto(
    `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(standbySessionId)}`,
    { waitUntil: 'domcontentloaded' },
  );
  await mobDarkPage
    .locator('[data-testid="standby-recovered-banner"]')
    .waitFor({ state: 'visible', timeout: 10_000 });
  // Open Core native SessionGroupSwitcher drawer and verify Recovered badge on origin row
  const mobSwitcher = mobDarkPage.locator('[data-testid="session-group-switcher"]');
  await mobSwitcher.waitFor({ state: 'visible', timeout: 10_000 });
  await mobSwitcher.click();
  await mobDarkPage
    .locator('[data-testid="session-group-menu-content"]')
    .waitFor({ state: 'visible', timeout: 5_000 });
  assert.match(
    (await mobDarkPage
      .locator(`[data-testid="session-group-plugin-badge-${originSessionId}"]`)
      .textContent()) ?? '',
    /已恢复/,
  );
  const mobDarkOverflow = await mobDarkPage.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(mobDarkOverflow <= 2, `mobile-390-dark overflow ${mobDarkOverflow}px`);
  await maybeCapture(mobDarkPage, 'standby-e2e-mobile-390-dark.png');
  await mobDarkCtx.close();

  // Desktop 1280x800 Dark — verify green recovery banner and click "切回原号"
  const darkReturnCtx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'dark',
  });
  const darkReturnPage = await darkReturnCtx.newPage();
  attachErrorListeners(darkReturnPage, 'desktop-return-dark');
  await darkReturnPage.addInitScript(() => {
    localStorage.setItem('pier.theme', 'dark');
    localStorage.setItem('pier.locale', 'zh');
  });
  await darkReturnPage.goto(
    `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(standbySessionId)}`,
    { waitUntil: 'domcontentloaded' },
  );
  const recoveredBanner = darkReturnPage.locator('[data-testid="standby-recovered-banner"]');
  await recoveredBanner.waitFor({ state: 'visible', timeout: 10_000 });
  assert.match((await recoveredBanner.textContent()) ?? '', /额度已恢复/);
  await darkReturnPage
    .locator('[data-testid="standby-dismiss-return-btn"]')
    .waitFor({ state: 'visible' });

  const darkOverflow = await darkReturnPage.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(darkOverflow <= 2, `desktop-return-dark overflow ${darkOverflow}px`);
  await maybeCapture(darkReturnPage, 'standby-e2e-desktop-return-dark.png');

  // Click "切回原号" -> returns to original channel & clears active duties
  const returnDone = darkReturnPage.waitForResponse(
    (res) => res.url().includes('/api/plugins/standby/return') && res.status() === 200,
  );
  await darkReturnPage.locator('[data-testid="standby-return-btn"]').click();
  await returnDone;
  await recoveredBanner.waitFor({ state: 'detached', timeout: 10_000 });

  const finalStatus = await standby.getStatus();
  assert.equal(finalStatus.activeDuties.length, 0, 'active duties must be cleared after return');
  assert.equal(finalStatus.duties[0]?.status, 'returned');

  await darkReturnCtx.close();
  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
});

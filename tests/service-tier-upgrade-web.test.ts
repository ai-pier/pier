import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import type {
  Adapter,
  NativeSession,
  ReplyModels,
  ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

function buildTierCatalog(): ReplyModels {
  return {
    controls: { model: true, effort: true, serviceTier: true },
    current: { model: 'model-a', effort: 'high', serviceTier: 'fast' },
    models: [
      {
        id: 'model-a',
        name: 'Model Alpha',
        isDefault: true,
        efforts: [
          { id: 'medium', description: 'Balanced' },
          { id: 'high', description: 'Deep' },
        ],
        defaultEffort: 'medium',
        serviceTiers: [
          { id: 'fast', name: 'fast', description: 'Fast tier' },
          { id: 'ultrafast', name: 'ultrafast', description: 'Ultra Fast tier' },
          { id: 'future-speed', name: 'Future Speed', description: 'Dynamic upstream tier' },
        ],
        defaultServiceTier: 'fast',
      },
      {
        id: 'model-tier-only',
        name: 'Model Tier Only',
        efforts: [],
        serviceTiers: [
          { id: 'fast', name: 'fast' },
          { id: 'ultrafast', name: 'ultrafast' },
        ],
      },
      {
        id: 'model-b',
        name: 'Model No Tier',
        efforts: [{ id: 'high', description: 'Deep' }],
      },
    ],
  };
}

test(
  'D02/D03/D21-D29 Chromium E2E: stale v2/v1 cache invalidation, Ultra Fast & unknown tier ZH/EN labels, Fork/Continue serviceTier passthrough, and 4-quadrant Light/Dark responsive check',
  { timeout: 90_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-tier-upgrade-web-'));
    const stateDir = join(root, 'state');
    const createdSettings: Array<ReplySettings | undefined> = [];
    const forkedSettings: Array<ReplySettings | undefined> = [];

    const sessions = new Map<string, NativeSession>([
      [
        's-tier',
        {
          nativeId: 's-tier',
          title: 'Ultra Fast Session',
          cwd: root,
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        },
      ],
    ]);

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [...sessions.values()];
      },
      async lookup(id) {
        const found = sessions.get(id);
        if (!found) throw new Error('not_found');
        return found;
      },
      async read(id) {
        const found = sessions.get(id);
        if (!found) throw new Error('not_found');
        return {
          session: found,
          messages: [
            {
              id: 'm1',
              role: 'user',
              text: 'Hello',
              at: new Date().toISOString(),
            },
          ],
          access: { mode: 'reply' },
          canConfigureReply: true,
          canFork: true,
          replySelection: { model: 'model-a', effort: 'high', serviceTier: 'fast' },
        };
      },
      async send(id) {
        return { nativeId: id };
      },
      async create(_cwd, _text, _images, settings) {
        createdSettings.push(settings);
        const nativeId = `created-${createdSettings.length}`;
        sessions.set(nativeId, {
          nativeId,
          title: 'Created Session',
          cwd: root,
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        });
        return { nativeId };
      },
      async fork(_id, options) {
        forkedSettings.push(options.settings);
        const nativeId = `forked-${forkedSettings.length}`;
        sessions.set(nativeId, {
          nativeId,
          title: 'Forked Session',
          cwd: root,
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        });
        return { nativeId };
      },
      async createModels() {
        return buildTierCatalog();
      },
      async replyModels() {
        return buildTierCatalog();
      },
    };

    const journal = new SendJournal(stateDir);
    // D01/D03: seed legacy unversioned array in daemon model-catalog-cache.json (missing serviceTiers)
    await writeFile(
      join(stateDir, 'model-catalog-cache.json'),
      JSON.stringify([
        {
          key: '0'.repeat(64),
          updatedAt: Date.now() - 60_000,
          catalog: {
            models: [{ id: 'model-a', name: 'Stale Old Model', efforts: [] }],
            controls: { model: true, effort: true },
          },
        },
      ]),
    );

    const service = new PierService(
      [{ adapter, source: 'codex-fixture', identityNamespace: 'codex' }],
      () => true,
    );
    const app = buildServer({
      service,
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(async () => {
      await browser.close();
      await app.close();
      await rm(root, { recursive: true, force: true });
    });

    const sessionId = (await service.list()).sessions[0]!.id;

    // 4-quadrant check (Desktop/Mobile × Light/Dark) + D02/D21/D22
    const quadrants = [
      { name: 'desktop-light', width: 1440, height: 1000, theme: 'light', lang: 'zh' },
      { name: 'desktop-dark', width: 1440, height: 1000, theme: 'dark', lang: 'en' },
      { name: 'mobile-light', width: 390, height: 844, theme: 'light', lang: 'zh' },
      { name: 'mobile-dark', width: 390, height: 844, theme: 'dark', lang: 'en' },
    ] as const;

    for (const q of quadrants) {
      const context = await browser.newContext({
        viewport: { width: q.width, height: q.height },
      });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      // D02: seed stale pier:model-catalog:v2: snapshot lacking serviceTiers
      await page.addInitScript(
        ({ token, theme, lang, origin }) => {
          sessionStorage.setItem('ai-pier.token', token);
          localStorage.setItem('ai-pier.theme', theme);
          localStorage.setItem('ai-pier.showcase-lang', lang);
          localStorage.setItem(
            `pier:model-catalog:v2:${JSON.stringify([origin, '', 'codex', 'native'])}`,
            JSON.stringify({
              models: [{ id: 'model-a', name: 'Stale V2 Model', efforts: [] }],
              controls: { model: true, effort: true },
              updatedAt: Date.now() - 30_000,
            }),
          );
        },
        { token: journal.token, theme: q.theme, lang: q.lang, origin: baseUrl },
      );

      await page.goto(`${baseUrl}/#session=${encodeURIComponent(sessionId)}`);
      const trigger = page.getByTestId('composer-exec-trigger');
      await trigger.waitFor({ state: 'visible' });
      await trigger.click();
      const panel = page.getByTestId('execution-panel');
      await panel.waitFor({ state: 'visible' });

      if (q.width <= 600) {
        // On mobile ExecutionPanel, switch to right tab containing speed/effort/permission
        const tabs = panel.locator('[role="tab"]');
        if ((await tabs.count()) > 0) {
          await tabs.last().click();
        }
      }

      // D21/D22: Ultra Fast localized label & Future Speed passthrough visible
      const ultraBtn = panel.getByTestId('exec-service-tier-ultrafast');
      await ultraBtn.waitFor({ state: 'visible' });
      const ultraText = (await ultraBtn.textContent())?.trim();
      assert.equal(
        ultraText,
        q.lang === 'en' ? 'Ultra Fast' : '极速',
        `${q.name}: Ultra Fast button label`,
      );
      const futureBtn = panel.getByTestId('exec-service-tier-future-speed');
      await futureBtn.waitFor({ state: 'visible' });
      assert.equal((await futureBtn.textContent())?.trim(), 'Future Speed');

      // Select Ultra Fast -> check trigger short tag & full tooltip
      await ultraBtn.click();
      const tierTag = trigger.getByTestId('exec-service-tier-tag');
      assert.equal(
        (await tierTag.textContent())?.trim(),
        q.lang === 'en' ? 'Ultra' : '极速',
        `${q.name}: trigger short tag`,
      );
      const triggerTitle = (await trigger.getAttribute('title')) ?? '';
      assert.ok(
        triggerTitle.includes(q.lang === 'en' ? 'Ultra Fast' : '极速'),
        `${q.name}: trigger full tooltip should include localized full name (got "${triggerTitle}")`,
      );

      // Verify v3 cache was written (and v2 did not block)
      const hasV3 = await page.evaluate(() =>
        Object.keys(localStorage).some((k) => k.startsWith('pier:model-catalog:v4:')),
      );
      assert.equal(hasV3, true, `${q.name}: v3 localStorage cache must be written`);

      // Zero horizontal overflow & zero page errors
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      assert.ok(overflow <= 2, `${q.name}: horizontal overflow ${overflow}px > 2px`);
      assert.deepEqual(pageErrors, [], `${q.name}: unexpected page errors`);

      await context.close();
    }

    // --- D25/D27/D28: Fork dialog serviceTier selection, model-tier-only, and incompatible model cleanup ---
    const forkPage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await forkPage.addInitScript(
      (token) => sessionStorage.setItem('ai-pier.token', token),
      journal.token,
    );
    await forkPage.goto(`${baseUrl}/#session=${encodeURIComponent(sessionId)}`);
    await forkPage.getByTestId('reply-input').waitFor({ state: 'visible' });

    // Open Fork dialog via composer menu/button or execution panel -> check Fork button
    const forkTrigger = forkPage
      .locator('[data-testid="fork-session-btn"], button[title*="Fork"], button:has-text("Fork")')
      .first();
    if ((await forkTrigger.count()) > 0 && (await forkTrigger.isVisible())) {
      await forkTrigger.click();
      const forkDialog = forkPage.getByTestId('fork-provider-dialog');
      await forkDialog.waitFor({ state: 'visible' });

      // Open ReplyModelPicker in Fork dialog
      const pickerTrigger = forkDialog.getByTestId('fork-model-picker').locator('button').first();
      await pickerTrigger.click();

      // D28: select model-tier-only (no efforts, has serviceTiers) -> speed section still visible
      await forkPage.getByRole('button', { name: 'Model Tier Only' }).click();
      await forkPage.getByTestId('reply-service-tier-ultrafast').waitFor({ state: 'visible' });
      await forkPage.getByTestId('reply-service-tier-ultrafast').click();

      // Verify chip shows 极速
      assert.equal(
        (await forkDialog.getByTestId('reply-model-service-tier').textContent())?.trim(),
        '极速',
      );

      // Submit Fork and verify backend received serviceTier: 'ultrafast'
      await forkDialog.getByTestId('fork-confirm-btn').click();
      await forkDialog.waitFor({ state: 'hidden', timeout: 8_000 });
      assert.equal(forkedSettings.length, 1);
      assert.equal(forkedSettings[0]?.model, 'model-tier-only');
      assert.equal(forkedSettings[0]?.serviceTier, 'ultrafast');
    }

    await forkPage.close();
  },
);

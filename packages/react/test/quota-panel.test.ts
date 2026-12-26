import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const reactDir = resolve(import.meta.dirname, '..');

test('PierQuotaPanel renders resetting labels cleanly in zh/en, filters unsupported noise, and links dual-owner merged sessions', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'pier-quota-panel-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const outFile = join(workDir, 'quota-panel-harness.mjs');
  const contents = `
    import { renderToStaticMarkup } from 'react-dom/server';
    import type { QuotaOverviewItem, Session } from '@ai-pier/core';
    import {
      deriveHudEntries,
      summarizeQuotaOverview,
      type HudQuotaAccount,
      type QuotaOverviewSnapshot,
    } from '@ai-pier/sdk';
    import { PierQuotaPanel } from './src/primitives/PierQuotaPanel.tsx';

    const now = Date.parse('2026-12-26T00:30:00.000Z');

    export function renderResetEdgeCases(locale: 'zh' | 'en') {
      const account: HudQuotaAccount = {
        key: 'dev-1|b1|s1',
        deviceId: 'dev-1',
        deviceStatus: 'ready',
        owner: { kind: 'runtime', agent: 'codex' },
        owners: [{ kind: 'runtime', agent: 'codex' }],
        label: 'Codex Primary',
        availability: 'available',
        freshness: 'fresh',
        connectivity: 'online',
        exhausted: true,
        remainingPercent: 0,
        cooldownUntil: '2026-12-26T00:30:00.000Z',
        cooldownInMs: 0,
        cooldownLabel: locale === 'en' ? 'resetting' : '即将重置',
        windows: [
          {
            id: 'w-zero',
            label: '5h Window',
            remainingPercent: 98.4,
            usedPercent: 1.6,
            unlimited: false,
            exhausted: false,
            optional: false,
            resetInMs: 0,
            resetLabel: locale === 'en' ? 'resetting' : '即将重置',
          },
          {
            id: 'w-future',
            label: 'Weekly Window',
            remainingPercent: 50,
            usedPercent: 50,
            unlimited: false,
            exhausted: false,
            optional: false,
            resetInMs: 300_000,
            resetLabel: locale === 'en' ? '5m 00s' : '5分00秒',
          },
        ],
      };
      const snapshot: QuotaOverviewSnapshot = {
        phase: 'ready',
        items: [],
        accounts: [account],
        exhaustedCount: 1,
        unsupportedCount: 0,
        quotaAvailable: true,
        quotaHasProvider: true,
        supportedChannelCount: 1,
        paused: false,
        now,
      };
      return renderToStaticMarkup(<PierQuotaPanel snapshot={snapshot} locale={locale} />);
    }

    export function renderMergedOverview() {
      const resetsAt = '2026-12-26T00:45:00.000Z';
      const observedAt = '2026-12-26T00:25:00.000Z';
      const items: QuotaOverviewItem[] = [
        {
          deviceId: 'dev-1',
          status: 'ready',
          views: [
            {
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'unsup.b1',
                quotaScopeId: 'scope-unsup',
                accountGeneration: 'g0',
                owner: { kind: 'provider', providerId: 'noise-gateway' },
              },
              capabilities: { passive: false, active: 'unsupported' },
              current: { kind: 'unavailable', reason: 'unsupported' },
              freshness: 'stale',
              connectivity: 'online',
            },
            {
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'agy-app.b1',
                quotaScopeId: 'scope-shared',
                accountGeneration: 'g1',
                owner: { kind: 'runtime', agent: 'agy-app' },
              },
              capabilities: { passive: false, active: 'supported' },
              current: {
                kind: 'available',
                snapshot: {
                  version: 1,
                  target: {
                    deviceId: 'dev-1',
                    sourceBindingId: 'agy-app.b1',
                    quotaScopeId: 'scope-shared',
                    accountGeneration: 'g1',
                    owner: { kind: 'runtime', agent: 'agy-app' },
                  },
                  label: 'Agy App',
                  observedAt: '2026-12-26T00:20:00.000Z',
                  completeness: 'complete',
                  windows: [
                    {
                      id: 'w-5h',
                      label: '5h Window',
                      modelMatch: { kind: 'all' },
                      metric: { kind: 'percent', remainingPercent: 0, usedPercent: 100 },
                      resetsAt,
                      observedAt: '2026-12-26T00:20:00.000Z',
                      source: 'active',
                      state: 'exhausted',
                    },
                  ],
                },
              },
              freshness: 'fresh',
              connectivity: 'online',
            },
            {
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'agy.b2',
                quotaScopeId: 'scope-shared',
                accountGeneration: 'g1',
                owner: { kind: 'runtime', agent: 'agy' },
              },
              capabilities: { passive: false, active: 'supported' },
              current: {
                kind: 'available',
                snapshot: {
                  version: 1,
                  target: {
                    deviceId: 'dev-1',
                    sourceBindingId: 'agy.b2',
                    quotaScopeId: 'scope-shared',
                    accountGeneration: 'g1',
                    owner: { kind: 'runtime', agent: 'agy' },
                  },
                  label: 'Agy CLI',
                  observedAt,
                  completeness: 'complete',
                  windows: [
                    {
                      id: 'w-5h',
                      label: '5h Window',
                      modelMatch: { kind: 'all' },
                      metric: { kind: 'percent', remainingPercent: 0, usedPercent: 100 },
                      resetsAt,
                      observedAt,
                      source: 'active',
                      state: 'exhausted',
                    },
                  ],
                },
              },
              freshness: 'fresh',
              connectivity: 'online',
            },
          ],
        },
      ];

      const sessions: Session[] = [
        {
          id: 's-app',
          nativeId: 's-app',
          title: 'App Cooldown Task',
          cwd: '/tmp/app',
          updatedAt: observedAt,
          agent: 'agy-app',
          activity: { state: 'idle', since: observedAt },
        },
        {
          id: 's-cli',
          nativeId: 's-cli',
          title: 'CLI Cooldown Task',
          cwd: '/tmp/cli',
          updatedAt: observedAt,
          agent: 'agy',
          activity: { state: 'idle', since: observedAt },
        },
      ];

      const entries = deriveHudEntries({
        sessions,
        readCursors: {},
        quotaItems: items,
        now,
        localDeviceId: 'dev-1',
      });
      const summary = summarizeQuotaOverview(items, now, 'zh');
      const snapshot: QuotaOverviewSnapshot = {
        ...summary,
        phase: 'ready',
        items,
        quotaAvailable: true,
        quotaHasProvider: true,
        supportedChannelCount: 2,
        paused: false,
        now,
      };
      return {
        html: renderToStaticMarkup(
          <PierQuotaPanel
            snapshot={snapshot}
            sessions={entries}
            localDeviceId="dev-1"
            locale="zh"
          />,
        ),
        accountCount: summary.accounts.length,
        unsupportedCount: summary.unsupportedCount,
      };
    }
  `;

  await build({
    stdin: { contents, resolveDir: reactDir, loader: 'tsx' },
    outfile: outFile,
    absWorkingDir: reactDir,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    banner: {
      js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`,
    },
  });

  const mod = (await import(pathToFileURL(outFile).href)) as {
    renderResetEdgeCases: (locale: 'zh' | 'en') => string;
    renderMergedOverview: () => {
      html: string;
      accountCount: number;
      unsupportedCount: number | undefined;
    };
  };

  const zhHtml = mod.renderResetEdgeCases('zh');
  assert.doesNotMatch(zhHtml, /即将重置后重置/);
  assert.doesNotMatch(zhHtml, /冷却 即将重置/);
  assert.match(zhHtml, /98\.4% · 即将重置/);
  assert.match(zhHtml, /50% · 5分00秒后重置/);
  assert.match(zhHtml, /data-status="cooldown">即将重置</);

  const enHtml = mod.renderResetEdgeCases('en');
  assert.doesNotMatch(enHtml, /resets resetting/i);
  assert.doesNotMatch(enHtml, /Reset resetting/i);
  assert.match(enHtml, /98\.4% · resetting/);
  assert.match(enHtml, /50% · resets 5m 00s/);
  assert.match(enHtml, /data-status="cooldown">Resetting</);

  const merged = mod.renderMergedOverview();
  assert.equal(merged.accountCount, 1);
  assert.equal(merged.unsupportedCount, 1);
  assert.doesNotMatch(merged.html, /noise-gateway/);
  assert.equal((merged.html.match(/class="pier-hud-qpanel-card"/g) ?? []).length, 1);
  assert.match(merged.html, /App Cooldown Task/);
  assert.match(merged.html, /CLI Cooldown Task/);
});

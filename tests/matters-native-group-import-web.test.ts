import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';

async function bundleHarness(): Promise<{ js: string; css: string }> {
  const [jsRes, cssRes] = await Promise.all([
    build({
      stdin: {
        contents: `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
          import { ImportGroupsModal } from './src/web/ImportGroupsModal.tsx';

          const params = new URLSearchParams(window.location.search);
          const isEn = params.get('lang') === 'en';
          const importedSet = new Set();
          let importCalls = [];

          const fakeClient = {
            async listNativeGroups({ includeDirectories } = {}) {
              const groups = [
                {
                  groupKey: 'codex:section:sec_release',
                  source: 'native',
                  agent: 'codex',
                  kind: 'section',
                  name: 'Release Ops & Verification Pipeline',
                  sessionCount: 4,
                  unassignedCount: importedSet.has('codex:section:sec_release') ? 0 : 3,
                  ...(importedSet.has('codex:section:sec_release') && {
                    alreadyImportedMatterId: 'matter-rel-1',
                  }),
                  suggestedCwd: '/workspace/very/long/repository/path/ai-pier-core',
                  sampleSessions: [
                    { id: 'codex.p1.s1', title: 'Audit release scripts and lockfiles', updatedAt: '2026-12-22T12:00:00.000Z' },
                    { id: 'codex.p1.s2', title: 'Check mobile viewport layout regressions', updatedAt: '2026-12-22T11:30:00.000Z' },
                  ],
                },
              ];
              if (includeDirectories) {
                groups.push({
                  groupKey: 'codex:folder:/workspace/billing',
                  source: 'directory',
                  agent: 'codex',
                  kind: 'folder',
                  name: 'billing',
                  sessionCount: 2,
                  unassignedCount: 2,
                  suggestedCwd: '/workspace/billing',
                  sampleSessions: [
                    { id: 'codex.p1.b1', title: 'Invoice retry idempotency', updatedAt: '2026-12-22T10:00:00.000Z' },
                  ],
                });
              }
              return { groups, totalSessions: 6, includeDirectories: Boolean(includeDirectories) };
            },
            async importNativeGroups(input) {
              importCalls.push(input);
              for (const k of input.groupKeys || []) importedSet.add(k);
              return {
                dryRun: false,
                createdMatters: (input.groupKeys || []).length,
                reusedMatters: 0,
                assignedSessions: 3,
                skippedSessions: 1,
                startedHabitLearners: 0,
                items: (input.groupKeys || []).map((key) => ({
                  groupKey: key,
                  source: 'native',
                  agent: 'codex',
                  kind: 'section',
                  name: 'Release Ops & Verification Pipeline',
                  action: 'create',
                  matterId: 'matter-rel-1',
                  matterTitle: 'Release Ops & Verification Pipeline',
                  assignedCount: 3,
                  skippedCount: 1,
                  assignedSessionIds: ['codex.p1.s1'],
                  ...(input.learnHabits && {
                    habitLearningError: 'Coordinator runtime unavailable',
                  }),
                })),
              };
            },
          };

          window.__getImportCalls = () => importCalls;
          const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
          createRoot(document.getElementById('root')).render(
            React.createElement(
              QueryClientProvider,
              { client: queryClient },
              React.createElement(ImportGroupsModal, {
                client: fakeClient,
                runtimes: [
                  { id: 'codex', label: 'Codex', canCreate: true },
                  { id: 'claude', label: 'Claude Code', canCreate: true },
                ],
                isEn,
                onClose: () => {},
                onImported: () => {},
              }),
            ),
          );
        `,
        resolveDir: new URL('../plugins/matters', import.meta.url).pathname,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
    }),
    build({
      entryPoints: [new URL('../plugins/matters/src/web/bundle.css', import.meta.url).pathname],
      bundle: true,
      write: false,
    }),
  ]);
  return {
    js: Buffer.from(jsRes.outputFiles[0].contents).toString('utf8'),
    css: Buffer.from(cssRes.outputFiles[0].contents).toString('utf8'),
  };
}

function makeHtml(theme: 'light' | 'dark', css: string, js: string): string {
  const vars =
    theme === 'dark'
      ? `--bg-surface:#161922;--bg-elevated:#1d2230;--bg-subtle:#141821;--bg-rail:#12151e;--bg-hover:#252b3b;--bg-overlay:rgba(0,0,0,0.6);--ink-primary:#f1f5f9;--ink-muted:#94a3b8;--border-subtle:#283042;--border-default:#364156;--border-strong:#475569;--accent:#60a5fa;--accent-ink:#0b1220;`
      : `--bg-surface:#ffffff;--bg-elevated:#ffffff;--bg-subtle:#f8fafc;--bg-rail:#f1f5f9;--bg-hover:#e2e8f0;--bg-overlay:rgba(15,23,42,0.45);--ink-primary:#0f172a;--ink-muted:#64748b;--border-subtle:#e2e8f0;--border-default:#cbd5e1;--border-strong:#94a3b8;--accent:#2563eb;--accent-ink:#ffffff;`;
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{${vars}}*{box-sizing:border-box}html,body{margin:0;padding:0;background:var(--bg-surface);color:var(--ink-primary);font-family:system-ui,sans-serif}</style>
<style>${css}</style></head>
<body data-pier-theme="${theme}"><div id="root"></div><script>${js}</script></body></html>`;
}

async function assertCleanLayoutAndControls(
  page: Page,
  viewportWidth: number,
  options: { checkNoInitialFocus?: boolean } = {},
) {
  await page.waitForSelector('[data-testid="matter-import-group-card"]');

  // Zero native <select> or <datalist>, and no text-input autofocus on open (mobile keyboard safety).
  const audit = await page.evaluate(() => {
    const dialog = document.querySelector('[data-testid="matter-import-groups-modal"]');
    const rect = dialog ? dialog.getBoundingClientRect() : null;
    const active = document.activeElement as HTMLInputElement | null;
    const activeTag = active?.tagName ?? '';
    const activeType = activeTag === 'INPUT' ? (active?.type ?? '') : '';
    return {
      nativeSelects: document.querySelectorAll('select').length,
      datalists: document.querySelectorAll('datalist').length,
      activeTag,
      activeType,
      docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      dialogOverflow: dialog ? dialog.scrollWidth > dialog.clientWidth + 1 : true,
      dialogRight: rect ? rect.right : 9999,
      viewportWidth: window.innerWidth,
    };
  });

  assert.equal(audit.nativeSelects, 0, 'Must never render native <select>');
  assert.equal(audit.datalists, 0, 'Must never render native <datalist>');
  if (options.checkNoInitialFocus) {
    assert.notEqual(audit.activeTag, 'INPUT', 'Must never autofocus input on open');
    assert.notEqual(audit.activeTag, 'TEXTAREA', 'Must never autofocus textarea on open');
  } else {
    assert.notEqual(audit.activeType, 'text', 'Must never focus text input unexpectedly');
    assert.notEqual(audit.activeType, 'search', 'Must never focus search input unexpectedly');
    assert.notEqual(audit.activeTag, 'TEXTAREA', 'Must never focus textarea unexpectedly');
  }
  assert.equal(audit.docOverflow, false, `Document overflowed horizontally at ${viewportWidth}px`);
  assert.equal(audit.dialogOverflow, false, `Dialog overflowed horizontally at ${viewportWidth}px`);
  assert.ok(audit.dialogRight <= viewportWidth + 1, 'Dialog must fit inside viewport width');
}

test(
  'ImportGroupsModal renders cleanly in light/dark at desktop & 390px mobile without native select or overflow',
  { timeout: 90_000 },
  async (t) => {
    const { js, css } = await bundleHarness();
    const browser: Browser = await chromium.launch({ headless: true });
    t.after(async () => {
      await browser.close();
    });

    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [
        { width: 1280, height: 800 },
        { width: 390, height: 844 },
      ]) {
        const context = await browser.newContext({ viewport });
        const page = await context.newPage();
        await page.setContent(makeHtml(theme, css, js), { waitUntil: 'load' });
        await assertCleanLayoutAndControls(page, viewport.width, { checkNoInitialFocus: true });

        // Toggle "Include project folders" -> second card appears.
        await page.click('[data-testid="matter-import-include-dirs"]');
        await page.waitForFunction(
          () => document.querySelectorAll('[data-testid="matter-import-group-card"]').length === 2,
        );

        // Toggle habit learning -> custom PierSelect appears (still zero native <select>!).
        await page.click('[data-testid="matter-import-learn-habits"]');
        await page.waitForSelector('[data-testid="matter-import-coordinator-agent"]');
        assert.equal(await page.locator('select').count(), 0);
        await assertCleanLayoutAndControls(page, viewport.width);

        // Pick history preset 20 and trigger import -> summary banner + Imported badge appear.
        await page.click('[data-testid="matter-import-max-sessions-20"]');
        await page.click('[data-testid="matter-import-submit"]');
        await page.waitForSelector('[data-testid="matter-import-summary"]');
        await page.waitForSelector('[data-testid="matter-import-habit-errors"]');
        const isPartial = await page
          .locator('[data-testid="matter-import-summary"]')
          .getAttribute('data-partial');
        assert.equal(isPartial, 'true');
        const errText = await page
          .locator('[data-testid="matter-import-habit-errors"]')
          .innerText();
        assert.match(errText, /Coordinator runtime unavailable/);
        await page.waitForSelector('[data-testid="matter-import-already-badge"]');

        const calls = await page.evaluate(() =>
          (
            window as unknown as { __getImportCalls(): Array<Record<string, unknown>> }
          ).__getImportCalls(),
        );
        assert.equal(calls.length, 1);
        assert.equal(calls[0].learnHabits, true);
        assert.equal(calls[0].maxHistorySessions, 20);
        await context.close();
      }
    }
  },
);

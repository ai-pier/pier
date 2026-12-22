import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  PierError,
  type Adapter,
  type Detail,
  type Message,
  type NativeChange,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { MattersClient, createMattersPlugin } from '../plugins/matters/src/index.ts';

type Turn = NonNullable<Detail['turns']>[number];

function createFakeAdapter(defaultCwd: string) {
  const records = new Map<
    string,
    { session: NativeSession; received: string[]; messages: Message[]; turns: Turn[] }
  >();
  let publish: ((change: NativeChange) => void) | undefined;
  let seq = 1;

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async permissionModes() {
      return [
        { id: 'auto', label: 'Auto', description: 'Auto mode' },
        { id: 'ask', label: 'Ask', description: 'Ask approval' },
        { id: 'read-only', label: 'Read only', description: 'Read only' },
      ];
    },
    async list() {
      return [...records.values()].map((r) => r.session);
    },
    async lookup(nativeId) {
      const rec = records.get(nativeId);
      if (!rec) throw new PierError('session_not_found', 'missing', 404);
      return rec.session;
    },
    async read(nativeId) {
      const rec = records.get(nativeId);
      if (!rec) throw new PierError('session_not_found', 'missing', 404);
      return {
        session: rec.session,
        messages: [...rec.messages],
        turns: [...rec.turns],
        access: { mode: 'reply' },
      };
    },
    async create(cwd, text) {
      const nativeId = `web-coord-${seq++}-${randomUUID().slice(0, 8)}`;
      const now = new Date().toISOString();
      records.set(nativeId, {
        session: {
          nativeId,
          title: text.slice(0, 60),
          cwd,
          updatedAt: now,
          activity: { state: 'idle' },
        },
        received: [text],
        messages: [{ id: `u-${seq}`, turnId: `t-${seq}`, role: 'user', text, at: now }],
        turns: [{ id: `t-${seq}`, status: 'completed' }],
      });
      publish?.({ nativeId, scope: 'session' });
      return { nativeId, turnId: `t-${seq}` };
    },
    async observe(listener) {
      publish = listener;
      return () => {
        if (publish === listener) publish = undefined;
      };
    },
    async send(nativeId, text) {
      const rec = records.get(nativeId);
      if (!rec) throw new PierError('session_not_found', 'missing', 404);
      rec.received.push(text);
      return { nativeId };
    },
  };

  return { adapter, records };
}

async function bundleCreateFormHarness(): Promise<{ js: string; css: string }> {
  const [jsRes, cssRes] = await Promise.all([
    build({
      stdin: {
        contents: `
          import React, { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
          import { MattersClient } from './src/client.ts';
          import { MatterCreateForm } from './src/web/MatterCreateForm.tsx';

          const cfg = window.__HARNESS_CONFIG__;
          const api = {
            async requestJson(path, init) {
              const res = await fetch(cfg.baseUrl + path, {
                ...init,
                headers: {
                  ...(init && init.headers ? init.headers : {}),
                  Authorization: 'Bearer ' + cfg.token,
                },
              });
              if (!res.ok) {
                const body = await res.text();
                throw new Error(body || ('HTTP ' + res.status));
              }
              return res.json();
            },
          };
          const client = new MattersClient(api);
          const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
          const created = [];
          const assistCalls = [];
          window.__RESULTS__ = { created, assistCalls };

          function HarnessApp() {
            const [isEn, setIsEn] = useState(cfg.lang === 'en');
            const [error, setError] = useState('');
            return React.createElement(
              'div',
              { className: 'slide-drawer matter-drawer matter-drawer--create', 'data-testid': 'harness-shell' },
              React.createElement(
                'div',
                { style: { display: 'flex', justifyContent: 'flex-end', padding: '6px 12px', gap: 8 } },
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    'data-testid': 'harness-lang-toggle',
                    onClick: () => setIsEn((prev) => !prev),
                  },
                  isEn ? 'Switch ZH' : 'Switch EN',
                ),
              ),
              React.createElement(MatterCreateForm, {
                client,
                matters: [],
                sessions: [
                  {
                    id: 'codex.local.s1',
                    nativeId: 's1',
                    agent: 'codex',
                    title: 'Current Workspace Session',
                    cwd: cfg.workDir,
                    updatedAt: '2026-12-22T10:00:00.000Z',
                    activity: { state: 'idle' },
                  },
                ],
                selectedSessionId: 'codex.local.s1',
                runtimes: [{ id: 'codex', label: 'Codex', canCreate: true }],
                isEn,
                error,
                onError: setError,
                onClose: () => {},
                onCreated: (id) => created.push({ kind: 'created', matterId: id }),
                onBootstrapped: (result) => created.push({ kind: 'bootstrapped', result }),
                onAssist: async (req) => {
                  assistCalls.push(req);
                  return { outcome: 'drafted' };
                },
                onInvalidate: () => {},
              }),
            );
          }

          createRoot(document.getElementById('root')).render(
            React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(HarnessApp)),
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

function makeHtml(opts: {
  theme: 'light' | 'dark';
  lang: 'zh' | 'en';
  baseUrl: string;
  token: string;
  workDir: string;
  css: string;
  js: string;
}): string {
  const vars =
    opts.theme === 'dark'
      ? `--bg-canvas:#141720;--bg-surface:#161922;--bg-elevated:#1d2230;--bg-subtle:#1b202c;--bg-rail:#12151e;--bg-hover:#252b3b;--ink-primary:#f1f5f9;--ink-secondary:#cbd5e1;--ink-muted:#94a3b8;--ink-inverse:#0b1220;--border-subtle:#283042;--border-default:#364156;--border-strong:#475569;--accent:#60a5fa;--accent-strong:#3b82f6;--accent-ink:#0b1220;`
      : `--bg-canvas:#ffffff;--bg-surface:#ffffff;--bg-elevated:#ffffff;--bg-subtle:#f8fafc;--bg-rail:#f1f5f9;--bg-hover:#e2e8f0;--ink-primary:#0f172a;--ink-secondary:#334155;--ink-muted:#64748b;--ink-inverse:#ffffff;--border-subtle:#e2e8f0;--border-default:#cbd5e1;--border-strong:#94a3b8;--accent:#18181b;--accent-strong:#09090b;--accent-ink:#ffffff;`;
  const configJson = JSON.stringify({
    baseUrl: opts.baseUrl,
    token: opts.token,
    workDir: opts.workDir,
    lang: opts.lang,
  });
  return `<!doctype html><html lang="${opts.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{${vars}}*{box-sizing:border-box}html,body{margin:0;padding:0;height:100%;background:var(--bg-canvas);color:var(--ink-primary);font-family:system-ui,sans-serif}#root{height:100%;display:flex;justify-content:flex-end}.slide-drawer{height:100%;display:flex;flex-direction:column}</style>
<style>${opts.css}</style></head>
<body data-pier-theme="${opts.theme}"><div id="root"></div><script>window.__HARNESS_CONFIG__=${configJson};</script><script>${opts.js}</script></body></html>`;
}

async function auditLayout(page: Page, viewportWidth: number, label: string) {
  const audit = await page.evaluate(() => {
    const shell = document.querySelector<HTMLElement>('[data-testid="harness-shell"]');
    const cards = [
      ...document.querySelectorAll<HTMLElement>('[data-testid^="matter-starter-card-"]'),
    ];
    const minCardHeight = cards.reduce(
      (min, el) => Math.min(min, el.getBoundingClientRect().height),
      Infinity,
    );
    const toggle = document.querySelector<HTMLElement>(
      '[data-testid="matter-starter-memories-toggle"]',
    );
    const toggleHeight = toggle ? toggle.getBoundingClientRect().height : null;
    return {
      nativeSelects: document.querySelectorAll('select').length,
      datalists: document.querySelectorAll('datalist').length,
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      shellOverflow: shell ? shell.scrollWidth - shell.clientWidth : 999,
      cardCount: cards.length,
      minCardHeight,
      toggleHeight,
    };
  });
  assert.equal(audit.nativeSelects, 0, `${label}: zero native <select>`);
  assert.equal(audit.datalists, 0, `${label}: zero native <datalist>`);
  assert.equal(audit.cardCount, 4, `${label}: 4 starter template cards visible`);
  assert.ok(
    audit.docOverflow <= 1,
    `${label}: doc overflow ${audit.docOverflow}px at ${viewportWidth}px`,
  );
  assert.ok(
    audit.shellOverflow <= 1,
    `${label}: shell overflow ${audit.shellOverflow}px at ${viewportWidth}px`,
  );
  assert.ok(
    audit.minCardHeight >= 44,
    `${label}: template card height ${audit.minCardHeight}px < 44px`,
  );
  if (audit.toggleHeight !== null && viewportWidth <= 760) {
    assert.ok(
      audit.toggleHeight >= 44,
      `${label}: memories toggle height ${audit.toggleHeight}px < 44px`,
    );
  }
}

test(
  'MatterCreateForm + MatterStarterPicker pass four-quadrant responsive, bilingual, keyboard-safe, and DB persistence checks',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-tpl-web-'));
    const workDir = join(dir, 'workspace');
    mkdirSync(workDir, { recursive: true });
    const fake = createFakeAdapter(workDir);
    const service = new PierService(
      [{ adapter: fake.adapter, source: workDir, label: 'Codex' }],
      () => true,
    );
    const journal = new SendJournal(dir);
    const server = buildServer({
      service,
      journal,
      // Pure environment: zero recommended plugins installed.
      plugins: [createMattersPlugin({ coalesceMs: 50 })],
    });
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    const { js, css } = await bundleCreateFormHarness();
    const browser: Browser = await chromium.launch({ headless: true });

    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl, token: journal.token });
    const matters = new MattersClient(client);

    // 1. Four-quadrant visual & interaction checks: desktop 1440x900 + mobile 390x844 x light/dark x zh/en.
    const matrix: Array<{
      viewport: { width: number; height: number };
      theme: 'light' | 'dark';
      lang: 'zh' | 'en';
    }> = [
      { viewport: { width: 1440, height: 900 }, theme: 'light', lang: 'zh' },
      { viewport: { width: 1440, height: 900 }, theme: 'dark', lang: 'en' },
      { viewport: { width: 390, height: 844 }, theme: 'light', lang: 'en' },
      { viewport: { width: 390, height: 844 }, theme: 'dark', lang: 'zh' },
    ];

    for (const item of matrix) {
      const label = `${item.viewport.width}x${item.viewport.height}-${item.theme}-${item.lang}`;
      const context = await browser.newContext({ viewport: item.viewport });
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));

      // Serve from same origin via route intercept so fetch() hits real daemon without CORS issues.
      await page.route(`${baseUrl}/__harness__`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: makeHtml({
            theme: item.theme,
            lang: item.lang,
            baseUrl,
            token: journal.token,
            workDir,
            css,
            js,
          }),
        }),
      );
      await page.goto(`${baseUrl}/__harness__`, { waitUntil: 'load' });
      await page.waitForSelector('[data-testid="matter-starter-card-parallel_engineering"]');

      // Default unselected state.
      assert.equal(
        await page
          .locator('[data-testid="matter-starter-card-parallel_engineering"]')
          .getAttribute('aria-pressed'),
        'false',
      );
      assert.equal(await page.locator('[data-testid="matter-starter-memories"]').count(), 0);
      await auditLayout(page, item.viewport.width, `${label}:initial`);

      // QuickCreateAssist has the starter-template preset pill.
      const quickAssistText = await page.locator('[data-testid="matter-quick-assist"]').innerText();
      if (item.lang === 'en') {
        assert.match(quickAssistText, /Create from starter template/);
      } else {
        assert.match(quickAssistText, /按场景模板一键建事项/);
      }

      // Click a template card -> activeElement MUST NOT move into <input> or <textarea> (prevents mobile keyboard popup).
      await page.click('[data-testid="matter-starter-card-deep_research_and_docs"]');
      await page.waitForSelector('[data-testid="matter-starter-memories-list"]');
      const activeTagAfterClick = await page.evaluate(() => document.activeElement?.tagName ?? '');
      assert.notEqual(
        activeTagAfterClick,
        'INPUT',
        `${label}: clicking template card must not focus INPUT`,
      );
      assert.notEqual(
        activeTagAfterClick,
        'TEXTAREA',
        `${label}: clicking template card must not focus TEXTAREA`,
      );
      await auditLayout(page, item.viewport.width, `${label}:selected`);

      // Zero CJK residue in English mode (both initial EN and after toggling ZH -> EN).
      if (item.lang === 'en') {
        const bodyText = await page.locator('.matter-create-form').innerText();
        assert.doesNotMatch(bodyText, /[\u4e00-\u9fff]/, `${label}: CJK residue found in EN mode`);
      } else {
        await page.click('[data-testid="harness-lang-toggle"]');
        await page.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="matter-starter-card-deep_research_and_docs"]')
              ?.textContent?.includes('Deep Research & Writing') ?? false,
        );
        const switchedEnText = await page.locator('.matter-create-form').innerText();
        assert.doesNotMatch(
          switchedEnText,
          /[\u4e00-\u9fff]/,
          `${label}: CJK residue found after switching ZH -> EN`,
        );
        // Switch back to ZH
        await page.click('[data-testid="harness-lang-toggle"]');
      }

      // Re-clicking the selected card cancels template application cleanly.
      await page.click('[data-testid="matter-starter-card-deep_research_and_docs"]');
      assert.equal(await page.locator('[data-testid="matter-starter-memories"]').count(), 0);

      assert.deepEqual(consoleErrors, [], `${label}: zero console.error`);
      assert.deepEqual(pageErrors, [], `${label}: zero pageerror`);
      await context.close();
    }

    // 2. End-to-end submission flow: preserve user title/prompt, edit & remove preset memories, verify DB persistence.
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.route(`${baseUrl}/__harness__`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: makeHtml({
          theme: 'light',
          lang: 'zh',
          baseUrl,
          token: journal.token,
          workDir,
          css,
          js,
        }),
      }),
    );
    await page.goto(`${baseUrl}/__harness__`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="matter-starter-card-deep_research_and_docs"]');

    // Type custom title first -> selecting/switching templates must keep user title.
    await page.fill('[data-testid="matter-create-title"]', '2026 竞品深度调研');
    await page.click('[data-testid="matter-starter-card-parallel_engineering"]');
    await page.waitForSelector('[data-testid="matter-starter-memories-list"]');
    assert.equal(await page.inputValue('[data-testid="matter-create-title"]'), '2026 竞品深度调研');

    // Switch to deep_research_and_docs -> unmodified prompt replaces automatically, title preserved.
    await page.click('[data-testid="matter-starter-card-deep_research_and_docs"]');
    assert.equal(await page.inputValue('[data-testid="matter-create-title"]'), '2026 竞品深度调研');
    assert.match(
      await page.inputValue('[data-testid="matter-bootstrap-prompt"]'),
      /围绕本事项主题/,
    );

    // Edit user prompt -> switching templates must preserve the hand-written prompt!
    await page.fill('[data-testid="matter-bootstrap-prompt"]', '我手写的专属调研启动指令');
    await page.click('[data-testid="matter-starter-card-inbox_triage_and_ops"]');
    assert.equal(
      await page.inputValue('[data-testid="matter-bootstrap-prompt"]'),
      '我手写的专属调研启动指令',
    );
    await page.click('[data-testid="matter-starter-card-deep_research_and_docs"]');
    assert.equal(
      await page.inputValue('[data-testid="matter-bootstrap-prompt"]'),
      '我手写的专属调研启动指令',
    );

    // Verify editing & removing memory skeletons.
    await page.click('[data-testid="matter-starter-memory-remove-deliverable-spec"]');
    assert.equal(
      await page.locator('[data-testid="matter-starter-memory-deliverable-spec"]').count(),
      0,
    );
    await page.fill(
      '[data-testid="matter-starter-memory-title-audience-and-goal"]',
      '管理层一页纸目标',
    );
    await page.fill(
      '[data-testid="matter-starter-memory-content-audience-and-goal"]',
      '只保留关键结论与一手数据对比。',
    );

    // Submit form -> hits real POST /api/matters/bootstrap and persists edited memories.
    await page.click('[data-testid="matter-create-submit"]');
    await page.waitForFunction(
      () =>
        ((window as unknown as { __RESULTS__: { created: unknown[] } }).__RESULTS__.created
          .length ?? 0) >= 1,
    );
    const createdResults = await page.evaluate(
      () =>
        (
          window as unknown as {
            __RESULTS__: {
              created: Array<{
                kind: string;
                matterId?: string;
                result?: { matter: { id: string }; templateId?: string };
              }>;
            };
          }
        ).__RESULTS__.created,
    );
    const submitted = createdResults[0]?.result;
    assert.ok(submitted?.matter.id);
    assert.equal(submitted.templateId, 'deep_research_and_docs');

    const storedMemory = await matters.getMatterMemory(submitted.matter.id);
    assert.deepEqual(storedMemory.own.map((m) => m.key).sort(), [
      'audience-and-goal',
      'evidence-and-facts',
    ]);
    const editedEntry = storedMemory.own.find((m) => m.key === 'audience-and-goal')!;
    assert.equal(editedEntry.title, '管理层一页纸目标');
    assert.equal(editedEntry.content, '只保留关键结论与一手数据对比。');

    // 3. Unselected template flow remains 100% identical to legacy create (zero memories, no templateId).
    await page.fill('[data-testid="matter-create-title"]', '无模板纯标题事项');
    await page.click('[data-testid="matter-create-submit"]');
    await page.waitForFunction(
      () =>
        ((window as unknown as { __RESULTS__: { created: unknown[] } }).__RESULTS__.created
          .length ?? 0) >= 2,
    );
    const afterPlain = await page.evaluate(
      () =>
        (
          window as unknown as {
            __RESULTS__: { created: Array<{ kind: string; matterId?: string }> };
          }
        ).__RESULTS__.created,
    );
    const plainId = afterPlain[1]?.matterId;
    assert.ok(plainId);
    assert.equal((await matters.getMatterMemory(plainId)).own.length, 0);

    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
    await context.close();

    // 4. Non-blocking error surface & unknown-vs-uninstalled plugin badge distinction (P2-1 & P2-2).
    const errContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const errPage = await errContext.newPage();
    const errPageErrors: string[] = [];
    const errWarnings: string[] = [];
    errPage.on('pageerror', (err) => errPageErrors.push(err.message));
    errPage.on('console', (msg) => {
      if (msg.type() === 'warning') errWarnings.push(msg.text());
    });
    let failTemplates = true;
    await errPage.route(`${baseUrl}/__harness__`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: makeHtml({
          theme: 'light',
          lang: 'zh',
          baseUrl,
          token: journal.token,
          workDir,
          css,
          js,
        }),
      }),
    );
    await errPage.route(`${baseUrl}/api/matters/templates`, (route) => {
      if (failTemplates) {
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'templates_unavailable' }),
        });
      }
      return route.continue();
    });
    await errPage.route(`${baseUrl}/api/plugins`, (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'plugins_unavailable' }),
      }),
    );

    await errPage.goto(`${baseUrl}/__harness__`, { waitUntil: 'load' });
    await errPage.waitForSelector('[data-testid="matter-starter-error"]');
    assert.ok(
      errWarnings.some((w) => w.includes('failed to load starter templates')),
      'templates query failure must emit console.warn instead of silently vanishing',
    );
    assert.ok(
      errWarnings.some((w) => w.includes('failed to inspect active plugins')),
      'active plugins query failure must emit console.warn instead of swallowing',
    );

    // Manual creation still works even while templates failed to load.
    await errPage.fill('[data-testid="matter-create-title"]', '模板降级手动建事项');
    await errPage.click('[data-testid="matter-create-submit"]');
    await errPage.waitForFunction(
      () =>
        ((window as unknown as { __RESULTS__: { created: unknown[] } }).__RESULTS__.created
          .length ?? 0) >= 1,
    );

    // Retry recovers templates; with /api/plugins still failing, plugin badges show "unknown" rather than "optional/uninstalled".
    failTemplates = false;
    await errPage.click('[data-testid="matter-starter-retry"]');
    await errPage.waitForSelector('[data-testid="matter-starter-card-parallel_engineering"]');
    const badgeStatus = await errPage
      .locator('[data-testid="matter-starter-plugin-parallel_engineering-git"]')
      .getAttribute('data-plugin-status');
    assert.equal(badgeStatus, 'unknown');
    assert.deepEqual(errPageErrors, []);
    await errContext.close();
  },
);

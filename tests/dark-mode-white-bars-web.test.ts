import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/client.ts';
import { MattersClient } from '../plugins/matters/src/client.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';

const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };

interface Rgb {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColor(value: string): Rgb {
  const m = value.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/,
  );
  assert.ok(m, `expected rgb/rgba color, got "${value}"`);
  return {
    r: Number(m[1]),
    g: Number(m[2]),
    b: Number(m[3]),
    a: m[4] === undefined ? 1 : Number(m[4]),
  };
}

function relativeLuminance(rgb: Rgb): number {
  const toLinear = (channel: number) => {
    const v = channel / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
}

function compositeOver(fg: Rgb, bg: Rgb): Rgb {
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function contrastRatio(bg: Rgb, fg: Rgb): number {
  const l1 = relativeLuminance(bg);
  const l2 = relativeLuminance(fg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function readEffectiveColors(
  page: Page,
  selector: string,
): Promise<{ bg: Rgb; fg: Rgb; rawBg: string; rawFg: string }> {
  const raw = await page
    .locator(selector)
    .first()
    .evaluate((el) => {
      const style = getComputedStyle(el);
      let bgColor = style.backgroundColor;
      let cur: Element | null = el;
      while (
        cur &&
        (bgColor === 'transparent' ||
          bgColor === 'rgba(0, 0, 0, 0)' ||
          (bgColor.startsWith('rgba(') && bgColor.endsWith(', 0)')))
      ) {
        cur = cur.parentElement;
        if (cur) bgColor = getComputedStyle(cur).backgroundColor;
      }
      return {
        rawBg: style.backgroundColor,
        resolvedBg: bgColor,
        rawFg: style.color,
        bodyBg: getComputedStyle(document.body).backgroundColor,
      };
    });
  const baseBg = parseColor(raw.bodyBg);
  const parsedBg = parseColor(raw.resolvedBg);
  const bg = parsedBg.a < 1 ? compositeOver(parsedBg, baseBg) : parsedBg;
  const parsedFg = parseColor(raw.rawFg);
  const fg = parsedFg.a < 1 ? compositeOver(parsedFg, bg) : parsedFg;
  return { bg, fg, rawBg: raw.rawBg, rawFg: raw.rawFg };
}

async function bundleCss(entryRelPath: string): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(`../${entryRelPath}`, import.meta.url))],
    bundle: true,
    write: false,
    minify: false,
    loader: {
      '.woff': 'dataurl',
      '.woff2': 'dataurl',
      '.ttf': 'dataurl',
      '.svg': 'dataurl',
      '.png': 'dataurl',
    },
  });
  const css = result.outputFiles?.[0]
    ? Buffer.from(result.outputFiles[0].contents).toString('utf8')
    : '';
  assert.ok(css.length > 0, `expected non-empty CSS bundle for ${entryRelPath}`);
  return css;
}

test(
  'live workbench ThreadTopEscalations compact bar renders dark surface with readable contrast in dark mode and light surface in light mode (1440x900 & 390x844)',
  { timeout: 120_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-dark-mode-white-bars-'));
    const coordNativeId = '11111111-1111-4111-8111-111111111111';
    const childNativeId = '22222222-2222-4222-8222-222222222222';
    const sessions = new Map<string, NativeSession>([
      [
        coordNativeId,
        {
          nativeId: coordNativeId,
          title: '主控会话',
          activity: { state: 'idle' },
          cwd: root,
          updatedAt: '2026-12-24T12:00:00.000Z',
        },
      ],
      [
        childNativeId,
        {
          nativeId: childNativeId,
          title: '子会话暗色巡检',
          activity: { state: 'running' },
          cwd: root,
          updatedAt: '2026-12-24T12:01:00.000Z',
        },
      ],
    ]);

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [...sessions.values()];
      },
      async lookup(nativeId) {
        const found = sessions.get(nativeId);
        if (!found) throw new Error('not_found');
        return found;
      },
      async read(nativeId) {
        const found = sessions.get(nativeId);
        if (!found) throw new Error('not_found');
        return {
          session: found,
          messages: [
            { id: 'u1', role: 'user', text: '排查暗色模式顶部白条', at: found.updatedAt },
            { id: 'a1', role: 'assistant', text: '正在执行托管任务', at: found.updatedAt },
          ],
          turns: [{ id: 't1', status: 'running' }],
          access: { mode: 'reply' },
        };
      },
      async observe() {
        return () => undefined;
      },
      async send(nativeId) {
        return { nativeId };
      },
    };

    const providers = new ProviderStore(join(root, 'providers'), {});
    const service = new PierService([{ adapter, source: 'codex-src' }], () => true);
    const allSessions = (await service.list()).sessions;
    const coordSessionId = allSessions.find((s) => s.nativeId === coordNativeId)!.id;
    const childSessionId = allSessions.find((s) => s.nativeId === childNativeId)!.id;

    const journal = new SendJournal(join(root, 'journal'));
    const server = buildServer({
      service,
      journal,
      providers,
      plugins: [createMattersPlugin({ coalesceMs: 60_000 })],
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const sdkClient = new PierClient({ baseUrl: base, token: journal.token });
    const mattersClient = new MattersClient(sdkClient);

    const matter = await mattersClient.createMatter({
      title: '暗色零白条事项',
      summary: '验证托管执行中状态条在暗色模式下无白条',
    });
    await mattersClient.assignSessionMatter(matter.id, {
      sessionId: coordSessionId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await mattersClient.assignSessionMatter(matter.id, {
      sessionId: childSessionId,
      role: 'member',
      contextMode: 'collaborate',
    });
    await mattersClient.createDelegation({
      matterId: matter.id,
      supervisorSessionId: coordSessionId,
      childSessionId,
      goal: '根治暗色模式所有纯白背景回退并补齐守卫',
    });

    const browser: Browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });

    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(root, { recursive: true, force: true });
    });

    for (const theme of ['dark', 'light'] as const) {
      for (const viewport of [DESKTOP, MOBILE]) {
        const label = `${theme} ${viewport.width}x${viewport.height}`;
        const context = await browser.newContext({
          viewport,
          locale: 'zh-CN',
          serviceWorkers: 'block',
        });
        await context.addInitScript((themeMode) => {
          localStorage.setItem('ai-pier.theme', themeMode);
        }, theme);
        const page = await context.newPage();
        await page.emulateMedia({ colorScheme: theme });
        await page.goto(
          `${base}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(childSessionId)}`,
          { waitUntil: 'domcontentloaded' },
        );
        await page.locator(`html[data-theme="${theme}"]`).waitFor({ timeout: 15_000 });

        const compactBar = page.locator('[data-testid="thread-delegation-compact"]');
        await compactBar.waitFor({ state: 'visible', timeout: 20_000 });

        const appliedTheme = await page.evaluate(() => document.documentElement.dataset.theme);
        assert.equal(appliedTheme, theme, `${label}: expected data-theme=${theme}`);

        // Expand the compact bar to verify its body and buttons as well.
        await page.locator('[data-testid="thread-delegation-compact-toggle"]').click();
        await page.locator('[data-testid="thread-delegation-takeover"]').waitFor({
          state: 'visible',
          timeout: 5_000,
        });

        const barColors = await readEffectiveColors(
          page,
          '[data-testid="thread-delegation-compact"]',
        );
        const headColors = await readEffectiveColors(
          page,
          '[data-testid="thread-delegation-compact-toggle"]',
        );
        const btnColors = await readEffectiveColors(
          page,
          '[data-testid="thread-delegation-takeover"]',
        );

        const barLum = relativeLuminance(barColors.bg);
        if (theme === 'dark') {
          assert.ok(
            barLum < 0.15,
            `${label}: thread-delegation-compact must be dark (lum < 0.15), got ${barColors.rawBg} (lum=${barLum.toFixed(3)})`,
          );
        } else {
          assert.ok(
            barLum > 0.7,
            `${label}: thread-delegation-compact must be light (lum > 0.7), got ${barColors.rawBg} (lum=${barLum.toFixed(3)})`,
          );
        }

        const headContrast = contrastRatio(headColors.bg, headColors.fg);
        assert.ok(
          headContrast >= 4.5,
          `${label}: compact bar text contrast ${headContrast.toFixed(2)} < 4.5 (${headColors.rawFg} on ${headColors.rawBg})`,
        );

        const btnContrast = contrastRatio(btnColors.bg, btnColors.fg);
        assert.ok(
          btnContrast >= 4.5,
          `${label}: compact bar button contrast ${btnContrast.toFixed(2)} < 4.5 (${btnColors.rawFg} on ${btnColors.rawBg})`,
        );

        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        assert.ok(overflow <= 1, `${label}: horizontal overflow ${overflow}px`);

        await context.close();
      }
    }
  },
);

test(
  'Matters overlays, toasts, intake cards, forms, and primary buttons maintain dark surfaces and readable contrast in dark/light at desktop & 390px',
  { timeout: 90_000 },
  async (t) => {
    const [hostCss, mattersCss] = await Promise.all([
      bundleCss('apps/web/src/app.css'),
      bundleCss('plugins/matters/src/web/bundle.css'),
    ]);

    const browser: Browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const html = (theme: 'dark' | 'light') => `<!doctype html>
<html lang="zh-CN" data-theme="${theme}">
<head>
  <meta charset="utf-8" />
  <style>${hostCss}\n${mattersCss}</style>
  <style>
    body { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
    .matter-error-toast, .matter-quick-promote-toast, .coordinator-assist-toast {
      position: static !important;
      transform: none !important;
      animation: none !important;
    }
  </style>
</head>
<body>
  <div class="auto-update-banner" data-testid="auto-update-banner">
    <span class="auto-update-banner-text">发现新版本</span>
    <button type="button" class="auto-update-banner-btn is-primary" data-testid="auto-update-primary">立即更新</button>
  </div>

  <div style="position: relative; width: 40px; height: 40px;">
    <span class="rail-btn-badge" data-testid="rail-badge">3</span>
  </div>

  <div class="matter-delegation-compact" data-testid="compact-bar">
    <button type="button" class="matter-delegation-compact-head" data-testid="compact-head">
      <span class="matter-delegation-compact-summary"><strong>托管执行中</strong><code>fix/dark</code><span>· 排查暗色白条</span></span>
    </button>
  </div>

  <div class="matter-intake-card" data-testid="intake-card">
    <div class="matter-intake-head">归入事项建议</div>
    <input class="matter-intake-title-input" data-testid="intake-input" value="暗色模式修复" />
    <button type="button" class="matter-intake-btn is-primary" data-testid="intake-primary">确认归入</button>
  </div>

  <div class="matter-intake-undo-bar" data-testid="undo-bar">已归入事项</div>

  <div class="matter-settings-card" data-testid="settings-card">
    <button type="button" class="matter-settings-switch" role="switch" aria-checked="false" data-testid="settings-switch-off">
      <span class="matter-settings-switch-thumb" data-testid="settings-switch-thumb-off"></span>
    </button>
    <div class="matter-settings-prompt-field">
      <textarea data-testid="settings-textarea">Prompt text</textarea>
    </div>
  </div>

  <div class="matter-handover-escape-dialog" data-testid="handover-dialog">
    <div class="matter-handover-escape-head"><h2>切换通道继续</h2></div>
    <div class="matter-handover-escape-form">
      <input class="matter-handover-escape-input" data-testid="handover-input" value="新会话标题" />
      <button type="button" class="matter-escape-primary-btn" data-testid="handover-primary">切换并接棒</button>
    </div>
  </div>

  <div class="matter-import-dialog" data-testid="import-dialog">
    <div class="matter-import-head"><h3>导入分组</h3></div>
    <div class="matter-import-foot">
      <button type="button" class="matter-import-btn-primary" data-testid="import-primary">开始导入</button>
    </div>
  </div>

  <div class="matter-error-toast" data-testid="error-toast">
    <div class="matter-error-toast-body">
      <p class="matter-error-toast-title">操作失败</p>
      <p class="matter-error-toast-detail">请重试</p>
    </div>
  </div>

  <div class="matter-quick-promote-toast" data-testid="promote-toast">
    <p class="matter-quick-promote-toast-msg">已创建事项</p>
  </div>

  <div class="coordinator-assist-toast is-success" data-testid="assist-toast">
    <span class="coordinator-assist-toast-icon" data-testid="assist-icon">✓</span>
    <span class="coordinator-assist-toast-text">已派发到主控</span>
  </div>
</body>
</html>`;

    const surfaces = [
      'compact-bar',
      'intake-card',
      'intake-input',
      'undo-bar',
      'settings-card',
      'settings-textarea',
      'handover-dialog',
      'handover-input',
      'import-dialog',
      'error-toast',
      'promote-toast',
      'assist-toast',
      'assist-icon',
    ];

    const primaryButtons = [
      'auto-update-primary',
      'intake-primary',
      'handover-primary',
      'import-primary',
      'rail-badge',
    ];

    for (const theme of ['dark', 'light'] as const) {
      for (const viewport of [DESKTOP, MOBILE]) {
        const label = `${theme} ${viewport.width}x${viewport.height}`;
        const page = await browser.newPage({ viewport });
        await page.emulateMedia({ colorScheme: theme });
        await page.setContent(html(theme), { waitUntil: 'load' });

        for (const id of surfaces) {
          const colors = await readEffectiveColors(page, `[data-testid="${id}"]`);
          const lum = relativeLuminance(colors.bg);
          if (theme === 'dark') {
            assert.ok(
              lum < 0.15,
              `${label} [${id}]: dark surface luminance must be < 0.15, got ${colors.rawBg} (lum=${lum.toFixed(3)})`,
            );
          } else {
            assert.ok(
              lum > 0.7,
              `${label} [${id}]: light surface luminance must be > 0.7, got ${colors.rawBg} (lum=${lum.toFixed(3)})`,
            );
          }
          const ratio = contrastRatio(colors.bg, colors.fg);
          assert.ok(
            ratio >= 4.5,
            `${label} [${id}]: text contrast ${ratio.toFixed(2)} < 4.5 (${colors.rawFg} on ${colors.rawBg})`,
          );
        }

        for (const id of primaryButtons) {
          const colors = await readEffectiveColors(page, `[data-testid="${id}"]`);
          const ratio = contrastRatio(colors.bg, colors.fg);
          assert.ok(
            ratio >= 4.5,
            `${label} [${id}]: primary button contrast ${ratio.toFixed(2)} < 4.5 (${colors.rawFg} on ${colors.rawBg})`,
          );
        }

        const switchTrack = await readEffectiveColors(page, '[data-testid="settings-switch-off"]');
        const switchThumb = await readEffectiveColors(
          page,
          '[data-testid="settings-switch-thumb-off"]',
        );
        const thumbDelta = Math.abs(
          relativeLuminance(switchThumb.bg) - relativeLuminance(switchTrack.bg),
        );
        if (theme === 'dark') {
          assert.ok(
            thumbDelta >= 0.5,
            `${label}: unchecked switch thumb must stand out clearly on dark track (delta=${thumbDelta.toFixed(3)})`,
          );
        }

        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        assert.ok(overflow <= 1, `${label}: horizontal overflow ${overflow}px`);
        await page.close();
      }
    }
  },
);

test(
  'standalone /vue/ preview stylesheet renders dark/light canvas and controls with WCAG >= 4.5 contrast without design-system.css (1440x900 & 390x844)',
  { timeout: 90_000 },
  async (t) => {
    const vuePreviewCss = await bundleCss('apps/web/src/vue-preview.css');
    const browser: Browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const html = (theme: 'dark' | 'light') => `<!doctype html>
<html lang="zh-CN" data-theme="${theme}">
<head>
  <meta charset="utf-8" />
  <style>${vuePreviewCss}</style>
</head>
<body>
  <main class="vue-preview" data-testid="vue-root">
    <header class="vue-preview-header" data-testid="vue-header">
      <h1 data-testid="vue-title">Vue 独立预览页</h1>
      <p class="vue-preview-notice" data-testid="vue-notice">不加载 design-system.css 也能正常适配亮暗色</p>
      <a href="#preview" data-testid="vue-link">查看源码</a>
    </header>
    <div class="vue-preview-history-bar">
      <div class="vue-preview-history-error" data-testid="vue-history-error">
        <span>加载历史失败</span>
        <button type="button" class="vue-preview-history-retry" data-testid="vue-history-retry">重试</button>
      </div>
      <button type="button" class="vue-preview-history is-fallback" data-testid="vue-history-fallback">加载更早消息</button>
    </div>
  </main>
</body>
</html>`;

    for (const theme of ['dark', 'light'] as const) {
      for (const viewport of [DESKTOP, MOBILE]) {
        const label = `vue-preview ${theme} ${viewport.width}x${viewport.height}`;
        const page = await browser.newPage({ viewport });
        await page.emulateMedia({ colorScheme: theme });
        await page.setContent(html(theme), { waitUntil: 'load' });

        const bodyColors = await readEffectiveColors(page, 'body');
        const bodyLum = relativeLuminance(bodyColors.bg);
        if (theme === 'dark') {
          assert.ok(
            bodyLum < 0.15,
            `${label}: dark body canvas must be dark (lum < 0.15), got ${bodyColors.rawBg} (lum=${bodyLum.toFixed(3)})`,
          );
        } else {
          assert.ok(
            bodyLum > 0.7,
            `${label}: light body canvas must be light (lum > 0.7), got ${bodyColors.rawBg} (lum=${bodyLum.toFixed(3)})`,
          );
        }

        for (const selector of [
          '[data-testid="vue-title"]',
          '[data-testid="vue-notice"]',
          '[data-testid="vue-link"]',
          '[data-testid="vue-history-error"]',
          '[data-testid="vue-history-retry"]',
          '[data-testid="vue-history-fallback"]',
        ]) {
          const colors = await readEffectiveColors(page, selector);
          const ratio = contrastRatio(colors.bg, colors.fg);
          assert.ok(
            ratio >= 4.5,
            `${label} ${selector}: contrast ${ratio.toFixed(2)} < 4.5 (${colors.rawFg} on ${colors.rawBg})`,
          );
        }

        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        assert.ok(overflow <= 1, `${label}: horizontal overflow ${overflow}px`);
        await page.close();
      }
    }
  },
);

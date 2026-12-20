import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { Message } from '../packages/core/src/index.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const evidenceDir = resolve(root, 'dist/notice-status-evidence');

type Status = 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown';

interface CaseSpec {
  id: string;
  title: string;
  text: string;
  status?: Status;
  detail?: string;
  nativeType?: string;
  expectStrong: string;
  expectChip: string | null;
  expectStatus?: Status;
  decomposed: boolean;
  /** Whitespace-normalized accessible name of the notice heading. */
  expectName: string;
  /** State token expected exactly once inside the heading text. */
  stateToken?: string;
  /** Notice renders <details class="flow-notice"> with a summary. */
  hasDetails: boolean;
  /** Notice is grouped inside a collapsed work disclosure until expanded. */
  insideWork: boolean;
}

// Synthetic data only. The full-phrase contracts mirror the Codex adapter
// projection locked by packages/codex/test/outcome-notice.test.ts and the
// frozen Pier <= 0.15.8 payload strings. No real session or private data.
const cases: CaseSpec[] = [
  {
    id: 'failed-current',
    title: '本轮执行失败',
    text: '本轮执行失败',
    status: 'failed',
    detail: '合成错误：进程以退出码 1 结束',
    nativeType: 'turn/failed',
    expectStrong: '本轮执行',
    expectChip: '失败',
    expectStatus: 'failed',
    decomposed: true,
    expectName: '本轮执行失败',
    stateToken: '失败',
    hasDetails: true,
    insideWork: false,
  },
  {
    id: 'quota-current',
    title: '本轮执行失败',
    text: '本轮执行失败',
    status: 'failed',
    detail: '额度已用尽（rate limit reached），合成示例请稍后重试',
    nativeType: 'turn/failed',
    expectStrong: '本轮执行',
    expectChip: '失败',
    expectStatus: 'failed',
    decomposed: true,
    expectName: '本轮执行失败',
    stateToken: '失败',
    hasDetails: true,
    insideWork: false,
  },
  {
    id: 'interrupted-current',
    title: '本轮已中断',
    text: '本轮已中断',
    status: 'interrupted',
    nativeType: 'turn/interrupted',
    expectStrong: '本轮执行',
    expectChip: '已中断',
    expectStatus: 'interrupted',
    decomposed: true,
    expectName: '本轮执行已中断',
    stateToken: '已中断',
    hasDetails: false,
    insideWork: true,
  },
  {
    id: 'interrupted-detail',
    title: '本轮已中断',
    text: '本轮已中断',
    status: 'interrupted',
    detail: '合成中断原因：收到手动停止信号',
    nativeType: 'turn/interrupted',
    expectStrong: '本轮执行',
    expectChip: '已中断',
    expectStatus: 'interrupted',
    decomposed: true,
    expectName: '本轮执行已中断',
    stateToken: '已中断',
    hasDetails: true,
    insideWork: true,
  },
  {
    id: 'legacy-failed-0158',
    title: '本轮执行失败',
    text: '本轮执行失败',
    status: 'failed',
    detail: '示例错误',
    nativeType: 'turn/failed',
    expectStrong: '本轮执行',
    expectChip: '失败',
    expectStatus: 'failed',
    decomposed: true,
    expectName: '本轮执行失败',
    stateToken: '失败',
    hasDetails: true,
    insideWork: false,
  },
  {
    id: 'legacy-interrupted-0158',
    title: '本轮已中断',
    text: '本轮已中断',
    status: 'interrupted',
    nativeType: 'turn/interrupted',
    expectStrong: '本轮执行',
    expectChip: '已中断',
    expectStatus: 'interrupted',
    decomposed: true,
    expectName: '本轮执行已中断',
    stateToken: '已中断',
    hasDetails: false,
    insideWork: true,
  },
  {
    id: 'custom-compact-no-status',
    title: 'Codex 已压缩上下文',
    text: 'Codex 已压缩上下文',
    detail: '已压缩 12 条早期合成消息',
    expectStrong: 'Codex 已压缩上下文',
    expectChip: null,
    decomposed: false,
    expectName: 'Codex已压缩上下文',
    hasDetails: true,
    insideWork: true,
  },
  {
    id: 'custom-completed-status',
    title: '检查点已保存',
    text: '检查点已保存',
    status: 'completed',
    expectStrong: '检查点已保存',
    expectChip: '已完成',
    expectStatus: 'completed',
    decomposed: false,
    expectName: '检查点已保存已完成',
    hasDetails: false,
    insideWork: true,
  },
  {
    id: 'running-current',
    title: '正在执行合成任务',
    text: '正在执行合成任务',
    status: 'running',
    expectStrong: '正在执行合成任务',
    expectChip: '执行中',
    expectStatus: 'running',
    decomposed: false,
    expectName: '正在执行合成任务执行中',
    hasDetails: false,
    insideWork: true,
  },
  {
    id: 'custom-verbatim-state-word',
    title: '失败复盘记录',
    text: '失败复盘记录',
    status: 'failed',
    expectStrong: '失败复盘记录',
    expectChip: '失败',
    expectStatus: 'failed',
    decomposed: false,
    expectName: '失败复盘记录失败',
    hasDetails: false,
    insideWork: false,
  },
];

function caseMessages(c: CaseSpec): Message[] {
  const turnId = 'turn-' + c.id;
  return [
    { id: c.id + '-input', turnId, role: 'user', text: '请处理这条合成任务 ' + c.id },
    {
      id: c.id + '-say',
      turnId,
      role: 'assistant',
      phase: 'commentary',
      text: '正在检查合成步骤',
    },
    {
      id: c.id + '-outcome',
      turnId,
      nativeType: c.nativeType,
      role: 'system',
      text: c.text,
      presentation: {
        kind: 'notice',
        title: c.title,
        ...(c.status ? { status: c.status } : {}),
        ...(c.detail !== undefined ? { detail: c.detail } : {}),
      },
    },
  ];
}

// WCAG 2.1 contrast measured from real computed styles. The chip is 11px
// medium text, so the AA threshold is 4.5:1. Backgrounds are composited up
// the real DOM chain because the notice itself is transparent and the painted
// canvas lives on html/body in both the harness and the host app.
interface StatusContrast {
  color: string;
  background: string;
  ratio: number;
}

function collectStatusContrasts(): Record<string, StatusContrast> {
  type Rgba = [number, number, number, number];
  const parseColor = (value: string): Rgba => {
    const match = value.match(/rgba?\(([^)]+)\)/);
    if (!match) throw new Error('unparseable computed color: ' + value);
    const parts = match[1].split(',').map((part) => Number(part.trim()));
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1];
  };
  const compositeOver = (foreground: Rgba, backdrop: Rgba): Rgba => [
    Math.round(foreground[0] * foreground[3] + backdrop[0] * (1 - foreground[3])),
    Math.round(foreground[1] * foreground[3] + backdrop[1] * (1 - foreground[3])),
    Math.round(foreground[2] * foreground[3] + backdrop[2] * (1 - foreground[3])),
    1,
  ];
  const luminance = (color: Rgba): number => {
    const channels = [color[0], color[1], color[2]].map((channel) => {
      const value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const ratio = (foreground: Rgba, background: Rgba): number => {
    const fg = luminance(foreground);
    const bg = luminance(background);
    return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  };
  const statuses = ['failed', 'interrupted', 'completed', 'running'] as const;
  const result: Record<string, StatusContrast> = {};
  for (const status of statuses) {
    const chip = document.querySelector<HTMLElement>('.flow-status-' + status);
    if (!chip) throw new Error('missing rendered chip for status ' + status);
    const chipStyle = getComputedStyle(chip);
    let backdrop = parseColor(getComputedStyle(document.documentElement).backgroundColor);
    const ancestors: HTMLElement[] = [];
    let parent = chip.parentElement;
    while (parent) {
      ancestors.push(parent);
      parent = parent.parentElement;
    }
    for (let i = ancestors.length - 2; i >= 0; i -= 1) {
      const node = ancestors[i];
      if (!node) continue;
      backdrop = compositeOver(parseColor(getComputedStyle(node).backgroundColor), backdrop);
    }
    const background = compositeOver(parseColor(chipStyle.backgroundColor), backdrop);
    const foreground = compositeOver(parseColor(chipStyle.color), background);
    result[status] = {
      color: chipStyle.color,
      background: 'rgb(' + background[0] + ', ' + background[1] + ', ' + background[2] + ')',
      ratio: Number(ratio(foreground, background).toFixed(3)),
    };
  }
  return result;
}

const harnessSource = (framework: 'react' | 'vue', casesJson: string): string => {
  const data = 'const CASES = ' + casesJson + ';';
  const sectionStyle =
    "margin:'14px 10px',padding:'10px 12px',border:'1px solid rgba(128,128,128,.35)',borderRadius:'10px'";
  if (framework === 'react') {
    return `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MessageFlow } from '@ai-pier/react';
import '@ai-pier/react/styles.css';
${data}
function CaseSection({ c }) {
  return createElement('section', { 'data-case': c.id, style: { ${sectionStyle} } },
    createElement(MessageFlow, { sessionId: 's-' + c.id, messages: c.messages }));
}
createRoot(document.getElementById('root')).render(
  createElement('main', null, CASES.map((c) => createElement(CaseSection, { key: c.id, c }))),
);
`;
  }
  return `
import { createApp, h } from 'vue';
import { MessageFlow } from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';
${data}
createApp({
  render() {
    return h(
      'main',
      null,
      CASES.map((c) =>
        h('section', { key: c.id, 'data-case': c.id, style: { ${sectionStyle} } },
          h(MessageFlow, { sessionId: 's-' + c.id, messages: c.messages })),
      ),
    );
  },
}).mount('#root');
`;
};

async function bundle(framework: 'react' | 'vue') {
  const casesJson = JSON.stringify(cases.map((c) => ({ ...c, messages: caseMessages(c) })));
  const alias: Record<string, string> =
    framework === 'react'
      ? {
          '@ai-pier/react/styles.css': resolve(root, 'packages/react/src/flow.css'),
          '@ai-pier/react': resolve(root, 'packages/react/src/index.ts'),
        }
      : {
          '@ai-pier/vue/styles.css': resolve(root, 'packages/vue/styles.css'),
          '@ai-pier/vue': resolve(root, 'packages/vue/src/index.ts'),
        };
  const output = await build({
    stdin: {
      contents: harnessSource(framework, casesJson),
      sourcefile: 'notice-status-' + framework + '.ts',
      resolveDir: resolve(root, 'packages', framework),
      loader: 'ts',
    },
    alias,
    jsx: 'automatic',
    bundle: true,
    write: false,
    outdir: resolve(root, 'dist/notice-bundle'),
    format: 'esm',
    define: {
      'process.env.NODE_ENV': '"production"',
      ...(framework === 'vue'
        ? {
            __VUE_OPTIONS_API__: 'true',
            __VUE_PROD_DEVTOOLS__: 'false',
            __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
          }
        : {}),
    },
  });
  const files = output.outputFiles ?? [];
  const js = files.find((f) => f.path.endsWith('.js'));
  const css = files.find((f) => f.path.endsWith('.css'));
  if (!js || !css) throw new Error(framework + ' bundle missing js/css output');
  return { js: js.text, css: css.text };
}

// The real host theme defines the unified --pier-* semantic tokens via
// primitives.css. A second contrast pass with this stylesheet loaded proves
// the token-driven path stays readable, not only the standalone fallbacks.
async function bundleHostTokens(): Promise<string> {
  const output = await build({
    entryPoints: [resolve(root, 'packages/react/src/primitives.css')],
    bundle: true,
    write: false,
    minify: false,
  });
  const css = output.outputFiles?.[0]?.text;
  if (!css || !css.includes('--pier-danger')) {
    throw new Error('host token bundle missing semantic tokens');
  }
  return css;
}

interface HeadingRow {
  id: string;
  noticeTag: string;
  strong: string | null;
  marker: string | null;
  chip: string | null;
  chipStatus: string | null;
  chipGap: string | null;
  headingText: string | null;
  normalizedName: string;
  hasSummary: boolean;
}

test(
  'real React and Vue MessageFlow mounts render notice state once with details, AX names, AA contrast and narrow-screen layouts',
  { timeout: 300_000 },
  async () => {
    mkdirSync(evidenceDir, { recursive: true });
    // Sequential builds keep peak memory within the 4G verification container.
    const bundles = { react: await bundle('react'), vue: await bundle('vue') };
    const hostTokensCss = await bundleHostTokens();
    const assets = new Map<string, { type: string; body: string }>();
    for (const framework of ['react', 'vue'] as const) {
      assets.set('/' + framework + '.js', { type: 'text/javascript', body: bundles[framework].js });
      assets.set('/' + framework + '.css', { type: 'text/css', body: bundles[framework].css });
    }
    assets.set('/host-tokens.css', { type: 'text/css', body: hostTokensCss });
    const server = createServer((req, res) => {
      const url = req.url ?? '/';
      if (url === '/react' || url === '/vue') {
        const framework = url.slice(1);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(
          '<!doctype html><html lang="zh" data-theme="light"><head><meta charset="utf-8">' +
            '<meta name="viewport" content="width=device-width, initial-scale=1">' +
            '<link rel="stylesheet" href="/' +
            framework +
            '.css">' +
            '<style>html,body{margin:0;padding:0}body{background:#fff}</style></head>' +
            '<body><div id="root"></div><script type="module" src="/' +
            framework +
            '.js"></script></body></html>',
        );
        return;
      }
      const asset = assets.get(url.split('?')[0] ?? '');
      if (!asset) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', asset.type);
      res.end(asset.body);
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', resolveListen);
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = 'http://127.0.0.1:' + address.port;
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    const report: Record<string, unknown> = {};
    try {
      for (const framework of ['react', 'vue'] as const) {
        const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
        page.setDefaultTimeout(15_000);
        const pageErrors: string[] = [];
        page.on('pageerror', (error) => pageErrors.push(error.message));
        await page.goto(baseUrl + '/' + framework);
        await page.locator('[data-pier-transcript]').first().waitFor();

        // Production placement: non-failed notices live inside the collapsed
        // work disclosure. Expand those first so the real notice is reachable.
        for (const c of cases) {
          const section = page.locator('[data-case="' + c.id + '"]');
          const toggle = section.locator('.flow-work-toggle[aria-expanded="false"]');
          if ((await toggle.count()) > 0) await toggle.first().click();
          await section.locator('.flow-notice').first().waitFor({ state: 'attached' });
        }

        const rows: HeadingRow[] = [];
        for (const c of cases) {
          const row = await page
            .locator('[data-case="' + c.id + '"] .flow-notice')
            .first()
            .evaluate((el): Omit<HeadingRow, 'id'> => {
              const root = el as HTMLElement;
              const heading = root.tagName === 'DETAILS' ? root.querySelector('summary') : root;
              const strong = heading?.querySelector('strong') ?? null;
              const chip = heading?.querySelector('.flow-status') ?? null;
              const headingText = heading?.textContent ?? null;
              return {
                noticeTag: root.tagName.toLowerCase(),
                strong: strong?.textContent ?? null,
                marker: strong?.getAttribute('data-notice-decomposed') ?? null,
                chip: chip?.textContent ?? null,
                chipStatus: chip?.getAttribute('data-status') ?? null,
                chipGap: chip ? getComputedStyle(chip).marginLeft : null,
                headingText,
                normalizedName: (headingText ?? '').replace(/\s+/g, ''),
                hasSummary: root.tagName === 'DETAILS',
              };
            });
          rows.push({ id: c.id, ...row });

          assert.equal(row.strong, c.expectStrong, framework + '/' + c.id + ' strong');
          assert.equal(row.chip, c.expectChip, framework + '/' + c.id + ' chip text');
          assert.equal(
            row.chipStatus,
            c.expectStatus ?? null,
            framework + '/' + c.id + ' chip data-status',
          );
          if (c.expectChip) {
            assert.equal(
              row.chipGap,
              '8px',
              framework + '/' + c.id + ' chip spacing must match the summary heading rhythm',
            );
          }
          assert.equal(
            row.marker,
            c.decomposed ? 'codex-turn-outcome' : null,
            framework + '/' + c.id + ' decomposition marker',
          );
          assert.equal(
            row.normalizedName,
            c.expectName,
            framework + '/' + c.id + ' normalized heading name',
          );
          assert.equal(
            row.hasSummary,
            c.hasDetails,
            framework + '/' + c.id + ' details/summary path',
          );
          if (c.stateToken && row.headingText !== null) {
            const occurrences = row.headingText.split(c.stateToken).length - 1;
            assert.equal(
              occurrences,
              1,
              framework + '/' + c.id + ' state token must occur once, got ' + occurrences,
            );
          }
          for (const doubled of ['失败失败', '中断中断', '已中断已中断']) {
            assert.equal(
              (row.headingText ?? '').includes(doubled),
              false,
              framework + '/' + c.id + ' contains ' + doubled,
            );
          }
        }

        // Real accessibility tree: no doubled state phrase and exact heading names.
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Accessibility.enable');
        const ax = await cdp.send('Accessibility.getFullAXTree');
        const axNames = ax.nodes.map((n) => n.name?.value ?? '').filter(Boolean);
        writeFileSync(
          resolve(evidenceDir, 'ax-' + framework + '.json'),
          JSON.stringify(axNames, null, 1),
        );
        const normalizedAx = axNames.map((n) => n.replace(/\s+/g, ''));
        for (const doubled of ['失败失败', '中断中断', '已中断已中断']) {
          assert.equal(
            axNames.some((name) => name.includes(doubled)),
            false,
            framework + ' AX tree contains ' + doubled,
          );
        }
        // <summary> computes one concatenated accessible name; the CDP tree must
        // contain it for every disclosure notice. Plain <div> notices expose
        // subject and chip as adjacent nodes and are checked via scoped ARIA.
        for (const c of cases) {
          if (!c.hasDetails) continue;
          assert.ok(
            normalizedAx.includes(c.expectName),
            framework +
              ' AX tree missing exact summary name ' +
              c.expectName +
              ' (case ' +
              c.id +
              ')',
          );
        }
        const ariaRows: Record<string, string> = {};
        for (const c of cases) {
          const aria = await page
            .locator('[data-case="' + c.id + '"] .flow-notice')
            .first()
            .ariaSnapshot();
          ariaRows[c.id] = aria;
          assert.ok(
            aria.includes(c.expectStrong),
            framework +
              '/' +
              c.id +
              ' ARIA snapshot missing subject ' +
              c.expectStrong +
              '\n' +
              aria,
          );
          if (c.expectChip) {
            assert.ok(
              aria.includes(c.expectChip),
              framework + '/' + c.id + ' ARIA snapshot missing chip ' + c.expectChip + '\n' + aria,
            );
          }
          for (const doubled of ['失败失败', '中断中断', '已中断已中断']) {
            assert.equal(
              aria.includes(doubled),
              false,
              framework + '/' + c.id + ' ARIA snapshot contains ' + doubled,
            );
          }
        }
        writeFileSync(
          resolve(evidenceDir, 'aria-' + framework + '.json'),
          JSON.stringify(ariaRows, null, 1),
        );

        // Light/dark narrow matrix with real viewports and overflow checks.
        const matrix: unknown[] = [];
        for (const width of [360, 390, 1440]) {
          for (const theme of ['light', 'dark'] as const) {
            await page.setViewportSize({ width, height: 900 });
            await page.evaluate((t) => {
              document.documentElement.setAttribute('data-theme', t);
              // The real host paints the canvas; the harness shell is transparent,
              // so emulate the theme surface or dark-token text loses contrast.
              const canvas = t === 'dark' ? '#14171e' : '#ffffff';
              document.documentElement.style.background = canvas;
              document.body.style.background = canvas;
            }, theme);
            await page.emulateMedia({ colorScheme: theme });
            const metrics = await page.evaluate(() => {
              const sections = Array.from(
                document.querySelectorAll<HTMLElement>('[data-case]'),
              ).map((el) => ({
                id: el.getAttribute('data-case'),
                overflow: el.scrollWidth - el.clientWidth,
              }));
              return {
                docOverflow: document.documentElement.scrollWidth - window.innerWidth,
                sections,
              };
            });
            assert.ok(
              metrics.docOverflow <= 1,
              framework + '/' + width + '/' + theme + ' doc overflow ' + metrics.docOverflow,
            );
            for (const s of metrics.sections) {
              assert.ok(
                s.overflow <= 1,
                framework +
                  '/' +
                  width +
                  '/' +
                  theme +
                  ' section ' +
                  s.id +
                  ' overflow ' +
                  s.overflow,
              );
            }
            const contrasts = await page.evaluate(collectStatusContrasts);
            for (const [status, contrast] of Object.entries(contrasts)) {
              assert.ok(
                contrast.ratio >= 4.5,
                framework +
                  '/' +
                  width +
                  '/' +
                  theme +
                  ' ' +
                  status +
                  ' chip contrast ' +
                  contrast.ratio +
                  ' (' +
                  contrast.color +
                  ' on ' +
                  contrast.background +
                  ') below AA 4.5:1',
              );
            }
            const shot = resolve(evidenceDir, framework + '-' + width + '-' + theme + '.png');
            await page.screenshot({ path: shot, fullPage: true });
            assert.ok(statSync(shot).size > 5000, 'screenshot too small: ' + shot);
            matrix.push({ width, theme, ...metrics, contrasts });
          }
        }

        // Expand every notice disclosure and verify detail content survives.
        const detailRows: unknown[] = [];
        for (const c of cases.filter((c) => c.hasDetails && c.detail !== undefined)) {
          const summary = page.locator('[data-case="' + c.id + '"] .flow-notice summary').first();
          await summary.click();
          const value = page
            .locator('[data-case="' + c.id + '"] .flow-notice .flow-value pre')
            .first();
          await value.waitFor({ state: 'visible' });
          const detailText = (await value.textContent()) ?? '';
          assert.ok(
            detailText.includes(c.detail as string),
            framework + '/' + c.id + ' detail missing: ' + detailText,
          );
          detailRows.push({ id: c.id, detailText });
        }

        await page.setViewportSize({ width: 390, height: 900 });
        await page.evaluate(() => {
          document.documentElement.setAttribute('data-theme', 'light');
          document.documentElement.style.background = '#ffffff';
          document.body.style.background = '#ffffff';
        });
        await page.emulateMedia({ colorScheme: 'light' });
        const shot390 = resolve(evidenceDir, framework + '-expanded-390-light.png');
        await page.screenshot({ path: shot390, fullPage: true });
        assert.ok(statSync(shot390).size > 5000);
        await page.setViewportSize({ width: 1440, height: 900 });
        const shot1440 = resolve(evidenceDir, framework + '-expanded-1440-light.png');
        await page.screenshot({ path: shot1440, fullPage: true });
        assert.ok(statSync(shot1440).size > 5000);

        // Host-theme path: load the real primitives token stylesheet and repeat
        // the AA contrast measurement in both themes.
        await page.addStyleTag({ url: '/host-tokens.css' });
        const hostContrasts: Record<string, unknown> = {};
        for (const theme of ['light', 'dark'] as const) {
          await page.evaluate((t) => {
            document.documentElement.setAttribute('data-theme', t);
            const canvas = t === 'dark' ? '#14171e' : '#ffffff';
            document.documentElement.style.background = canvas;
            document.body.style.background = canvas;
          }, theme);
          await page.emulateMedia({ colorScheme: theme });
          const contrasts = await page.evaluate(collectStatusContrasts);
          hostContrasts[theme] = contrasts;
          for (const [status, contrast] of Object.entries(contrasts)) {
            assert.ok(
              contrast.ratio >= 4.5,
              framework +
                '/host-token/' +
                theme +
                ' ' +
                status +
                ' chip contrast ' +
                contrast.ratio +
                ' (' +
                contrast.color +
                ' on ' +
                contrast.background +
                ') below AA 4.5:1',
            );
          }
        }

        assert.deepEqual(pageErrors, [], framework + ' page errors: ' + pageErrors.join(' | '));
        report[framework] = {
          rows,
          axNameCount: axNames.length,
          ariaRows,
          matrix,
          detailRows,
          hostContrasts,
          pageErrors,
        };
        await page.close();
      }
      writeFileSync(resolve(evidenceDir, 'dom.json'), JSON.stringify(report, null, 2));
    } finally {
      await browser.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  },
);

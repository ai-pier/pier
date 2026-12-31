import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';

const webDir = fileURLToPath(new URL('../apps/web/', import.meta.url));
const BASE_PREFIX = '/pier/';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

async function startStaticSite(rootDir: string): Promise<{
  origin: string;
  close: () => Promise<void>;
}> {
  const rootResolved = resolve(rootDir);
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      let pathname = decodeURIComponent(reqUrl.pathname);
      if (pathname.startsWith(BASE_PREFIX)) {
        pathname = pathname.slice(BASE_PREFIX.length);
      } else if (pathname === '/pier') {
        pathname = '';
      } else {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      if (!pathname || pathname.endsWith('/')) pathname += 'index.html';
      const candidate = resolve(rootResolved, normalize(pathname).replace(/^[/\\]+/, ''));
      if (!candidate.startsWith(rootResolved)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const info = await stat(candidate).catch(() => null);
      const target = info?.isFile() ? candidate : join(rootResolved, 'index.html');
      const body = await readFile(target);
      res.writeHead(200, {
        'content-type': MIME_TYPES[extname(target)] ?? 'application/octet-stream',
      });
      res.end(body);
    } catch {
      res.writeHead(500);
      res.end('Internal Error');
    }
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth,
    `${label}: horizontal overflow (${metrics.scrollWidth} > ${metrics.clientWidth})`,
  );
}

async function setTheme(page: Page, target: 'light' | 'dark'): Promise<void> {
  const current = await page.evaluate(() => document.documentElement.dataset.theme ?? 'light');
  if (current !== target) {
    await page.locator('[data-testid="site-theme-toggle"]').click();
    await page.waitForFunction(
      (expected) => document.documentElement.dataset.theme === expected,
      target,
    );
  }
}

async function assertNoTextInputFocused(page: Page, label: string): Promise<void> {
  const activeTag = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return '';
    const tag = el.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || el.getAttribute('contenteditable') === 'true'
      ? tag
      : '';
  });
  assert.equal(activeTag, '', `${label}: touch interaction must not autofocus text input`);
}

test(
  'docs landing LiveWorkbench v3.1 4-stage onboarding and /demo/ pass 1440x900 fold, EN zero-ZH, 4-quadrant QA & overlay',
  { timeout: 120_000 },
  async (t) => {
    const workDir = await mkdtemp(join(tmpdir(), 'ai-pier-workbench-qa-'));
    t.after(() => rm(workDir, { recursive: true, force: true }));

    // 1. Build public showcase site
    const publicOut = join(workDir, 'public-pages');
    const builtPublic = spawnSync(
      process.execPath,
      ['build.mjs', publicOut, '--showcase', '--base', BASE_PREFIX, '--no-sourcemaps'],
      { cwd: webDir, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(builtPublic.status, 0, builtPublic.stderr);

    // 2. Build overlay showcase site adding Stage 4 channel override + simulation chip + /demo/ channel tab
    const overlayDoc = join(workDir, 'custom-guide.md');
    await writeFile(overlayDoc, '# Custom Org Guide\n\nHello overlay.\n');
    const overlayManifestPath = join(workDir, 'overlay.json');
    await writeFile(
      overlayManifestPath,
      JSON.stringify({
        siteBadge: { zh: '扩展演示版', en: 'Extended Edition' },
        extraGroups: [{ id: 'custom-org', label: { zh: '组织扩展', en: 'Org Guides' } }],
        extraDocs: [
          {
            slug: 'custom-guide',
            group: 'custom-org',
            title: { zh: '组织开箱指南', en: 'Org Quick Start' },
            summary: { zh: '自定义指南摘要', en: 'Custom guide summary' },
            files: { zh: './custom-guide.md', en: './custom-guide.md' },
          },
        ],
        liveWorkbenchOverlay: {
          extraRules: [
            {
              id: 'custom_org_observe',
              targetMatterId: 'matter_a',
              chipHint: { zh: '组织扩展', en: 'Org' },
              chipLabel: {
                zh: '模拟「组织答疑群」30s 静默聚合 → 直达事项 1 主控',
                en: 'Simulate Org channel 30s burst → Matter 1 Lead',
              },
              userPrompt: {
                zh: '开启组织群 30s 静默聚合与处理中回执，排查直达主控不刷屏。',
                en: 'Enable 30s silent org channel observation straight into lead.',
              },
              coordinatorAck: {
                zh: '已配置组织群 30s 静默聚合监听与自动贴撤回执。',
                en: 'Configured 30s silent observation and auto-revoked ack for the org channel.',
              },
              memoryTitle: {
                zh: '组织群静默直达主控（自动贴撤）',
                en: 'Org silent observe → Lead',
              },
              memoryDetail: { zh: '本地运行 · 写操作确认护栏', en: 'Local host · write guard' },
              round2Prompt: {
                zh: '[模拟组织群入站] 2 条带图报错已聚合，请排查！',
                en: '[Simulate Org Burst] 2 error screenshots merged — please inspect!',
              },
              round2InboundBubble: {
                zh: '组织答疑群（2 条带图报错）：回调超时，请帮忙看下！',
                en: 'Org Support Channel (2 burst screenshots): callback timeout — please check!',
              },
              round2InboundMeta: {
                zh: '30s 聚合 2 条带图消息 → 直达主控上下文',
                en: '30s merged 2 screenshot messages → Lead context',
              },
              round2AckAttached: { zh: '处理中回执已贴上', en: 'Ack Attached' },
              round2AckRevoked: { zh: '处理中回执已撤回', en: 'Ack Auto-Revoked' },
              round2ChildNodeTitle: { zh: '组织群 · 静默入站', en: 'Org Channel · Inbound' },
              round2ChildNodeDoneBadge: { zh: '回执已撤回', en: 'Ack Cleared' },
              round2CoordinatorSummary: {
                zh: '已复用本事项上下文定位超时根因并生成待确认草稿。',
                en: 'Reused Matter context to isolate timeout root cause and prepared draft reply.',
              },
              round2VerifyBanner: {
                zh: '✓ 组织群直达主控上下文 · 回执已自动撤回 · 零群刷屏',
                en: '✓ Org channel routed to Lead · ack auto-revoked · zero spam',
              },
            },
          ],
        },
        demoChannelTab: {
          id: 'org-channel',
          tabLabel: { zh: '通道演示', en: 'Channel' },
          pageTitle: { zh: '外部通道联动演示', en: 'Channel Bridge Demo' },
          pageSubtitle: {
            zh: '通过通用 overlay 协议注入的演示页',
            en: 'Injected via generic overlay schema',
          },
          safetyBanner: {
            zh: '仅运行于个人本机，写操作需人工确认。',
            en: 'Local personal host only; writes require confirmation.',
          },
          subTabLabels: {
            todos: { zh: '待办', en: 'Inbox' },
            rules: { zh: '规则', en: 'Rules' },
            activity: { zh: '动态', en: 'Activity' },
          },
          todos: [
            {
              id: 'todo-1',
              title: { zh: '确认草稿回复', en: 'Confirm draft reply' },
              source: { zh: '答疑群', en: 'Support' },
              statusBadge: { zh: '待确认', en: 'Pending' },
              statusTone: 'warn',
              detail: { zh: '外部群写操作默认拦截待确认。', en: 'External group write gated.' },
              targetSessionId: 'demo-matter-a-lead',
            },
          ],
          rules: [
            {
              id: 'rule-observe',
              title: { zh: '业务群静默聚合 → 事项 A 主控', en: 'Group observe → Matter A' },
              modeBadge: { zh: '静默监听', en: 'Observe' },
              summary: { zh: '30s 静默聚合直达主控。', en: '30s silent aggregation.' },
              triggerLabel: { zh: '模拟触发 →', en: 'Simulate →' },
              targetMatterId: 'matter_a',
              simulatedEvent: {
                title: { zh: '已聚合 2 条群报错', en: 'Aggregated 2 error bursts' },
                detail: { zh: '直达星海网关主控上下文。', en: 'Routed to Starlight Lead.' },
                statusBadge: { zh: '处理中', en: 'In Progress' },
                resolvedBadge: { zh: '已撤回回执', en: 'Ack Cleared' },
                coordinatorContext: {
                  zh: '已收到通道入站上下文：回调超时定位完成。',
                  en: 'Received channel inbound context: callback timeout isolated.',
                },
                jumpLabel: { zh: '进入事项 A 主控 →', en: 'Open Matter A Lead →' },
              },
            },
          ],
          activities: [
            {
              id: 'act-1',
              time: { zh: '5 分钟前', en: '5m ago' },
              title: { zh: '已完成静默排查', en: 'Completed silent triage' },
              detail: { zh: '零群刷屏。', en: 'Zero group spam.' },
            },
          ],
        },
        trustCardNotes: {
          clean_exit: {
            zh: '组织附注：个人通道仅跑本机并受写操作确认保护。',
            en: 'Org note: personal channel runs locally with write confirmation guard.',
          },
        },
      }),
    );

    const overlayOut = join(workDir, 'overlay-pages');
    const builtOverlay = spawnSync(
      process.execPath,
      [
        'build.mjs',
        overlayOut,
        '--showcase',
        '--base',
        BASE_PREFIX,
        '--no-sourcemaps',
        '--docs-overlay',
        overlayManifestPath,
      ],
      { cwd: webDir, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(builtOverlay.status, 0, builtOverlay.stderr);

    const publicSite = await startStaticSite(publicOut);
    const overlaySite = await startStaticSite(overlayOut);
    t.after(async () => {
      await publicSite.close();
      await overlaySite.close();
    });

    const browser: Browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const errors: string[] = [];
    const bindErrors = (page: Page, label: string) => {
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(`[${label}] console.error: ${msg.text()}`);
      });
      page.on('pageerror', (err) => {
        errors.push(`[${label}] pageerror: ${err.message}`);
      });
    };

    // A. Desktop 1440x900: Above-the-fold + 4-stage natural progression + EN zero-Chinese check
    const desktopPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    bindErrors(desktopPage, 'public-desktop');
    await desktopPage.goto(`${publicSite.origin}${BASE_PREFIX}?lang=zh`, {
      waitUntil: 'networkidle',
    });

    const eyebrowText = await desktopPage.getByTestId('hero-eyebrow').innerText();
    assert.match(eyebrowText, /多设备 Agent 工作台/);
    assert.match(eyebrowText, /10 大官方插件/);
    assert.equal(await desktopPage.locator('select, datalist').count(), 0);
    assert.equal(await desktopPage.locator('[data-testid="hero-cta-row"] > *').count(), 2);

    // Verify 5-stage progress pills in public build (Stage 6 Overview is sunset)
    assert.match(await desktopPage.getByTestId('lw-stage-pill-1').innerText(), /单个会话/);
    assert.match(await desktopPage.getByTestId('lw-stage-pill-2').innerText(), /升级事项/);
    assert.match(await desktopPage.getByTestId('lw-stage-pill-3').innerText(), /多事项隔离/);
    assert.match(await desktopPage.getByTestId('lw-stage-pill-4').innerText(), /多设备联合/);
    assert.match(await desktopPage.getByTestId('lw-stage-pill-5').innerText(), /自写插件魔改/);
    assert.equal(await desktopPage.getByTestId('lw-stage-pill-6').count(), 0);

    // Stage 1 initial cleanliness: zero Matter tree, zero Memory panel, zero "主控" wording, 1 device online
    assert.equal(await desktopPage.getByTestId('lw-matter-switcher').count(), 0);
    assert.equal(await desktopPage.getByTestId('lw-memory-panel').count(), 0);
    assert.equal(await desktopPage.getByTestId('lw-devices-strip').getAttribute('data-count'), '1');
    const stage1RailText = await desktopPage.getByTestId('lw-rail').innerText();
    assert.match(stage1RailText, /订单回调排查/);
    assert.doesNotMatch(stage1RailText, /主控|事项/);

    for (const theme of ['light', 'dark'] as const) {
      await setTheme(desktopPage, theme);
      await assertNoHorizontalOverflow(desktopPage, `desktop ${theme} initial`);
      const fold = await desktopPage.evaluate(() => {
        const hero = document
          .querySelector('[data-testid="landing-hero"]')
          ?.getBoundingClientRect();
        const frame = document.querySelector('[data-testid="lw-frame"]')?.getBoundingClientRect();
        const sendBtn = document
          .querySelector('[data-testid="lw-send-btn"]')
          ?.getBoundingClientRect();
        const metrics = document
          .querySelector('[data-testid="lw-metrics-strip"]')
          ?.getBoundingClientRect();
        return {
          heroHeight: hero ? Math.round(hero.height) : 9999,
          frameBottom: frame ? Math.round(frame.bottom) : 9999,
          sendBottom: sendBtn ? Math.round(sendBtn.bottom) : 9999,
          metricsBottom: metrics ? Math.round(metrics.bottom) : 9999,
        };
      });
      assert.ok(fold.heroHeight <= 234, `Hero height ${fold.heroHeight}px exceeds 26% of 900px`);
      assert.ok(fold.frameBottom <= 900, `Workbench bottom ${fold.frameBottom}px overflows 900px`);
      assert.ok(fold.sendBottom <= 900, `Send button bottom ${fold.sendBottom}px overflows 900px`);
      assert.ok(
        fold.metricsBottom <= 900,
        `Metrics strip bottom ${fold.metricsBottom}px overflows 900px`,
      );
    }

    // Verify zero non-Git/hidden-Git marketing copy across the entire landing page
    const fullLandingText = await desktopPage.locator('main.landing-main').innerText();
    assert.doesNotMatch(
      fullLandingText,
      /非代码目录|非 Git|非仓库|隐藏 Git|隐 Git|Git hidden|Non-Git|auto-hides outside Git/i,
      'Homepage landing page must not advertise non-Git/hidden-Git copy',
    );

    // Stage 1 -> send daily question -> reassurance strip -> composer switches to Stage 2 spoken prompt
    await setTheme(desktopPage, 'light');
    await desktopPage.getByTestId('lw-send-btn').click();
    await desktopPage.getByTestId('lw-stage1-reassure').waitFor({ timeout: 3000 });
    assert.match(
      await desktopPage.getByTestId('lw-stage1-reassure').innerText(),
      /与原版 Codex 体验完全一致/,
    );
    assert.match(await desktopPage.getByTestId('lw-composer-input').inputValue(), /星海网关优化/);

    // Stage 2 -> in-place upgrade to Matter 1 + Shared Memory + 3 child tracks + Rule A rapid double-click dedupe
    await desktopPage.getByTestId('lw-send-btn').click();
    await desktopPage.getByTestId('lw-msg-s2-done').waitFor({ timeout: 5000 });
    assert.equal(
      await desktopPage.getByTestId('lw-frame').getAttribute('data-onboarding-stage'),
      '2',
    );
    await desktopPage.getByTestId('lw-matter-btn-matter_a').waitFor();
    await desktopPage.getByTestId('lw-memory-panel').waitFor();

    await desktopPage.evaluate(() => {
      const chipA = document.querySelector<HTMLButtonElement>(
        '[data-testid="lw-rule-chip-concise_and_review"]',
      );
      const chipB = document.querySelector<HTMLButtonElement>(
        '[data-testid="lw-rule-chip-save_quota_no_xhigh"]',
      );
      chipA?.click();
      chipA?.click();
      chipB?.click();
    });
    await desktopPage.getByTestId('lw-memory-new').waitFor({ timeout: 3000 });
    assert.equal(await desktopPage.locator('[data-testid^="lw-msg-s2-rule-"]').count(), 1);
    assert.equal(await desktopPage.locator('[data-testid^="lw-msg-s2-ack-"]').count(), 1);

    await desktopPage.getByTestId('lw-send-btn').click();
    await desktopPage.getByTestId('lw-round2-bullets').waitFor({ timeout: 5000 });
    assert.equal(await desktopPage.locator('[data-testid="lw-round2-bullets"] li').count(), 3);
    await desktopPage.getByTestId('lw-node-s2r-cross-review').waitFor();
    assert.match(await desktopPage.getByTestId('lw-verify-banner').innerText(), /跨模型/);

    // Try other rule -> Rule B (auto-downshift routine children to balanced effort)
    await desktopPage.getByTestId('lw-try-another-rule').click();
    await desktopPage.getByTestId('lw-rule-chip-save_quota_no_xhigh').click();
    await desktopPage.getByTestId('lw-memory-new').waitFor({ timeout: 3000 });
    await desktopPage.getByTestId('lw-send-btn').click();
    await desktopPage.getByTestId('lw-msg-s2r-b-done').waitFor({ timeout: 5000 });
    assert.match(
      await desktopPage.getByTestId('lw-msg-s2r-b-dispatch').innerText(),
      /自动降档 → 常规档/,
    );

    // Stage 3 -> open Matter 2 -> strict memory isolation + q1-brief.pdf preview & Escape close
    await desktopPage.getByTestId('lw-next-stage-3').click();
    assert.equal(
      await desktopPage.getByTestId('lw-frame').getAttribute('data-onboarding-stage'),
      '3',
    );
    assert.equal(await desktopPage.getByTestId('lw-frame').getAttribute('data-matter'), 'matter_b');
    assert.equal(await desktopPage.getByTestId('lw-memory-new').count(), 0);
    assert.match(await desktopPage.getByTestId('lw-memory-panel').innerText(), /纯一手数据/);

    // Switch back to Matter 1 -> NEW memory intact; switch back to Matter 2 -> clean isolation
    await desktopPage.getByTestId('lw-matter-btn-matter_a').click();
    await desktopPage.getByTestId('lw-memory-new').waitFor();
    await desktopPage.getByTestId('lw-matter-btn-matter_b').click();
    assert.equal(await desktopPage.getByTestId('lw-memory-new').count(), 0);

    await desktopPage.getByTestId('lw-send-btn').click();
    await desktopPage.getByTestId('lw-msg-s3-done').waitFor({ timeout: 5000 });
    await desktopPage.getByTestId('lw-artifact-chip').click();
    await desktopPage.getByTestId('lw-artifact-preview').waitFor();
    await desktopPage.keyboard.press('Escape');
    await desktopPage.getByTestId('lw-artifact-preview').waitFor({ state: 'detached' });

    // Stage 4 -> 2 devices online + clickable blue @session chip & peek + mobile viewport drawer
    await desktopPage.getByTestId('lw-next-stage-4').click();
    assert.equal(
      await desktopPage.getByTestId('lw-frame').getAttribute('data-onboarding-stage'),
      '4',
    );
    assert.equal(await desktopPage.getByTestId('lw-devices-strip').getAttribute('data-count'), '2');
    await desktopPage.getByTestId('lw-send-btn').click();
    await desktopPage.getByTestId('lw-msg-s4-done-mention').waitFor({ timeout: 4000 });
    await desktopPage.getByTestId('lw-mention-chip').click();
    await desktopPage.getByTestId('lw-mention-peek').waitFor();

    // Backward jump regression: Stage 4 -> Stage 2 / Stage 3 must restore stage-scoped devices & matters
    await desktopPage.getByTestId('lw-stage-pill-2').click();
    assert.equal(await desktopPage.getByTestId('lw-devices-strip').getAttribute('data-count'), '1');
    assert.match(await desktopPage.getByTestId('lw-scope-pill').innerText(), /1 台设备在线/);
    assert.equal(await desktopPage.getByTestId('lw-matter-btn-matter_a').count(), 1);
    assert.equal(await desktopPage.getByTestId('lw-matter-btn-matter_b').count(), 0);

    await desktopPage.getByTestId('lw-stage-pill-4').click();
    assert.equal(await desktopPage.getByTestId('lw-devices-strip').getAttribute('data-count'), '2');
    await desktopPage.getByTestId('lw-stage-pill-3').click();
    assert.equal(await desktopPage.getByTestId('lw-devices-strip').getAttribute('data-count'), '1');
    assert.doesNotMatch(await desktopPage.getByTestId('lw-scope-pill').innerText(), /2 台设备/);
    assert.equal(await desktopPage.getByTestId('lw-matter-btn-matter_a').count(), 1);
    assert.equal(await desktopPage.getByTestId('lw-matter-btn-matter_b').count(), 1);

    // Mid-run Stage 2 steer regression: clicking memory chip after dispatch leaves zero stuck .is-running chips
    await desktopPage.getByTestId('lw-reset-btn').click();
    await desktopPage.getByTestId('lw-send-btn').click();
    await desktopPage.getByTestId('lw-stage1-reassure').waitFor({ timeout: 3000 });
    await desktopPage.getByTestId('lw-send-btn').click();
    await desktopPage.getByTestId('lw-msg-s2-dispatch').waitFor({ timeout: 2000 });
    await desktopPage.getByTestId('lw-rule-chip-save_quota_no_xhigh').click();
    await desktopPage.getByTestId('lw-memory-new').waitFor({ timeout: 3000 });
    await desktopPage.getByTestId('lw-msg-s2-done').waitFor({ timeout: 2000 });
    assert.equal(await desktopPage.locator('.lw-dispatch-chip.is-running').count(), 0);
    assert.equal(await desktopPage.locator('.lw-node.is-running').count(), 0);

    // Return to Stage 3/4 state for mobile preview drawer check
    await desktopPage.getByTestId('lw-stage-pill-4').click();

    // Mobile preview toggle + light drawers + metrics + 3 trust cards
    await desktopPage.getByTestId('lw-viewport-toggle').click();
    assert.equal(await desktopPage.getByTestId('lw-frame').getAttribute('data-viewport'), 'mobile');
    await desktopPage.getByTestId('lw-mobile-bar').waitFor();
    await desktopPage.getByTestId('lw-mobile-memory-trigger').click();
    await desktopPage.getByTestId('lw-mobile-drawer').waitFor();
    await desktopPage.getByTestId('lw-mobile-drawer-close').click();
    await desktopPage.getByTestId('lw-mobile-matters-trigger').click();
    await desktopPage.getByTestId('lw-mobile-matter-btn-matter_b').click();
    assert.equal(await desktopPage.getByTestId('lw-frame').getAttribute('data-matter'), 'matter_b');
    await desktopPage.getByTestId('lw-viewport-toggle').click();

    await desktopPage.getByTestId('lw-metric-cache-hit').click();
    await desktopPage.getByTestId('lw-metric-evidence').waitFor();
    for (const cardId of ['native_switch', 'zero_hijack', 'clean_exit']) {
      await desktopPage.getByTestId(`trust-card-${cardId}`).waitFor();
    }

    // Strict English (?lang=en) zero-Chinese check across ALL 5 stages, Hero, Metrics & Trust Cards
    await desktopPage.goto(`${publicSite.origin}${BASE_PREFIX}?lang=en`, {
      waitUntil: 'networkidle',
    });
    for (const stageNum of [1, 2, 3, 4, 5] as const) {
      if (stageNum > 1) {
        await desktopPage.getByTestId(`lw-stage-pill-${stageNum}`).click();
      }
      const enText = await desktopPage.evaluate(() => {
        const ids = ['landing-hero', 'live-workbench', 'trust-cards-section'];
        return ids
          .map((id) => document.querySelector(`[data-testid="${id}"]`)?.textContent ?? '')
          .join('\n');
      });
      assert.doesNotMatch(
        enText,
        /[\u4e00-\u9fff]/,
        `English stage ${stageNum} must contain zero Chinese characters, found: ${enText.match(/[\u4e00-\u9fff]+/g)?.join(', ')}`,
      );
    }
    await desktopPage.close();

    // B. Mobile 390x844 light & dark QA + zero autofocus + /demo/
    const mobilePage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    bindErrors(mobilePage, 'public-mobile');
    await mobilePage.goto(`${publicSite.origin}${BASE_PREFIX}?lang=zh`, {
      waitUntil: 'networkidle',
    });
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(mobilePage, theme);
      await assertNoHorizontalOverflow(mobilePage, `mobile ${theme} landing`);
    }
    await mobilePage.getByTestId('lw-send-btn').click();
    await mobilePage.getByTestId('lw-stage1-reassure').waitFor({ timeout: 3000 });
    await mobilePage.getByTestId('lw-stage-pill-2').click();
    await mobilePage.getByTestId('lw-rule-chip-concise_and_review').click();
    await mobilePage.getByTestId('lw-msg-s2-ack-concise_and_review').waitFor({ timeout: 3000 });
    await assertNoTextInputFocused(mobilePage, 'mobile rule chip click');
    await assertNoHorizontalOverflow(mobilePage, 'mobile after interaction');

    // Mobile 390x844 P1 guard: bounded .lw-frame keeps composer dock & send button in viewport and auto-scrolls .lw-feed
    await mobilePage.getByTestId('lw-frame').scrollIntoViewIfNeeded();
    const mobileWorkbenchMetrics = await mobilePage.evaluate(() => {
      const frame = document.querySelector('[data-testid="lw-frame"]');
      const feed = document.querySelector('[data-testid="lw-feed"]');
      const dock = document.querySelector('[data-testid="lw-composer-dock"]');
      const send = document.querySelector('[data-testid="lw-send-btn"]');
      if (!frame || !feed || !dock || !send) return null;
      const frameRect = frame.getBoundingClientRect();
      const dockRect = dock.getBoundingClientRect();
      const sendRect = send.getBoundingClientRect();
      return {
        frameHeight: Math.round(frameRect.height),
        dockBottom: Math.round(dockRect.bottom),
        sendBottom: Math.round(sendRect.bottom),
        viewportHeight: window.innerHeight,
        feedOverflowY: getComputedStyle(feed).overflowY,
        feedScrollGap: Math.round(feed.scrollHeight - (feed.scrollTop + feed.clientHeight)),
      };
    });
    assert.ok(mobileWorkbenchMetrics, 'mobile workbench layout elements must exist');
    assert.ok(
      mobileWorkbenchMetrics.frameHeight <= 644,
      `mobile .lw-frame height ${mobileWorkbenchMetrics.frameHeight}px must stay bounded <= 644px`,
    );
    assert.ok(
      mobileWorkbenchMetrics.dockBottom <= mobileWorkbenchMetrics.viewportHeight &&
        mobileWorkbenchMetrics.sendBottom <= mobileWorkbenchMetrics.viewportHeight,
      `mobile Stage 2 composer dock/send must remain inside 844px viewport: ${JSON.stringify(mobileWorkbenchMetrics)}`,
    );
    assert.equal(
      mobileWorkbenchMetrics.feedOverflowY,
      'auto',
      'mobile .lw-feed must remain scrollable with overflow-y: auto',
    );
    assert.ok(
      mobileWorkbenchMetrics.feedScrollGap <= 24,
      `mobile .lw-feed must auto-scroll near bottom (gap=${mobileWorkbenchMetrics.feedScrollGap}px)`,
    );

    await mobilePage.goto(`${publicSite.origin}${BASE_PREFIX}demo/?lang=zh`, {
      waitUntil: 'networkidle',
    });
    await mobilePage.getByTestId('showcase-card-context').waitFor();
    const mobileStripHeight = await mobilePage.evaluate(() =>
      Math.round(
        document.querySelector('[data-testid="showcase-strip"]')?.getBoundingClientRect().height ??
          999,
      ),
    );
    assert.ok(
      mobileStripHeight <= 88,
      `Mobile /demo/ topbar height ${mobileStripHeight}px exceeds 88px`,
    );
    await mobilePage.getByTestId('showcase-card-matters').click();
    await mobilePage.getByTestId('showcase-decision-card').waitFor();
    await assertNoHorizontalOverflow(mobilePage, 'mobile /demo/');
    await assertNoTextInputFocused(mobilePage, 'mobile /demo/');
    await mobilePage.close();

    // C. Overlay build verifies Stage 4 label override + inbound ack (attached -> revoked) & /demo/ channel tab
    const overlayPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    bindErrors(overlayPage, 'overlay-desktop');
    await overlayPage.goto(`${overlaySite.origin}${BASE_PREFIX}?lang=zh`, {
      waitUntil: 'networkidle',
    });
    await overlayPage.getByTestId('site-overlay-badge').waitFor();
    assert.match(await overlayPage.getByTestId('trust-note-clean_exit').innerText(), /组织附注/);
    assert.match(await overlayPage.getByTestId('lw-stage-pill-4').innerText(), /多设备 & 通道演示/);

    await overlayPage.getByTestId('lw-stage-pill-4').click();
    await overlayPage.getByTestId('lw-overlay-chip-custom_org_observe').click();
    await overlayPage.getByTestId('lw-inbound-ack-badge').waitFor({ timeout: 3000 });
    assert.equal(
      await overlayPage.getByTestId('lw-inbound-ack-badge').getAttribute('data-ack-state'),
      'attached',
    );
    await overlayPage
      .getByTestId('lw-msg-s4-ov-done-custom_org_observe')
      .waitFor({ timeout: 5000 });
    assert.equal(
      await overlayPage.getByTestId('lw-inbound-ack-badge').getAttribute('data-ack-state'),
      'revoked',
    );
    assert.match(await overlayPage.getByTestId('lw-verify-banner').innerText(), /回执已自动撤回/);

    // Verify overlay demoChannelTab injects into /demo/ and jumps to coordinator with inbound context
    await overlayPage.goto(`${overlaySite.origin}${BASE_PREFIX}demo/?lang=zh`, {
      waitUntil: 'networkidle',
    });
    const nav = overlayPage.getByRole('navigation', { name: '主导航' });
    await nav.getByRole('tab', { name: /通道演示/ }).click();
    await overlayPage.getByTestId('showcase-channel-view').waitFor();
    await overlayPage.getByTestId('sc-channel-trigger-rule-observe').click();
    await overlayPage.getByTestId('sc-channel-sim-result').waitFor();
    await overlayPage.getByTestId('sc-channel-jump-btn').click();
    await overlayPage.getByTestId('showcase-channel-view').waitFor({ state: 'hidden' });
    await overlayPage.getByTestId('thread-title').getByText('星海网关 v2.0 · 主控').waitFor();
    await overlayPage
      .getByTestId('transcript')
      .getByText('已收到通道入站上下文：回调超时定位完成。')
      .waitFor();
    await overlayPage.close();

    // D. Overlay markdown containment rejects path escape
    const badManifestPath = join(workDir, 'bad-escape-overlay.json');
    await writeFile(
      badManifestPath,
      JSON.stringify({
        extraGroups: [{ id: 'bad-org', label: { zh: '坏路径', en: 'Bad' } }],
        extraDocs: [
          {
            slug: 'escape-doc',
            group: 'bad-org',
            title: { zh: '逃逸测试', en: 'Escape' },
            files: { zh: '../../../etc/hosts', en: '../../../etc/hosts' },
          },
        ],
      }),
    );
    const badEscape = spawnSync(
      process.execPath,
      ['build.mjs', join(workDir, 'bad-out'), '--showcase', '--docs-overlay', badManifestPath],
      { cwd: webDir, encoding: 'utf8', timeout: 30_000 },
    );
    assert.notEqual(badEscape.status, 0, 'overlay build must reject path traversal outside root');
    assert.match(badEscape.stderr, /escapes overlay root/i);

    assert.deepEqual(errors, [], `Browser errors detected:\n${errors.join('\n')}`);
  },
);

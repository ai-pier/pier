import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';
import { formatPeerMessageEnvelope, parseSystemEnvelopes } from '../packages/core/src/index.ts';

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
  const ch = (v: number) => {
    const n = v / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(rgb.r) + 0.7152 * ch(rgb.g) + 0.0722 * ch(rgb.b);
}

function rectsOverlap(
  a: { left: number; right: number; top: number; bottom: number },
  b: { left: number; right: number; top: number; bottom: number },
): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

const SAMPLE_EVENTS_RAW = [
  '<pier-matter-events requestId="req-e2e-9981">',
  '- child=统一协议可视化前端分片 | sessionId=codex.0123456789abcdef01234567.child01 | delegationId=del-e2e-uuid-001 | matter=AI Pier | status=reviewing | rounds=1/20 | goal="实现紧凑可折叠卡片" | doneWhen=passed:2/3;pending:1 | digest="已完成解析器与卡片首版，等待 Playwright 回归验证"',
  '- child=移动端布局核查 | sessionId=codex.0123456789abcdef01234567.child02 | delegationId=del-e2e-uuid-002 | matter=AI Pier | status=completed | rounds=2/20 | goal="核查窄屏按钮零重叠" | digest="390px 窄屏展开按钮已左置对齐"',
  '</pier-matter-events>',
  '',
  '子会话终稿（del-e2e-uuid-001）',
  '1. 新增统一协议解析器，覆盖全部 <pier-*> 头部标签。',
  '2. 折叠态高度紧凑，点击后可查看完整终稿与原始协议抽屉。',
  '',
  'doneWhen 清单：存在待核销或未通过验收项，请逐条核对后留证再收口。',
  '验收：缺回执或有异常请按需 session_read 并用 matter_session_note 更新；续聊 session_send。',
].join('\r\n');

const SAMPLE_ALERT_RAW = [
  '<pier-matter-escalation-alert replyMode="none" matterId="m-parent-01" delegationId="del-esc-77" escalationRevision="2" raisedBy="system">',
  '- delegationId=del-esc-77 | matter=核心底座 | matterId=m-parent-01 | supervisorSessionId=codex.0123456789abcdef01234567.sup01 | childSessionId=codex.0123456789abcdef01234567.sub09 | escalationRevision=2 | raisedBy=system | goal="数据库迁移验证" | reason="连续两轮触发只读锁超时，需父主控介入决策"',
  '</pier-matter-escalation-alert>',
  '',
  '单向升级告警（replyMode=none）：下级子事项托管任务进入 needs-human，请先由父主控承接消化。',
].join('\n');

const SAMPLE_HANDOVER_RAW = [
  '<pier-matter-handover>',
  'matter=AI Pier | id=m-root-01 | to=codex.0123456789abcdef01234567.leadnew | from=codex.0123456789abcdef01234567.leadold',
  'note="请继续验收 C4 统一系统协议可视化分片"',
  '[delegations]',
  '- del-1 reviewing',
  '</pier-matter-handover>',
  '',
  '你已接任本事项主控会话（Coordinator）。如需完整背景请按需调用 matter_context。',
].join('\n');

const SAMPLE_CONTEXT_RAW = [
  '<pier-matter-context>',
  '[pack role=work inherited=AI Pier]',
  '始终遵循插件隔离红线与单测门禁。',
  '[memory_refs]',
  '- delivery-workflow-policy (交付策略): 串行测试并提交干净本地 commit',
  '- active-release-wave (发布波次): v0.16.57 统一协议可视化',
  '[session_refs]',
  '- sessionId=codex.0123456789abcdef01234567.ref01 | title=上轮主控调研 | state=done',
  '</pier-matter-context>',
  '',
  '请立即实现 SystemEnvelopeCard 并补齐亮暗色与 390px 窄屏回归。',
].join('\n');

test('parseSystemEnvelopes structures all Pier system envelopes and stays idempotent without false positives', () => {
  // 1. <pier-matter-events requestId="..."> with CRLF, multi-item, final report, and guidance
  const eventsRes = parseSystemEnvelopes(SAMPLE_EVENTS_RAW);
  assert.equal(eventsRes.hasSystemEnvelope, true);
  assert.equal(eventsRes.isStandalone, true);
  assert.equal(eventsRes.humanBody, '');
  assert.equal(eventsRes.envelopes.length, 1);
  const ev = eventsRes.envelopes[0]!;
  assert.equal(ev.kind, 'events');
  assert.equal(ev.items.length, 2);
  assert.equal(ev.items[0]!.title, '统一协议可视化前端分片');
  assert.equal(ev.items[0]!.scopeTitle, 'AI Pier');
  assert.equal(ev.items[0]!.status, 'reviewing');
  assert.equal(ev.items[0]!.rounds, '1/20');
  assert.equal(ev.items[0]!.sessionId, 'codex.0123456789abcdef01234567.child01');
  assert.equal(ev.items[0]!.delegationId, 'del-e2e-uuid-001');
  assert.equal(ev.items[0]!.doneWhen, 'passed:2/3;pending:1');
  assert.equal(ev.trace.requestId, 'req-e2e-9981');
  assert.deepEqual(ev.trace.delegationIds, ['del-e2e-uuid-001', 'del-e2e-uuid-002']);
  assert.equal(
    ev.sections.some((s) => s.kind === 'report' && s.body.includes('新增统一协议解析器')),
    true,
  );
  assert.equal(
    ev.sections.some((s) => s.kind === 'guidance' && s.body.includes('doneWhen 清单')),
    true,
  );
  assert.equal(ev.summary.includes('req-e2e-9981'), false);
  assert.equal(ev.summary.includes('del-e2e-uuid-001'), false);

  // Idempotency
  assert.deepEqual(parseSystemEnvelopes(SAMPLE_EVENTS_RAW), eventsRes);
  assert.equal(parseSystemEnvelopes(eventsRes.humanBody).hasSystemEnvelope, false);

  // 2. <pier-matter-escalation-alert ...>
  const alertRes = parseSystemEnvelopes(SAMPLE_ALERT_RAW);
  assert.equal(alertRes.isStandalone, true);
  assert.equal(alertRes.envelopes[0]!.kind, 'alert');
  assert.equal(alertRes.envelopes[0]!.tone, 'danger');
  assert.equal(alertRes.envelopes[0]!.scopeTitle, '核心底座');
  assert.match(alertRes.envelopes[0]!.summary, /只读锁超时/);
  assert.equal(alertRes.envelopes[0]!.items[0]!.delegationId, 'del-esc-77');
  assert.equal(alertRes.envelopes[0]!.items[0]!.sessionId, 'codex.0123456789abcdef01234567.sub09');

  // 3. <pier-matter-handover>
  const handoverRes = parseSystemEnvelopes(SAMPLE_HANDOVER_RAW);
  assert.equal(handoverRes.isStandalone, true);
  assert.equal(handoverRes.envelopes[0]!.kind, 'handover');
  assert.equal(handoverRes.envelopes[0]!.scopeTitle, 'AI Pier');
  assert.equal(handoverRes.envelopes[0]!.toSessionId, 'codex.0123456789abcdef01234567.leadnew');
  assert.deepEqual(handoverRes.envelopes[0]!.fromSessionIds, [
    'codex.0123456789abcdef01234567.leadold',
  ]);
  assert.equal(handoverRes.envelopes[0]!.note, '请继续验收 C4 统一系统协议可视化分片');

  // 4. <pier-matter-context> + real task prompt
  const ctxRes = parseSystemEnvelopes(SAMPLE_CONTEXT_RAW);
  assert.equal(ctxRes.hasSystemEnvelope, true);
  assert.equal(ctxRes.isStandalone, false);
  assert.equal(ctxRes.envelopes[0]!.kind, 'context');
  assert.equal(ctxRes.envelopes[0]!.role, 'work');
  assert.equal(ctxRes.envelopes[0]!.scopeTitle, 'AI Pier');
  assert.deepEqual(ctxRes.envelopes[0]!.memoryKeys, [
    'delivery-workflow-policy',
    'active-release-wave',
  ]);
  assert.equal(ctxRes.envelopes[0]!.items[0]!.sessionId, 'codex.0123456789abcdef01234567.ref01');
  assert.equal(ctxRes.humanBody, '请立即实现 SystemEnvelopeCard 并补齐亮暗色与 390px 窄屏回归。');
  assert.equal(parseSystemEnvelopes(ctxRes.humanBody).hasSystemEnvelope, false);

  // 5. Cron + wakeup + unknown <pier-*> fallback
  const cronRes = parseSystemEnvelopes(
    '<pier-cron jobId="cron-1" name="夜间健康巡检">\n检查磁盘与队列堆积\n</pier-cron>',
  );
  assert.equal(cronRes.isStandalone, true);
  assert.equal(cronRes.envelopes[0]!.kind, 'cron');
  assert.equal(cronRes.envelopes[0]!.title, '夜间健康巡检');

  const cronPrefixRes = parseSystemEnvelopes('[定时唤醒 · 每日汇总]\n请汇总今日变更');
  assert.equal(cronPrefixRes.hasSystemEnvelope, true);
  assert.equal(cronPrefixRes.envelopes[0]!.kind, 'cron');
  assert.equal(cronPrefixRes.humanBody, '请汇总今日变更');

  const wakeupRes = parseSystemEnvelopes(
    '<pier-intake-wakeup kind="coordinator" requestId="wk-1">\n已确认归组\n</pier-intake-wakeup>',
  );
  assert.equal(wakeupRes.isStandalone, true);
  assert.equal(wakeupRes.envelopes[0]!.kind, 'wakeup');
  assert.equal(wakeupRes.envelopes[0]!.title, '已确认归组 · coordinator');

  // Generic third-party wakeup with kind="dismiss" must NOT be mislabeled as grouping dismissal
  const customWakeupRes = parseSystemEnvelopes(
    '<pier-custom-wakeup kind="dismiss" requestId="wk-2">\n已取消提醒\n</pier-custom-wakeup>',
  );
  assert.equal(customWakeupRes.isStandalone, true);
  assert.equal(customWakeupRes.envelopes[0]!.kind, 'wakeup');
  assert.equal(customWakeupRes.envelopes[0]!.title, '已取消提醒 · dismiss');
  assert.ok(!customWakeupRes.envelopes[0]!.title.includes('归组'));

  const unknownRes = parseSystemEnvelopes(
    '<pier-custom-audit requestId="aud-9" title="网格状态通知">\nnode=edge-1 ok\n</pier-custom-audit>',
  );
  assert.equal(unknownRes.isStandalone, true);
  assert.equal(unknownRes.envelopes[0]!.kind, 'generic');
  assert.equal(unknownRes.envelopes[0]!.title, '网格状态通知');
  assert.equal(unknownRes.envelopes[0]!.trace.requestId, 'aud-9');

  // 6. <pier-peer-message> must NOT be hijacked away from PeerBadge
  const peerMsg = formatPeerMessageEnvelope('请核对接口契约', {
    fromSessionId: 'codex.0123456789abcdef01234567.peer01',
    fromTitle: '上游主控',
    replyMode: 'send-back',
  });
  const peerRes = parseSystemEnvelopes(peerMsg);
  assert.equal(peerRes.hasSystemEnvelope, false);
  assert.equal(peerRes.humanBody, peerMsg);

  // 7. User prose and fenced code blocks must NEVER be misclassified
  const userProse = '刚才那条 <pier-matter-events requestId="x"> 报错我已经修好了';
  assert.equal(parseSystemEnvelopes(userProse).hasSystemEnvelope, false);
  assert.equal(parseSystemEnvelopes(userProse).humanBody, userProse);

  const fencedCode =
    '```xml\n<pier-matter-events requestId="demo">\n- child=demo\n</pier-matter-events>\n```';
  assert.equal(parseSystemEnvelopes(fencedCode).hasSystemEnvelope, false);
  assert.equal(parseSystemEnvelopes(fencedCode).humanBody, fencedCode);

  const inlineWithProse = '<pier-demo>hello</pier-demo> 这是普通行内示例文本';
  assert.equal(parseSystemEnvelopes(inlineWithProse).hasSystemEnvelope, false);
});

async function buildHarness() {
  const result = await build({
    stdin: {
      resolveDir: resolve('packages/react'),
      contents: `
        import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import { MessageFlow } from '@ai-pier/react';
        import '@ai-pier/react/styles.css';
        import '../../apps/web/src/design-system.css';
        import '../../apps/web/src/workspace/transcript.css';
        import '../../apps/web/src/mobile/thread-head-mobile.css';

        const cfg = window.__HARNESS__;
        const rootEl = document.getElementById('mount');
        const transcriptEl = document.getElementById('transcript-flow');
        createRoot(transcriptEl).render(
          createElement(MessageFlow, {
            sessionId: 'coord-session',
            messages: cfg.messages,
            onPreviewSession: (id) => {
              window.__PREVIEWED__.push(id);
            },
            onOpenMention: (m) => {
              window.__MENTIONED__.push(m.sessionId);
            },
          }),
        );
        rootEl.dataset.ready = 'true';
      `,
    },
    alias: {
      '@ai-pier/react/styles.css': resolve('packages/react/src/flow.css'),
      '@ai-pier/react': resolve('packages/react/src/index.ts'),
    },
    jsx: 'automatic',
    bundle: true,
    minify: false,
    write: false,
    outdir: 'dist/sys-env-harness',
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });
  return {
    css: result.outputFiles.find((f) => f.path.endsWith('.css'))!.text,
    js: result.outputFiles.find((f) => f.path.endsWith('.js'))!.text,
  };
}

async function mountPage(
  page: Page,
  assets: { css: string; js: string },
  opts: {
    theme: 'light' | 'dark';
    lang?: string;
    messages: Array<{ id: string; role: 'user' | 'assistant'; text: string; at: string }>;
    withMobileFabs?: boolean;
  },
) {
  const fabsHtml = opts.withMobileFabs
    ? `
      <button type="button" class="outline-fab" data-testid="outline-fab">目录</button>
      <button type="button" class="jump-latest" data-testid="jump-latest">↓ 回到最新</button>
    `
    : '';
  await page.setContent(`<!doctype html>
<html lang="${opts.lang ?? 'zh-CN'}" data-theme="${opts.theme}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>${assets.css}</style>
  <style>
    html, body, #mount { height: 100%; margin: 0; padding: 0; }
    #mount { display: flex; flex-direction: column; background: var(--bg-canvas); }
    .transcript-shell { flex: 1; min-height: 0; position: relative; display: flex; flex-direction: column; }
  </style>
</head>
<body>
  <div id="mount" data-pier-theme="${opts.theme}">
    <div class="transcript-shell">
      <div class="transcript" id="scroller">
        <div class="reading" id="transcript-flow"></div>
      </div>
      ${fabsHtml}
    </div>
  </div>
</body>
</html>`);
  await page.evaluate((messages) => {
    (window as unknown as Record<string, unknown>).__PREVIEWED__ = [];
    (window as unknown as Record<string, unknown>).__MENTIONED__ = [];
    (window as unknown as Record<string, unknown>).__HARNESS__ = { messages };
  }, opts.messages);
  await page.addScriptTag({ content: assets.js });
  await page.locator('#mount[data-ready="true"]').waitFor();
}

test(
  'Chromium E2E: system envelopes render as compact collapsible cards across 1280/390 & light/dark and mobile expand has zero overlap with outline/jump-latest',
  { timeout: 120_000 },
  async (t) => {
    const assets = await buildHarness();
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const peerText = formatPeerMessageEnvelope('请确认接口变更', {
      fromSessionId: 'codex.0123456789abcdef01234567.peer01',
      fromTitle: '协议评审主控',
      replyMode: 'send-back',
    });

    const fixtureMessages = [
      {
        id: 'm-events',
        role: 'user' as const,
        text: SAMPLE_EVENTS_RAW,
        at: '2027-01-01T05:00:00Z',
      },
      { id: 'm-alert', role: 'user' as const, text: SAMPLE_ALERT_RAW, at: '2027-01-01T05:01:00Z' },
      {
        id: 'm-handover',
        role: 'user' as const,
        text: SAMPLE_HANDOVER_RAW,
        at: '2027-01-01T05:02:00Z',
      },
      {
        id: 'm-context',
        role: 'user' as const,
        text: SAMPLE_CONTEXT_RAW,
        at: '2027-01-01T05:03:00Z',
      },
      { id: 'm-peer', role: 'user' as const, text: peerText, at: '2027-01-01T05:04:00Z' },
      {
        id: 'm-prose',
        role: 'user' as const,
        text: '请排查 <pier-matter-events> 协议解析边界，普通消息不要被吞。',
        at: '2027-01-01T05:05:00Z',
      },
    ];

    const surfaceByTheme = new Map<'light' | 'dark', string>();

    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
      for (const theme of ['light', 'dark'] as const) {
        const context = await browser.newContext({ viewport, colorScheme: theme });
        const page = await context.newPage();
        await mountPage(page, assets, { theme, messages: fixtureMessages });

        // 1. Standalone <pier-matter-events requestId="..."> renders compact card, NO .flow-user-bubble
        const eventsArticle = page.locator('[data-message-id="m-events"]');
        const eventsCard = eventsArticle.getByTestId('system-envelope-card');
        await eventsCard.waitFor();
        assert.equal(await eventsArticle.locator('.flow-user-bubble').count(), 0);

        const collapsedText = (await eventsCard.innerText()).trim();
        assert.doesNotMatch(collapsedText, /<pier-matter-events/);
        assert.doesNotMatch(collapsedText, /req-e2e-9981/);
        assert.doesNotMatch(collapsedText, /del-e2e-uuid-001/);

        const cardBox = await eventsCard.boundingBox();
        assert.ok(cardBox, 'expected events card bounding box');
        const maxCollapsedHeight = viewport.width <= 390 ? 115 : 88;
        assert.ok(
          cardBox.height > 28 && cardBox.height <= maxCollapsedHeight,
          `collapsed card too tall (${cardBox.height}px) at ${viewport.width}x${viewport.height}`,
        );

        // Verify light vs dark surface separation and zero horizontal overflow
        const themeMetrics = await eventsCard.evaluate((el) => ({
          bg: getComputedStyle(el).backgroundColor,
          fg: getComputedStyle(el).color,
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        }));
        assert.ok(themeMetrics.overflow <= 1, `horizontal overflow: ${themeMetrics.overflow}`);
        const bgRgb = parseColor(themeMetrics.bg);
        const lum = relativeLuminance(bgRgb);
        if (theme === 'light') {
          assert.ok(lum > 0.7, `expected light card surface, got ${themeMetrics.bg} (lum=${lum})`);
        } else {
          assert.ok(lum < 0.2, `expected dark card surface, got ${themeMetrics.bg} (lum=${lum})`);
        }
        surfaceByTheme.set(theme, themeMetrics.bg);

        // 2. Expand card -> final report visible + click "查看原会话" triggers onPreviewSession
        await eventsCard.getByTestId('system-envelope-toggle').click();
        const expandedBody = eventsCard.getByTestId('system-envelope-body');
        await expandedBody.waitFor();
        assert.match(await expandedBody.innerText(), /新增统一协议解析器/);

        await expandedBody.getByTestId('system-envelope-open-session').first().click();
        const previewed = await page.evaluate(
          () => (window as unknown as { __PREVIEWED__: string[] }).__PREVIEWED__,
        );
        assert.deepEqual(previewed, ['codex.0123456789abcdef01234567.child01']);

        // 3. Secondary raw drawer reveals requestId & raw protocol XML
        const rawDrawer = eventsCard.getByTestId('system-envelope-raw-drawer');
        await rawDrawer.locator('summary').click();
        const rawText = await rawDrawer.innerText();
        assert.match(rawText, /req-e2e-9981/);
        assert.match(rawText, /<pier-matter-events requestId="req-e2e-9981">/);

        // 4. Alert, handover, context + task body, PeerBadge, and normal user prose all render properly
        assert.equal(
          await page
            .locator('[data-message-id="m-alert"] [data-testid="system-envelope-card"]')
            .getAttribute('data-tone'),
          'danger',
        );
        assert.equal(
          await page
            .locator('[data-message-id="m-handover"] [data-testid="system-envelope-card"]')
            .getAttribute('data-envelope-kind'),
          'handover',
        );
        const ctxArticle = page.locator('[data-message-id="m-context"]');
        assert.equal(await ctxArticle.getByTestId('system-envelope-card').count(), 1);
        assert.match(
          await ctxArticle.locator('.flow-user-bubble').innerText(),
          /请立即实现 SystemEnvelopeCard/,
        );
        assert.equal(
          await page.locator('[data-message-id="m-peer"] [data-testid="message-peer"]').count(),
          1,
        );
        assert.equal(
          await page
            .locator('[data-message-id="m-prose"] [data-testid="system-envelope-card"]')
            .count(),
          0,
        );
        assert.match(
          await page.locator('[data-message-id="m-prose"] .flow-user-bubble').innerText(),
          /<pier-matter-events>/,
        );

        await context.close();
      }
    }

    assert.notEqual(
      surfaceByTheme.get('light'),
      surfaceByTheme.get('dark'),
      'light and dark card surfaces must differ',
    );

    // 5. English locale verification
    const enContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const enPage = await enContext.newPage();
    await mountPage(enPage, assets, {
      theme: 'light',
      lang: 'en',
      messages: [fixtureMessages[0]!],
    });
    assert.match(await enPage.getByTestId('system-envelope-card').innerText(), /Task Updates · 2/);
    await enContext.close();

    // 6. Mobile 390x844: zero geometric overlap between long bubble "展开" and floating "目录" / "回到最新"
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: 'light',
    });
    const mobilePage = await mobileContext.newPage();
    const longParagraph = Array.from(
      { length: 28 },
      (_, idx) =>
        `第 ${idx + 1} 行：这是一段用于实测 390px 手机窄屏长消息折叠与展开按钮几何坐标的真实用户文本。`,
    ).join('\n');
    const mobileMessages = [
      {
        id: 'm-top',
        role: 'user' as const,
        text: '先查看整体任务列表。',
        at: '2027-01-01T05:00:00Z',
      },
      {
        id: 'm-a1',
        role: 'assistant' as const,
        text: '收到，准备开始检查。',
        at: '2027-01-01T05:00:10Z',
      },
      { id: 'm-long-1', role: 'user' as const, text: longParagraph, at: '2027-01-01T05:01:00Z' },
      {
        id: 'm-a2',
        role: 'assistant' as const,
        text: '已记录第一段长消息，继续处理。',
        at: '2027-01-01T05:01:10Z',
      },
      { id: 'm-long-2', role: 'user' as const, text: longParagraph, at: '2027-01-01T05:02:00Z' },
    ];
    await mountPage(mobilePage, assets, {
      theme: 'light',
      messages: mobileMessages,
      withMobileFabs: true,
    });

    const expandBtn = mobilePage.locator(
      '[data-message-id="m-long-2"] [data-testid="user-bubble-expand"]',
    );
    const outlineFab = mobilePage.getByTestId('outline-fab');
    const jumpLatest = mobilePage.getByTestId('jump-latest');
    await expandBtn.waitFor();
    await outlineFab.waitFor();
    await jumpLatest.waitFor();

    // Case A: scrolled all the way to bottom — verify zero overlap with both FABs
    await mobilePage.locator('#scroller').evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    const bottomRects = await mobilePage.evaluate(() => {
      const expand = document
        .querySelector('[data-message-id="m-long-2"] [data-testid="user-bubble-expand"]')!
        .getBoundingClientRect();
      const fab = document.querySelector('[data-testid="outline-fab"]')!.getBoundingClientRect();
      const jump = document.querySelector('[data-testid="jump-latest"]')!.getBoundingClientRect();
      return {
        expand: { left: expand.left, right: expand.right, top: expand.top, bottom: expand.bottom },
        fab: { left: fab.left, right: fab.right, top: fab.top, bottom: fab.bottom },
        jump: { left: jump.left, right: jump.right, top: jump.top, bottom: jump.bottom },
      };
    });
    assert.equal(
      rectsOverlap(bottomRects.expand, bottomRects.fab),
      false,
      `bottom expand overlaps outline-fab: ${JSON.stringify(bottomRects)}`,
    );
    assert.equal(
      rectsOverlap(bottomRects.expand, bottomRects.jump),
      false,
      `bottom expand overlaps jump-latest: ${JSON.stringify(bottomRects)}`,
    );

    // Case B: mid-scroll where expandBtn shares the exact same Y band as outline-fab & jump-latest
    await mobilePage.evaluate(() => {
      const scroller = document.getElementById('scroller')!;
      const btn = document.querySelector(
        '[data-message-id="m-long-2"] [data-testid="user-bubble-expand"]',
      )!;
      const fab = document.querySelector('[data-testid="outline-fab"]')!;
      const deltaY = btn.getBoundingClientRect().top - fab.getBoundingClientRect().top;
      scroller.scrollTop += deltaY;
    });
    const alignedRects = await mobilePage.evaluate(() => {
      const expand = document
        .querySelector('[data-message-id="m-long-2"] [data-testid="user-bubble-expand"]')!
        .getBoundingClientRect();
      const fab = document.querySelector('[data-testid="outline-fab"]')!.getBoundingClientRect();
      const jump = document.querySelector('[data-testid="jump-latest"]')!.getBoundingClientRect();
      return {
        expand: { left: expand.left, right: expand.right, top: expand.top, bottom: expand.bottom },
        fab: { left: fab.left, right: fab.right, top: fab.top, bottom: fab.bottom },
        jump: { left: jump.left, right: jump.right, top: jump.top, bottom: jump.bottom },
      };
    });
    assert.equal(
      rectsOverlap(alignedRects.expand, alignedRects.fab),
      false,
      `mid-scroll expand overlaps outline-fab: ${JSON.stringify(alignedRects)}`,
    );
    assert.equal(
      rectsOverlap(alignedRects.expand, alignedRects.jump),
      false,
      `mid-scroll expand overlaps jump-latest: ${JSON.stringify(alignedRects)}`,
    );
    assert.ok(
      alignedRects.expand.right <= alignedRects.jump.left - 8,
      `expand button must stay cleanly left of jump-latest: ${JSON.stringify(alignedRects)}`,
    );

    // Real pointer tap on "展开" (without force) must succeed and unfold the bubble
    await expandBtn.click();
    assert.equal(await expandBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(
      await mobilePage
        .locator('[data-message-id="m-long-2"] .flow-user-words[data-folded]')
        .count(),
      0,
    );

    await mobileContext.close();
  },
);

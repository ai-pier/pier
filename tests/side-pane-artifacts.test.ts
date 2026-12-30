import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { context } from 'esbuild';
import { chromium } from 'playwright';
import { createPierHub } from '../packages/hub/src/index.ts';
import {
  formatMentionEnvelope,
  type Adapter,
  type NativeSession,
  type PendingQuestion,
} from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import {
  classifyFileLinkIcon,
  formatFileLinkLabel,
  parseFileLink,
} from '../packages/react/src/flow/file-link.ts';

const tinyPngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC';

test('parseFileLink parses POSIX, Windows, URI-encoded paths and line anchors safely', () => {
  assert.deepEqual(parseFileLink('file:///tmp/project/plan.md#L10-L20'), {
    path: '/tmp/project/plan.md',
    name: 'plan.md',
    startLine: 10,
    endLine: 20,
    rawHref: 'file:///tmp/project/plan.md#L10-L20',
  });
  assert.deepEqual(parseFileLink('file:///tmp/project/app.ts#L7'), {
    path: '/tmp/project/app.ts',
    name: 'app.ts',
    startLine: 7,
    rawHref: 'file:///tmp/project/app.ts#L7',
  });
  assert.deepEqual(parseFileLink('file:///tmp/project/app.ts#L20-12'), {
    path: '/tmp/project/app.ts',
    name: 'app.ts',
    startLine: 12,
    endLine: 20,
    rawHref: 'file:///tmp/project/app.ts#L20-12',
  });
  assert.deepEqual(
    parseFileLink('file://localhost/tmp/my%20docs/%E8%AE%BE%E8%AE%A1%E7%A8%BF.html'),
    {
      path: '/tmp/my docs/设计稿.html',
      name: '设计稿.html',
      rawHref: 'file://localhost/tmp/my%20docs/%E8%AE%BE%E8%AE%A1%E7%A8%BF.html',
    },
  );
  assert.deepEqual(parseFileLink('file:///C:/Users/dev/demo/index.tsx#L3-L8'), {
    path: 'C:/Users/dev/demo/index.tsx',
    name: 'index.tsx',
    startLine: 3,
    endLine: 8,
    rawHref: 'file:///C:/Users/dev/demo/index.tsx#L3-L8',
  });
  assert.deepEqual(parseFileLink('file:///C%3A/Users/dev/my%20file.md'), {
    path: 'C:/Users/dev/my file.md',
    name: 'my file.md',
    rawHref: 'file:///C%3A/Users/dev/my%20file.md',
  });

  // Formatting & icon classification
  assert.equal(
    formatFileLinkLabel({ name: 'plan.md', startLine: 10, endLine: 20 }),
    'plan.md:10-20',
  );
  assert.equal(formatFileLinkLabel({ name: 'plan.md', startLine: 10, endLine: 10 }), 'plan.md:10');
  assert.equal(formatFileLinkLabel({ name: 'plan.md' }), 'plan.md');
  assert.equal(classifyFileLinkIcon('demo.html'), 'html');
  assert.equal(classifyFileLinkIcon('server.ts'), 'code');
  assert.equal(classifyFileLinkIcon('plan.md'), 'markdown');
  assert.equal(classifyFileLinkIcon('shot.png'), 'image');
  assert.equal(classifyFileLinkIcon('archive.dat'), 'file');

  // Security rejections
  assert.equal(parseFileLink('https://example.com/plan.md'), undefined);
  assert.equal(parseFileLink('javascript:alert(1)'), undefined);
  assert.equal(parseFileLink('file://evil.example.com/etc/passwd'), undefined);
  assert.equal(parseFileLink('file:///'), undefined);
  assert.equal(parseFileLink('file:///C:/'), undefined);
  assert.equal(parseFileLink('file:///tmp/bad%00.txt'), undefined);
  assert.equal(parseFileLink('file:///tmp/%E0%A4%A'), undefined);
});

test(
  'PierSidePane E2E: file:// chips, sandboxed HTML preview + source toggle, Markdown, code line highlight, image, 403 error, keepMounted plugin tab, resize, mobile drawer & QuestionCard shortcut isolation',
  { timeout: 90_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-sidepane-e2e-'));
    const stateDir = join(workDir, 'state');
    const filesDir = join(workDir, 'files');
    const pluginEntry = join(workDir, 'sidepane-plugin.mjs');
    t.after(() => rm(workDir, { recursive: true, force: true }));

    // Create real artifact files
    await writeFile(
      pluginEntry,
      `
export function register(host) {
  return host.registerSidePaneTab({
    id: 'live-notes',
    title: 'Live Notes',
    icon: 'terminal',
    order: 10,
    keepMounted: true,
    isVisible(ctx) {
      return Boolean(ctx.sessionId);
    },
    mount(container, ctx) {
      const wrap = document.createElement('div');
      wrap.style.padding = '14px';
      wrap.style.display = 'flex';
      wrap.style.flexDirection = 'column';
      wrap.style.gap = '10px';
      const meta = document.createElement('div');
      meta.dataset.testid = 'plugin-tab-meta';
      meta.textContent = [ctx.sessionId, ctx.theme, ctx.locale, ctx.cwd].join(' | ');
      const input = document.createElement('input');
      input.type = 'text';
      input.dataset.testid = 'plugin-keepmounted-input';
      input.placeholder = 'Type stateful note';
      wrap.append(meta, input);
      container.replaceChildren(wrap);
      return {
        update(next) {
          meta.textContent = [next.sessionId, next.theme, next.locale, next.cwd].join(' | ');
        },
        dispose() {
          container.replaceChildren();
        },
      };
    },
  });
}
`,
    );

    const { mkdir } = await import('node:fs/promises');
    await mkdir(filesDir, { recursive: true });
    const htmlFile = join(filesDir, 'prototype.html');
    const mdFile = join(filesDir, 'design-plan.md');
    const tsFile = join(filesDir, 'server.ts');
    const pngFile = join(filesDir, 'chart.png');
    const envFile = join(filesDir, '.env');

    await writeFile(
      htmlFile,
      `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Prototype</title></head>
<body style="font-family:sans-serif;padding:16px">
  <h1>Interactive Prototype</h1>
  <p id="origin-check">pending</p>
  <button id="inc" type="button">Clicks: 0</button>
  <script>
    let count = 0;
    document.getElementById('inc').addEventListener('click', () => {
      count += 1;
      document.getElementById('inc').textContent = 'Clicks: ' + count;
    });
    try {
      void window.parent.document.title;
      document.getElementById('origin-check').textContent = 'UNSAFE_SAME_ORIGIN';
    } catch {
      document.getElementById('origin-check').textContent = 'ISOLATED_SANDBOX';
    }
  </script>
</body>
</html>`,
    );
    await writeFile(
      mdFile,
      `# Architecture Plan\n\n| Module | Status |\n| --- | --- |\n| SidePane | Ready |\n\nInspect [server.ts](${pathToFileURL(tsFile).href}#L3-L5) for details.\n`,
    );
    await writeFile(
      tsFile,
      [
        'export interface RouteConfig {',
        '  host: string;',
        '  port: number;',
        '  secure: boolean;',
        '  timeoutMs: number;',
        '}',
        '',
        'export function startServer(cfg: RouteConfig) {',
        '  return `${cfg.host}:${cfg.port}`;',
        '}',
      ].join('\n'),
    );
    await writeFile(pngFile, Buffer.from(tinyPngBase64, 'base64'));
    await writeFile(envFile, 'SECRET_TOKEN=super-secret-value\n');

    const now = Date.now();
    const mainSession: NativeSession = {
      nativeId: 'main-1',
      cwd: filesDir,
      title: '产物预览主会话',
      updatedAt: new Date(now).toISOString(),
      activity: { state: 'waiting-input' },
    };
    const peerSession: NativeSession = {
      nativeId: 'peer-2',
      cwd: filesDir,
      title: '后端接口联调',
      updatedAt: new Date(now - 60_000).toISOString(),
      activity: { state: 'waiting-input' },
    };

    const mainQuestion: PendingQuestion = {
      key: 'q-main',
      turnId: 't-main',
      blocking: false,
      skip: 'local',
      questions: [
        {
          id: 'main-choice',
          title: '主会话确认方案',
          allowCustom: false,
          options: [
            { label: '主选项A', value: 'main-a' },
            { label: '主选项B', value: 'main-b' },
          ],
        },
      ],
    };
    const peerQuestion: PendingQuestion = {
      key: 'q-peer',
      turnId: 't-peer',
      blocking: false,
      skip: 'local',
      questions: [
        {
          id: 'peer-choice',
          title: '旁路会话确认方案',
          allowCustom: false,
          options: [
            { label: '旁路选项1', value: 'peer-1' },
            { label: '旁路选项2', value: 'peer-2' },
          ],
        },
      ],
    };

    let resolvedPeerId = 'codex.fixture.peer-2';

    const assistantArtifactsText = [
      '产物已生成完毕，点击以下文件芯片即可在右侧工作台查看：',
      `- 原型：[prototype.html](${pathToFileURL(htmlFile).href})`,
      `- 方案：[design-plan.md](${pathToFileURL(mdFile).href})`,
      `- 核心代码：[server.ts](${pathToFileURL(tsFile).href}#L3-L5)`,
      `- 截图：[chart.png](${pathToFileURL(pngFile).href})`,
      `- 敏感配置（预期拦截）：[.env](${pathToFileURL(envFile).href})`,
      '- 对比反引号行内代码：`npm run build`',
    ].join('\n');

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [mainSession, peerSession];
      },
      async lookup(id) {
        return id === peerSession.nativeId ? peerSession : mainSession;
      },
      async read(id) {
        if (id === peerSession.nativeId) {
          return {
            session: peerSession,
            access: { mode: 'reply' },
            messages: [
              { id: 'p-1', turnId: 't-peer', role: 'user', text: '核对旁路接口契约' },
              {
                id: 'p-2',
                turnId: 't-peer',
                role: 'assistant',
                text: '旁路结论：JSON 契约与状态码 403/413/501 已对齐。',
              },
            ],
            pendingQuestions: [peerQuestion],
          };
        }
        const userPromptWithMention = formatMentionEnvelope(
          '请结合 @后端接口联调 输出本次交付产物并附带行内代码 `const ok = true`',
          [
            {
              sessionId: resolvedPeerId,
              title: peerSession.title,
              agent: 'codex',
              hasSummary: false,
            },
          ],
        );
        return {
          session: mainSession,
          access: { mode: 'reply' },
          messages: [
            { id: 'm-1', turnId: 't-main', role: 'user', text: userPromptWithMention },
            { id: 'm-2', turnId: 't-main', role: 'assistant', text: assistantArtifactsText },
          ],
          pendingQuestions: [mainQuestion],
        };
      },
      async send() {
        return { nativeId: mainSession.nativeId };
      },
    };

    const testPlugin: PierPlugin = {
      protocolVersion: 1,
      id: 'sidepane-demo',
      name: 'SidePane Demo',
      web: { entryFile: pluginEntry },
    };

    const hub = await createPierHub({
      stateDir,
      plugins: [testPlugin],
      bindings: [{ source: 'fixture', adapter }],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => hub.close());

    const listed = await hub.service.list();
    const mainSessionId = listed.sessions.find((s) => s.nativeId === mainSession.nativeId)!.id;
    resolvedPeerId = listed.sessions.find((s) => s.nativeId === peerSession.nativeId)!.id;

    const baseUrl = await hub.listen();
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto(baseUrl + '/#token=' + encodeURIComponent(hub.masterToken));
    await page.getByTestId('session-row').filter({ hasText: '产物预览主会话' }).click();
    await page.getByTestId('thread-title').getByText('产物预览主会话').waitFor();

    // 1. Verify inline file:// chips show basenames only (hide file:// and directory) and line suffix
    const chips = page.getByTestId('file-link-chip');
    await chips.filter({ hasText: 'prototype.html' }).waitFor();
    assert.equal(await chips.count(), 5);
    await chips.filter({ hasText: 'design-plan.md' }).waitFor();
    await chips.filter({ hasText: 'server.ts:3-5' }).waitFor();
    await chips.filter({ hasText: 'chart.png' }).waitFor();
    await chips.filter({ hasText: '.env' }).waitFor();
    const transcriptText = await page.getByTestId('transcript').innerText();
    assert.equal(transcriptText.includes('file://'), false);
    assert.equal(transcriptText.includes(filesDir), false);

    // 2. Click HTML chip -> Docked Split-Pane + sandboxed iframe (NO allow-same-origin!) + source toggle
    await chips.filter({ hasText: 'prototype.html' }).click();
    const sidePane = page.getByTestId('pier-side-pane');
    await sidePane.waitFor();
    assert.equal(await sidePane.getAttribute('data-mode'), 'docked');

    // Verify Composer remains visible and unobstructed alongside docked side pane
    const composerBox = await page.getByTestId('reply-input').boundingBox();
    const paneBox = await sidePane.boundingBox();
    assert.ok(composerBox && paneBox);
    assert.ok(composerBox.width >= 260, 'center thread composer stays comfortably readable');
    assert.ok(
      composerBox.x + composerBox.width <= paneBox.x + 2,
      'side pane does not cover composer',
    );
    assert.ok(paneBox.width >= 340, 'side pane meets minimum desktop width');

    const iframe = sidePane.getByTestId('artifact-html-iframe');
    await iframe.waitFor();
    const sandboxAttr = (await iframe.getAttribute('sandbox')) ?? '';
    assert.equal(sandboxAttr.includes('allow-scripts'), true);
    assert.equal(sandboxAttr.includes('allow-same-origin'), false, 'MUST NOT allow-same-origin');

    const frame = sidePane.frameLocator('[data-testid="artifact-html-iframe"]');
    await frame.locator('#origin-check').getByText('ISOLATED_SANDBOX').waitFor();
    await frame.locator('#inc').click();
    await frame.locator('#inc').getByText('Clicks: 1').waitFor();

    // Switch HTML preview -> Source -> Preview
    await sidePane.getByTestId('artifact-mode-source').click();
    await sidePane.getByTestId('artifact-code-view').getByText('Interactive Prototype').waitFor();
    await sidePane.getByTestId('artifact-mode-preview').click();
    await sidePane.getByTestId('artifact-html-iframe').waitFor();

    // 3. Open Markdown artifact & toggle source
    await chips.filter({ hasText: 'design-plan.md' }).click();
    await sidePane
      .getByTestId('artifact-markdown-preview')
      .getByRole('heading', { name: 'Architecture Plan' })
      .waitFor();
    await sidePane
      .getByTestId('artifact-markdown-preview')
      .getByRole('table')
      .getByText('SidePane')
      .waitFor();
    await sidePane.getByTestId('artifact-mode-source').click();
    await sidePane.getByTestId('artifact-code-view').getByText('# Architecture Plan').waitFor();

    // 4. Open Code artifact with #L3-L5 range highlight
    await chips.filter({ hasText: 'server.ts:3-5' }).click();
    const codeView = sidePane.getByTestId('artifact-code-view');
    await codeView.waitFor();
    assert.equal(await codeView.locator('[data-line="2"]').getAttribute('data-highlighted'), null);
    assert.equal(
      await codeView.locator('[data-line="3"]').getAttribute('data-highlighted'),
      'true',
    );
    assert.equal(
      await codeView.locator('[data-line="4"]').getAttribute('data-highlighted'),
      'true',
    );
    assert.equal(
      await codeView.locator('[data-line="5"]').getAttribute('data-highlighted'),
      'true',
    );
    assert.equal(await codeView.locator('[data-line="6"]').getAttribute('data-highlighted'), null);

    // 5. Open Raster Image artifact via ImageViewport
    await chips.filter({ hasText: 'chart.png' }).click();
    const imgStage = sidePane.getByTestId('artifact-image-preview');
    await imgStage.waitFor();
    await imgStage.getByRole('img', { name: 'chart.png' }).waitFor();

    // 6. Open sensitive .env -> clear 403 artifact_forbidden error state
    await chips.filter({ hasText: '.env' }).click();
    const errBox = sidePane.getByTestId('artifact-error');
    await errBox.waitFor();
    assert.equal(await errBox.getAttribute('data-error-status'), '403');
    assert.equal(await errBox.getAttribute('data-error-code'), 'artifact_forbidden');
    await errBox.getByText('已拦截敏感文件').waitFor();

    // 7. Open workbench.sidePane plugin tab with keepMounted: true and verify state survives tab switches
    const pluginTrigger = page.getByTestId('plugin-sidepane-trigger');
    await pluginTrigger.getByText('Live Notes').waitFor();
    await pluginTrigger.click();
    const pluginMeta = sidePane.getByTestId('plugin-tab-meta');
    await pluginMeta.waitFor();
    assert.ok(((await pluginMeta.textContent()) ?? '').includes(mainSessionId));
    const statefulInput = sidePane.getByTestId('plugin-keepmounted-input');
    await statefulInput.fill('preserved-terminal-state');

    // Switch away to prototype.html tab, verify plugin panel remains mounted & hidden, then switch back
    await sidePane
      .getByTestId('side-pane-tab')
      .filter({ hasText: 'prototype.html' })
      .getByRole('tab')
      .click();
    await sidePane.getByTestId('artifact-html-iframe').waitFor();
    const hiddenPluginPanel = sidePane.locator(
      '[data-testid="side-pane-panel"][data-keep-mounted="true"]',
    );
    assert.equal(await hiddenPluginPanel.count(), 1);
    assert.equal(await hiddenPluginPanel.isHidden(), true);

    await sidePane
      .getByTestId('side-pane-tab')
      .filter({ hasText: 'Live Notes' })
      .getByRole('tab')
      .click();
    assert.equal(await statefulInput.inputValue(), 'preserved-terminal-state');

    // 8. Drag-resize persistence in localStorage + Maximize toggle
    const resizer = sidePane.getByTestId('side-pane-resizer');
    const rBox = await resizer.boundingBox();
    assert.ok(rBox);
    const widthBefore = (await sidePane.boundingBox())!.width;
    await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + 80);
    await page.mouse.down();
    await page.mouse.move(rBox.x - 60, rBox.y + 80, { steps: 5 });
    await page.mouse.up();
    const widthAfter = (await sidePane.boundingBox())!.width;
    assert.ok(
      widthAfter > widthBefore + 30,
      `expected side pane to widen (${widthBefore} -> ${widthAfter})`,
    );
    const storedWidth = await page.evaluate(() => localStorage.getItem('ai-pier.side-pane-width'));
    assert.ok(storedWidth && Number(storedWidth) >= 340);

    await sidePane.getByTestId('side-pane-maximize').click();
    assert.equal(await sidePane.getAttribute('data-maximized'), 'true');
    await sidePane.getByTestId('side-pane-maximize').click();
    assert.equal(await sidePane.getAttribute('data-maximized'), null);

    // 9. Click @session mention chip -> peer comparison tab + QuestionCard keyboard shortcut isolation
    await page.getByTestId('message-mention').first().click();
    await sidePane.getByText('旁路结论：JSON 契约与状态码 403/413/501 已对齐。').waitFor();

    const mainCard = page.locator('main[aria-label="当前会话"] [data-testid="question-card"]');
    const peerCard = sidePane.locator('[data-testid="question-card"]');
    await mainCard.waitFor();
    await peerCard.waitFor();

    // Focus main question card and press "1" -> ONLY main card selects option 1
    await mainCard.getByRole('button', { name: /主选项B/ }).focus();
    await page.keyboard.press('1');
    assert.equal(
      await mainCard.getByRole('button', { name: /主选项A/ }).getAttribute('aria-pressed'),
      'true',
    );
    assert.equal(
      await peerCard.getByRole('button', { name: /旁路选项1/ }).getAttribute('aria-pressed'),
      'false',
    );

    // Focus peer question card and press "2" -> ONLY peer card selects option 2
    await peerCard.getByRole('button', { name: /旁路选项1/ }).focus();
    await page.keyboard.press('2');
    assert.equal(
      await peerCard.getByRole('button', { name: /旁路选项2/ }).getAttribute('aria-pressed'),
      'true',
    );
    assert.equal(
      await mainCard.getByRole('button', { name: /主选项A/ }).getAttribute('aria-pressed'),
      'true',
    );

    // 10. Narrow / mobile viewport degrades automatically to slide-over drawer with chrome
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="pier-side-pane"]')?.getAttribute('data-mode') ===
        'drawer',
    );
    const chrome = sidePane.getByTestId('side-pane-drawer-chrome');
    await chrome.waitFor();
    assert.ok(await sidePane.getByTestId('side-pane-back').isVisible());
    const tabsTrigger = sidePane.getByTestId('side-pane-tabs-trigger');
    await tabsTrigger.waitFor();
    const tabTriggerBox = await tabsTrigger.boundingBox();
    assert.ok(tabTriggerBox && tabTriggerBox.height >= 44, 'drawer tab trigger meets 44px');

    // 10a. Current-tab actions fold into the ⋯ sheet (peer session tab owns an action node).
    const actionsTrigger = sidePane.getByTestId('side-pane-actions-trigger');
    await actionsTrigger.waitFor();
    assert.ok((await actionsTrigger.boundingBox())!.width >= 44);
    await actionsTrigger.click();
    const actionsSheet = page.getByTestId('side-pane-actions-sheet');
    await actionsSheet.waitFor({ state: 'visible' });
    assert.ok(await actionsSheet.getByTestId('side-pane-open-in-console').isVisible());
    await actionsSheet.getByTestId('pier-sheet-close').click();
    await actionsSheet.waitFor({ state: 'hidden' });

    // 10b. Two-step tab switch: tab-name trigger -> switcher sheet -> option.
    await tabsTrigger.click();
    const tabsSheet = page.getByTestId('side-pane-tabs-sheet');
    await tabsSheet.waitFor({ state: 'visible' });
    const tabOptions = tabsSheet.getByTestId('side-pane-tab-option');
    assert.ok((await tabOptions.count()) >= 3, 'drawer switcher lists every open tab');
    await tabOptions.filter({ hasText: 'design-plan.md' }).click();
    await tabsSheet.waitFor({ state: 'hidden' });
    assert.ok(
      (await tabsTrigger.locator('.pier-sp-drawer-tab-name').textContent())?.includes(
        'design-plan.md',
      ),
    );
    // Section 3 left this artifact in Source mode; the drawer folds its view
    // toggle into the actions sheet, so return to Preview before asserting.
    await sidePane.getByTestId('side-pane-actions-trigger').click();
    const planActionsSheet = page.getByTestId('side-pane-actions-sheet');
    await planActionsSheet.waitFor({ state: 'visible' });
    await planActionsSheet.getByTestId('artifact-mode-preview').click();
    await planActionsSheet.waitFor({ state: 'hidden' });
    await sidePane.getByRole('heading', { name: 'Architecture Plan' }).waitFor();

    // 10c. Two-step in-drawer tool launch: close Live Notes from the switcher,
    // then reopen it from the embedded 3-column tool grid in the same sheet.
    await tabsTrigger.click();
    await tabsSheet.waitFor({ state: 'visible' });
    const liveNotesClose = tabsSheet.locator(
      '[data-testid="side-pane-tab-option-close"][data-tab-id="plugin:sidepane-demo:live-notes"]',
    );
    await liveNotesClose.waitFor();
    await liveNotesClose.click();
    const launcherGrid = tabsSheet.getByTestId('plugin-sidepane-tools-grid');
    await launcherGrid.waitFor({ state: 'visible' });
    await launcherGrid
      .getByTestId('plugin-sidepane-trigger')
      .filter({ hasText: 'Live Notes' })
      .click();
    await tabsSheet.waitFor({ state: 'hidden' });
    const restoredMeta = sidePane.getByTestId('plugin-tab-meta');
    await restoredMeta.waitFor();
    assert.ok((await restoredMeta.textContent())?.includes(mainSessionId));

    // Back steps to the previous visited tab; Close dismisses the whole drawer.
    await sidePane.getByTestId('side-pane-back').click();
    await sidePane.getByRole('heading', { name: 'Architecture Plan' }).waitFor();
    await sidePane.getByTestId('side-pane-close').click();
    await sidePane.waitFor({ state: 'detached' });

    assert.deepEqual(errors, []);
  },
);

test(
  'Vue SDK forwards onOpenFile on MessageFlow and exports PierSidePane & PierArtifactPreview',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const directory = await mkdtemp(join(tmpdir(), 'pier-vue-sidepane-'));
    t.after(() => rm(directory, { recursive: true, force: true }));

    const vueFixtureDir = dirname(
      fileURLToPath(new URL('../packages/vue/test/fixtures/Host.vue', import.meta.url)),
    );
    const require = createRequire(join(vueFixtureDir, 'Host.vue'));
    const { parse, compileScript } = require('vue/compiler-sfc');

    const sfcPath = join(directory, 'App.vue');
    await writeFile(
      sfcPath,
      `<script setup lang="ts">
import { ref } from 'vue';
import {
  MessageFlow,
  PierSidePane,
  PierArtifactPreview,
  type FileLinkRef,
  type PierSidePaneTabItem,
} from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';

const messages = [
  { id: 'u1', turnId: 't1', role: 'user' as const, text: 'Inspect files' },
  {
    id: 'a1',
    turnId: 't1',
    role: 'assistant' as const,
    text: 'See [report.md](file:///workspace/report.md#L2-L4) and [demo.html](file:///workspace/demo.html).',
  },
];

const opened = ref<FileLinkRef | null>(null);
const tabs = ref<PierSidePaneTabItem[]>([]);
const activeTabId = ref('');

const artifactClient = {
  async readArtifact(_sessionId: string, filePath: string) {
    if (filePath.endsWith('.html')) {
      return {
        path: filePath,
        name: 'demo.html',
        kind: 'html' as const,
        mimeType: 'text/html',
        language: 'html',
        size: 32,
        content: '<h1>Vue HTML Preview</h1>',
      };
    }
    return {
      path: filePath,
      name: 'report.md',
      kind: 'markdown' as const,
      mimeType: 'text/markdown',
      language: 'markdown',
      size: 28,
      content: '## Vue Report\\n\\nAll good.',
    };
  },
};

function handleOpenFile(ref: FileLinkRef) {
  opened.value = ref;
  const id = 'art:' + ref.path;
  if (!tabs.value.some((item) => item.id === id)) {
    tabs.value = [
      ...tabs.value,
      { id, title: ref.name, subtitle: ref.path, icon: ref.name.endsWith('.html') ? 'html' : 'markdown' },
    ];
  }
  activeTabId.value = id;
}

function closePane() {
  tabs.value = [];
  activeTabId.value = '';
}
</script>
<template>
  <div style="display:flex;height:100vh">
    <div style="flex:1;min-width:0;padding:16px">
      <div data-testid="vue-opened">{{ opened ? opened.name + ':' + (opened.startLine ?? '') + '-' + (opened.endLine ?? '') : '' }}</div>
      <MessageFlow sessionId="vue-s1" :messages="messages" :onOpenFile="handleOpenFile" />
      <div data-testid="readonly-flow">
        <MessageFlow sessionId="vue-s2" :messages="messages" />
      </div>
    </div>
    <PierSidePane
      :open="tabs.length > 0"
      :tabs="tabs"
      :activeTabId="activeTabId"
      :onSelectTab="(id: string) => (activeTabId = id)"
      :onClose="closePane"
      locale="en"
    >
      <template #tab="{ tab }">
        <PierArtifactPreview
          :client="artifactClient"
          sessionId="vue-s1"
          :path="tab.subtitle || tab.title"
          locale="en"
        />
      </template>
    </PierSidePane>
  </div>
</template>
`,
    );

    await writeFile(
      join(directory, 'index.html'),
      '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/app.css"></head><body style="margin:0"><div id="app"></div><script type="module" src="/app.js"></script></body></html>',
    );

    const build = await context({
      stdin: {
        contents: `import { createApp } from 'vue'; import App from './App.vue'; createApp(App).mount('#app');`,
        resolveDir: directory,
      },
      outfile: join(directory, 'app.js'),
      bundle: true,
      format: 'esm',
      jsx: 'automatic',
      nodePaths: [resolve('packages/vue/node_modules'), resolve('node_modules')],
      alias: {
        '@ai-pier/vue/styles.css': resolve('packages/vue/styles.css'),
        '@ai-pier/vue': resolve('packages/vue/src/index.ts'),
      },
      define: {
        'process.env.NODE_ENV': '"production"',
        __VUE_OPTIONS_API__: 'true',
        __VUE_PROD_DEVTOOLS__: 'false',
        __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
      },
      plugins: [
        {
          name: 'vue-sfc',
          setup(builder) {
            builder.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
              const { descriptor, errors } = parse(
                await (await import('node:fs/promises')).readFile(path, 'utf8'),
                {
                  filename: path,
                },
              );
              assert.deepEqual(errors, []);
              const script = compileScript(descriptor, { id: 'app', inlineTemplate: true });
              return { contents: script.content, loader: 'ts', resolveDir: dirname(path) };
            });
          },
        },
      ],
    });
    t.after(() => build.dispose());

    const { port } = await build.serve({ host: '127.0.0.1', port: 0, servedir: directory });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1200, height: 760 } });
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto(`http://127.0.0.1:${port}`);
    // Read-only flow without onOpenFile renders 0 interactive file chips and throws no errors
    assert.equal(await page.getByTestId('readonly-flow').getByTestId('file-link-chip').count(), 0);

    // Interactive flow emits FileLinkRef with startLine/endLine and opens Vue PierSidePane + PierArtifactPreview
    await page.getByTestId('file-link-chip').filter({ hasText: 'report.md:2-4' }).click();
    assert.equal(await page.getByTestId('vue-opened').textContent(), 'report.md:2-4');
    await page.getByTestId('pier-side-pane').getByRole('heading', { name: 'Vue Report' }).waitFor();

    await page.getByTestId('file-link-chip').filter({ hasText: 'demo.html' }).click();
    const iframe = page.getByTestId('pier-side-pane').getByTestId('artifact-html-iframe');
    await iframe.waitFor();
    assert.equal((await iframe.getAttribute('sandbox'))?.includes('allow-same-origin'), false);
    await page
      .getByTestId('pier-side-pane')
      .frameLocator('[data-testid="artifact-html-iframe"]')
      .getByRole('heading', { name: 'Vue HTML Preview' })
      .waitFor();

    assert.deepEqual(errors, []);
  },
);

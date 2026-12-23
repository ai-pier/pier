import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PierService } from '../packages/core/src/service.ts';
import { editorRawValue } from './fixtures/editor.ts';

test(
  'public v0.16 showcase renders @context, workbench tools (with Git watchVisibility), Matters decision card, multi-reply timeline, plugins, Cron, Usage, and gateways without contacting private APIs',
  { timeout: 90_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'pier-examples-'));
    const unexpected = async (): Promise<never> => {
      throw new Error('Unexpected private operation');
    };
    const server = buildServer({
      journal: new SendJournal(directory),
      service: new PierService(
        [
          {
            source: 'example-test',
            adapter: {
              agent: 'codex',
              list: async () => [],
              lookup: unexpected,
              read: unexpected,
              send: unexpected,
            },
          },
        ],
        () => false,
      ),
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    t.after(async () => {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    });
    const address = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const entry = await browser.newPage();
    await entry.goto(address);
    const examplesPath = await entry
      .getByRole('link', { name: '查看功能示例' })
      .getAttribute('href');
    assert.equal(examplesPath, '/examples/');
    await entry.close();

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.clock.install();
    page.setDefaultTimeout(9000);
    const requests: string[] = [];
    const errors: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(request.url());
    });
    page.on('pageerror', (error) => errors.push(error.message));

    // 1. Default landing: compact single-line topbar <= 56px & Dual-Matter v3 default thread
    await page.goto(new URL(examplesPath, address).href);
    const card01 = page.getByTestId('showcase-card-context');
    await card01.getByText('双事项多线协同').waitFor();
    assert.equal(await card01.getAttribute('aria-current'), 'page');
    const stripHeight = await page.evaluate(() =>
      Math.round(
        document.querySelector('[data-testid="showcase-strip"]')?.getBoundingClientRect().height ??
          999,
      ),
    );
    assert.ok(stripHeight <= 56, `Desktop showcase topbar ${stripHeight}px exceeds 56px`);
    await page.getByTestId('thread-title').getByText('前端体验与接口收尾').waitFor();
    await page.getByTestId('showcase-matter-group-matter_a').waitFor();
    await page.getByTestId('showcase-matter-group-matter_b').waitFor();

    const nav = page.getByRole('navigation', { name: '主导航' });
    assert.equal(await nav.getByRole('tab', { name: /协作网|Mesh/ }).count(), 0);
    assert.equal(await nav.getByRole('button', { name: /开放底座|Open Substrate/ }).count(), 0);
    assert.equal(await page.getByRole('button', { name: /在协作网中查看/ }).count(), 0);
    await nav.getByRole('tab', { name: '会话工作台' }).waitFor();
    await nav.getByRole('tab', { name: '插件管理' }).waitFor();
    await nav.getByRole('tab', { name: /定时任务/ }).waitFor();
    assert.equal(await nav.getByTestId('command-palette-trigger').count(), 0);
    await page.getByTestId('command-palette-trigger').waitFor();
    await nav.getByTestId('nav-providers-btn').waitFor();
    await nav.getByTestId('nav-more-views-trigger').waitFor();
    assert.equal(await page.getByRole('link', { name: '进入真实会话' }).getAttribute('href'), '/');

    // 2. Top-bar "工具 ⌄" side workbench: Files, Git, Terminal, Preview (element -> draft), Screen
    const toolsBtn = page.getByTestId('plugin-sidepane-tools-trigger');
    await toolsBtn.click();
    const toolsMenu = page.getByTestId('plugin-sidepane-tools-menu');
    await toolsMenu.waitFor();
    await toolsMenu.getByRole('menuitem', { name: '文件' }).waitFor();
    await toolsMenu.getByRole('menuitem', { name: 'Git' }).waitFor();
    await toolsMenu.getByRole('menuitem', { name: '终端' }).waitFor();
    await toolsMenu.getByRole('menuitem', { name: '预览' }).waitFor();
    await toolsMenu.getByRole('menuitem', { name: '屏幕' }).waitFor();

    await toolsMenu.getByRole('menuitem', { name: '文件' }).click();
    await page.getByTestId('showcase-pane-files').waitFor();

    await toolsBtn.click();
    await page
      .getByTestId('plugin-sidepane-tools-menu')
      .getByRole('menuitem', { name: 'Git' })
      .click();
    await page.getByTestId('showcase-pane-git').getByText('feat/streaming-flush').waitFor();

    await toolsBtn.click();
    await page
      .getByTestId('plugin-sidepane-tools-menu')
      .getByRole('menuitem', { name: '终端' })
      .click();
    await page.getByTestId('showcase-pane-terminal').waitFor();

    await toolsBtn.click();
    await page
      .getByTestId('plugin-sidepane-tools-menu')
      .getByRole('menuitem', { name: '预览' })
      .click();
    const previewPane = page.getByTestId('showcase-pane-preview');
    await previewPane.getByTestId('preview-el-cta').click();
    await previewPane.getByTestId('preview-draft-sent').waitFor();
    const replyInput = page.getByTestId('reply-input');
    assert.match(await editorRawValue(replyInput), /checkout-submit/);
    await replyInput.fill('');

    await toolsBtn.click();
    await page
      .getByTestId('plugin-sidepane-tools-menu')
      .getByRole('menuitem', { name: '屏幕' })
      .click();
    await page.getByTestId('showcase-pane-screen').waitFor();
    await page.getByTestId('side-pane-close').click();

    // 3. Cross-device @mention chip slide-over preview + rich native thread features
    const chip = page.getByTestId('message-mention').first();
    await chip.getByText('@排查发布页首屏加载与接口延迟').waitFor();
    await chip.click();
    const sidePane = page.getByTestId('pier-side-pane');
    await sidePane.getByText('stream-writer.ts', { exact: false }).waitFor();
    await sidePane.getByTestId('side-pane-close').click();
    await sidePane.waitFor({ state: 'detached' });

    await replyInput.click();
    await replyInput.pressSequentially('@');
    const popover = page.getByTestId('mention-popover');
    await popover.waitFor();
    await popover.getByText('Linux 开发机').first().waitFor();
    await page.keyboard.press('Escape');
    await replyInput.fill('');

    await page.getByRole('table').getByText('发布会方案与竞品纪要', { exact: true }).waitFor();
    await page.getByRole('button', { name: '已工作 13s' }).click();
    await page.getByText('已读取开发机定位的流式缓冲根因', { exact: false }).waitFor();
    await page.getByRole('button', { name: '查看 发布跨端协同进度与体验对比' }).click();
    await page
      .getByRole('dialog', { name: '图片预览' })
      .getByRole('img', { name: '发布跨端协同进度与体验对比' })
      .waitFor();
    await page.keyboard.press('Escape');
    await page
      .getByText('星海网关 v2.0 验收清单 · 交互看板', { exact: true })
      .scrollIntoViewIfNeeded();
    const frame = page.frameLocator('iframe[title="星海网关 v2.0 验收清单 · 交互看板"]');
    await frame.getByRole('button', { name: '对比优化前状态' }).click();
    await frame.getByText('优化前 · 需等待整包加载', { exact: true }).waitFor();

    // ETag cache & disconnect/resync verification
    await page.getByText('演示数据 · 连接与缓存', { exact: true }).click();
    await page.getByRole('button', { name: '读最近 2 轮' }).click();
    await page.getByText(/取到最近 \d+ 轮。/).waitFor();
    await page.getByRole('button', { name: '读最近 2 轮' }).click();
    await page.getByText('版本未变，已复用缓存。').waitFor();

    await page.getByRole('button', { name: '跨设备接力核对收尾' }).click();
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await page.getByRole('button', { name: /中断/ }).waitFor();
    await page.getByRole('button', { name: '断开事件' }).click();
    await page.getByRole('button', { name: '重连并补读' }).waitFor();
    await page.clock.fastForward(3000);
    const summary = page.getByText('已承接开发机定位上下文并完成星海网关 v2.0 收尾', {
      exact: false,
    });
    assert.equal(await summary.count(), 0);
    await page.getByRole('button', { name: '重连并补读' }).click();
    await summary.waitFor();

    // 4. Document workspace session in Matter B: Git tool silently hides in "工具 ⌄"
    const sidebar = page.getByRole('complementary', { name: '会话列表' });
    await sidebar.getByTestId('sc-matter-mem-toggle-matter_b').click();
    await sidebar.getByTestId('sc-matter-mem-drawer-matter_b').getByText('纯对外脱敏').waitFor();
    await sidebar.getByTestId('sc-matter-mem-toggle-matter_b').click();
    await sidebar.getByTestId('session-row').filter({ hasText: '发布会方案与竞品纪要' }).click();
    await page.getByTestId('thread-title').getByText('发布会方案与竞品纪要').waitFor();
    await toolsBtn.click();
    const nonGitMenu = page.getByTestId('plugin-sidepane-tools-menu');
    await nonGitMenu.getByRole('menuitem', { name: '文件' }).waitFor();
    assert.equal(await nonGitMenu.getByRole('menuitem', { name: 'Git' }).count(), 0);
    await page.keyboard.press('Escape');

    // 5. Card 02: Matter A Lead + A/B/C Decision Card + Live Memory Strip + Multi-segment timeline
    await page.getByTestId('showcase-card-matters').click();
    await page.locator('[data-testid="showcase-card-matters"][aria-current="page"]').waitFor();
    await page.getByText('阶段一 · 多线并行推进与省额护盘', { exact: false }).waitFor();
    await page.getByText('阶段二 · 交叉复核全绿', { exact: false }).waitFor();
    await page.getByTestId('showcase-live-strip-matter_a').waitFor();
    const decisionCard = page.getByTestId('showcase-decision-card');
    await decisionCard.getByTestId('decision-rationale-toggle').click();
    await decisionCard.getByTestId('decision-rationale-body').waitFor();
    await decisionCard.getByTestId('decision-option-A').click();
    await decisionCard.getByTestId('decision-resolved-banner').waitFor();
    await page.clock.fastForward(3000);

    // Write a live rule to Matter A and confirm Matter B memory stays clean
    await page.getByTestId('sc-live-rule-matter_a-concise_and_review').click();
    await page.getByTestId('sc-live-mem-new-matter_a').waitFor();
    await page.clock.fastForward(3000);
    await sidebar.getByTestId('sc-matter-mem-toggle-matter_b').click();
    assert.equal(
      await sidebar.getByTestId('sc-matter-mem-drawer-matter_b').getByText('NEW').count(),
      0,
    );
    await sidebar.getByTestId('sc-matter-mem-toggle-matter_b').click();

    // 6. Card 03 -> Dedicated Plugins page (10 official + pure CLI plugin badge), Cron, More -> Usage, Gateways
    await page.getByTestId('showcase-card-ecosystem').click();
    const pluginsMain = page.getByRole('main', { name: '插件管理' });
    await pluginsMain.getByTestId('plugin-matters').waitFor();
    await pluginsMain.getByTestId('plugin-cron').waitFor();
    await pluginsMain
      .getByTestId('plugin-cli-release-notes')
      .getByText('已启用 · CLI / Skill')
      .waitFor();

    await nav.getByRole('tab', { name: /定时任务/ }).click();
    await page.getByTestId('showcase-cron-view').getByText('工作日发布健康巡检').waitFor();
    await page.getByTestId('showcase-cron-view').getByText('一次性触发', { exact: true }).waitFor();
    await page.getByTestId('showcase-cron-assist-bar').getByText('每天早 9 点汇总事项进展').click();
    await page.getByTestId('showcase-cron-assist-notice').waitFor();

    await nav.getByTestId('nav-more-views-trigger').click();
    await page
      .getByTestId('nav-more-views-menu')
      .getByRole('menuitemradio', { name: /用量/ })
      .click();
    await page
      .getByTestId('showcase-usage-view')
      .getByText('跨设备多通道 Token 用量统计')
      .waitFor();

    await nav.getByTestId('nav-providers-btn').click();
    const providersDialog = page.getByRole('dialog', { name: /模型通道/ });
    await providersDialog.getByTestId('provider-item-magpie-openai').waitFor();
    assert.equal(
      await providersDialog
        .getByTestId('provider-default-btn-magpie-openai')
        .getAttribute('aria-pressed'),
      'true',
    );
    await providersDialog.getByTestId('provider-default-btn-cliproxyapi-anthropic').click();
    await providersDialog
      .locator('[data-testid="provider-default-btn-cliproxyapi-anthropic"][aria-pressed="true"]')
      .waitFor();
    await providersDialog.getByTestId('provider-mode-dual').click();
    await providersDialog.getByTestId('dual-template-magpie').waitFor();
    await providersDialog.getByTestId('dual-template-cliproxyapi').waitFor();
    await providersDialog.getByTestId('dual-template-litellm').waitFor();
    await providersDialog.getByTestId('dual-template-custom').waitFor();
    await providersDialog.getByRole('button', { name: '关闭' }).click();

    // 7. Expand Guide Drawer -> Open Substrate X-Ray modal & EN locale switch
    await page.getByTestId('showcase-guide-toggle').click();
    await page.getByTestId('showcase-guide-drawer').waitFor();
    await page.getByRole('button', { name: '查看底层原语' }).click();
    const protocolDialog = page.getByRole('dialog', { name: '开放能力底座' });
    await protocolDialog.getByText('设计初心：能力底座开放，插件与界面可拆可换').waitFor();
    await protocolDialog.getByText('AI Pier v0.16 · 开放能力底座原语映射').waitFor();
    await protocolDialog.getByRole('button', { name: '关闭' }).click();
    await page.getByTestId('showcase-guide-toggle').click();

    await page.getByTestId('locale-en').click();
    assert.equal(new URL(page.url()).searchParams.get('lang'), 'en');
    await page.getByTestId('showcase-card-context').click();
    await page.getByTestId('showcase-card-context').getByText('Dual-Matter').first().waitFor();
    await page.getByTestId('locale-zh').click();
    assert.equal(new URL(page.url()).searchParams.get('lang'), 'zh');

    assert.equal(new URL(page.url()).pathname, '/examples/');
    assert.deepEqual(requests, []);
    assert.deepEqual(errors, []);
  },
);

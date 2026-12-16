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

test(
  'public showcase renders cross-device @context handoff, shared console, and mesh collaboration without contacting private APIs',
  { timeout: 60_000 },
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

    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    await page.clock.install();
    page.setDefaultTimeout(9000);
    const requests: string[] = [];
    const errors: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(request.url());
    });
    page.on('pageerror', (error) => errors.push(error.message));

    // 1. Default landing: Cross-Device Context Handoff & Console Workspace (no Hierarchy tab)
    await page.goto(new URL(examplesPath, address).href);
    await page.getByTestId('showcase-card-console').getByText('跨设备上下文直供').waitFor();
    await page.getByTestId('showcase-card-mesh').getByText('打破设备与模型孤岛').waitFor();
    assert.equal(await page.getByRole('tab', { name: '层级作战台' }).count(), 0);
    assert.equal(await page.getByRole('link', { name: '进入真实会话' }).getAttribute('href'), '/');

    // Click cross-device @mention chip in Mac Codex prompt -> opens Linux Devbox Agy App in slide-over drawer
    const chip = page.getByTestId('message-mention').first();
    await chip.getByText('@排查支付回调超时与堆栈定位').waitFor();
    await chip.click();
    const drawer = page.getByRole('dialog', { name: '穿透会话检查器' });
    await drawer.getByText('stream-writer.ts', { exact: false }).waitFor();
    await drawer.getByRole('button', { name: '关闭抽屉' }).click();
    await drawer.waitFor({ state: 'detached' });

    // Type '@' in Mac Codex composer -> inline mention popover shows cross-device sessions
    const replyInput = page.getByTestId('reply-input');
    await replyInput.click();
    await replyInput.pressSequentially('@');
    const popover = page.getByTestId('mention-popover');
    await popover.waitFor();
    await popover.getByText('Linux 开发机').first().waitFor();
    await page.keyboard.press('Escape');
    await replyInput.fill('');

    // Verify rich native rendering (table, work steps, zoomable image, QuickJS HTML dashboard)
    const sidebar = page.getByRole('complementary', { name: '会话列表' });
    await sidebar
      .getByTestId('session-row')
      .filter({ hasText: '支付回调流式输出超时修复' })
      .getByText('可协作')
      .waitFor();
    await page.getByRole('table').getByText('1,280 req/s', { exact: true }).waitFor();
    await page.getByRole('button', { name: '已工作 13s' }).click();
    await page.getByText('已读取开发机 Agy App 会话上下文', { exact: false }).waitFor();
    await page.getByRole('button', { name: '查看 多节点吞吐与延迟对比' }).click();
    await page
      .getByRole('dialog', { name: '图片预览' })
      .getByRole('img', { name: '多节点吞吐与延迟对比' })
      .waitFor();
    await page.keyboard.press('Escape');
    await page.getByText('多端交付验收 · HTML 交互看板', { exact: true }).scrollIntoViewIfNeeded();
    const frame = page.frameLocator('iframe[title="多端交付验收 · HTML 交互看板"]');
    await frame.getByRole('button', { name: '对比优化前基线' }).click();
    await frame.getByText('74 ms', { exact: true }).waitFor();

    // Connection / ETag cache / disconnect & resync verification
    await page.getByText('演示数据 · 连接与缓存', { exact: true }).click();
    await page.getByRole('button', { name: '读最近 2 轮' }).click();
    await page.getByText(/取到最近 \d+ 轮。/).waitFor();
    await page.getByRole('button', { name: '读最近 2 轮' }).click();
    await page.getByText('版本未变，已复用缓存。').waitFor();

    await page.getByRole('button', { name: '跨设备接力验证修复' }).click();
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await page.getByRole('button', { name: /中断/ }).waitFor();
    await page.getByRole('button', { name: '断开事件' }).click();
    await page.getByRole('button', { name: '重连并补读' }).waitFor();
    await page.clock.fastForward(3000);
    const summary = page.getByText('已承接开发机 Agy App 会话上下文并完成修复验证', {
      exact: false,
    });
    assert.equal(await summary.count(), 0);
    await page.getByRole('button', { name: '重连并补读' }).click();
    await summary.waitFor();

    // Filter by device & inspect Mac Agy App thread
    await page.getByTestId('sidebar-filter-toggle').click();
    await page.getByRole('combobox', { name: '筛选设备' }).click();
    await page.locator('[role="option"][data-value="demo-mac"]').click();
    await page
      .getByTestId('session-row')
      .filter({ hasText: '移动端注意力分流与筛选交互调优' })
      .click();
    await page.getByText('移动端 390px 触控布局', { exact: false }).waitFor();

    // Create remote collaborative session on Mac
    await page.getByRole('button', { name: '新建', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '新建会话' });
    await dialog.getByRole('combobox', { name: '设备' }).click();
    await dialog.locator('[role="option"][data-value="demo-mac"]').click();
    await dialog.getByLabel('所选设备的工作目录').fill('/example/project');
    await dialog.getByLabel('首条消息').fill('共享界面远程创建验证');
    await dialog.getByRole('button', { name: '创建并发送' }).click();
    await page
      .getByTestId('thread-title')
      .getByText('共享界面远程创建验证', { exact: true })
      .waitFor();
    await sidebar
      .getByTestId('session-row')
      .filter({ hasText: '共享界面远程创建验证' })
      .getByText('可协作')
      .waitFor();

    // 2. Switch to Mesh All-to-All Collaboration View via the Showcase card
    await page.getByTestId('showcase-card-mesh').click();
    await page.getByRole('heading', { name: '全会话网状协作' }).waitFor();
    assert.ok((await page.getByTestId('mesh-node').count()) >= 4);
    await page.getByRole('button', { name: '一键演练：跨设备交叉 Review' }).click();
    await page.getByText('已通过 MCP session_send', { exact: false }).waitFor();
    await page.clock.fastForward(3000);

    // Verify Open Platform Protocol X-Ray Drawer
    await page.getByRole('button', { name: '查看底层原语' }).click();
    const protocolDialog = page.getByRole('dialog', { name: '开放能力底座' });
    await protocolDialog.getByText('设计初心：能力底座开放，样板间可拆可换').waitFor();
    await protocolDialog.getByRole('button', { name: '关闭' }).click();

    // 3. Switch Showcase to English (EN) and verify bilingual UI + fixtures + URL sync
    await page.getByTestId('locale-en').click();
    assert.equal(new URL(page.url()).searchParams.get('lang'), 'en');
    await page.getByRole('heading', { name: 'Session Mesh' }).waitFor();
    await page.getByRole('button', { name: 'Simulate Cross-Device Review' }).waitFor();
    await page.getByTestId('showcase-card-console').click();
    await page
      .getByTestId('showcase-card-console')
      .getByText('Cross-Device @Context & Multi-Session Console')
      .waitFor();
    await page
      .getByTestId('message-mention')
      .first()
      .getByText('@Investigate Payment Callback Timeout')
      .waitFor();
    await page
      .getByLabel('Interactive showcase guide')
      .getByRole('button', { name: 'Open Substrate' })
      .click();
    const enProtocol = page.getByRole('dialog', { name: 'Open Capability Substrate' });
    await enProtocol.getByText('Design Philosophy: Open Substrate First').waitFor();
    await enProtocol.getByRole('button', { name: 'Close' }).click();

    // Switch cleanly back to Chinese (ZH)
    await page.getByTestId('locale-zh').click();
    assert.equal(new URL(page.url()).searchParams.get('lang'), 'zh');
    await page.getByTestId('showcase-card-console').getByText('跨设备上下文直供').waitFor();

    assert.equal(new URL(page.url()).pathname, '/examples/');
    assert.deepEqual(requests, []);
    assert.deepEqual(errors, []);
  },
);

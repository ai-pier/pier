import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierService } from '../packages/core/src/service.ts';

async function captureLocale(browser: Browser, address: string, locale: 'zh' | 'en') {
  const isEn = locale === 'en';
  const suffix = isEn ? '.en.png' : '.png';
  const page = await browser.newPage({
    viewport: { width: 1440, height: 920 },
    deviceScaleFactor: 2,
  });
  try {
    // 1. Cross-Device Context Handoff (Mac Codex @ Linux Devbox Agy App popover + clickable chip)
    await page.goto(`${address}/examples/?lang=${locale}`);
    await page.getByTestId('transcript').waitFor();
    await page.getByRole('button', { name: isEn ? 'Collapse Guide' : '收起说明' }).click();
    await page.getByTestId('message-mention').first().waitFor();
    await page.getByTestId('message-mention').first().scrollIntoViewIfNeeded();
    const input = page.getByTestId('reply-input');
    await input.click();
    await input.pressSequentially(isEn ? 'Reference @Investigate' : '请参考 @排查');
    await page.getByTestId('mention-popover').waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: fileURLToPath(
        new URL(`../docs/images/showcase-context-handoff${suffix}`, import.meta.url),
      ),
    });

    // Clear mention draft before capturing Console rich native rendering
    await page.keyboard.press('Escape');
    await input.fill('');

    // 2. 1,000+ Session Console & Native Rendering (HTML dashboard + table + work steps)
    await page.getByRole('table').getByText('1,280 req/s', { exact: true }).waitFor();
    const htmlTitle = isEn
      ? 'Multi-Device Verification · Interactive HTML Dashboard'
      : '多端交付验收 · HTML 交互看板';
    await page.getByText(htmlTitle, { exact: true }).scrollIntoViewIfNeeded();
    await page
      .frameLocator(`iframe[title="${htmlTitle}"]`)
      .getByRole('button', { name: isEn ? 'Compare Baseline' : '对比优化前基线' })
      .waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: fileURLToPath(new URL(`../docs/images/showcase-console${suffix}`, import.meta.url)),
    });

    // 3. All-to-All Mesh Collaboration Canvas (with active peer inspector)
    await page.getByRole('tab', { name: isEn ? 'Mesh Collaboration' : '网状协作' }).click();
    await page.getByRole('heading', { name: isEn ? 'Session Mesh' : '全会话网状协作' }).waitFor();
    await page.getByTestId('mesh-node').first().click();
    await page
      .getByText(isEn ? 'Recent Context (session_read)' : '最近上下文（session_read）')
      .waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: fileURLToPath(new URL(`../docs/images/showcase-mesh${suffix}`, import.meta.url)),
    });
  } finally {
    await page.close();
  }
}

// Capture the public fixture only. No native source, private profile or existing
// daemon participates in these documentation artifacts.
const state = await mkdtemp(join(tmpdir(), 'ai-pier-public-example-'));
const server = buildServer({
  journal: new SendJournal(state),
  service: new PierService([], () => false),
  webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
});
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
});
try {
  const address = await server.listen({ host: '127.0.0.1', port: 0 });
  await captureLocale(browser, address, 'zh');
  await captureLocale(browser, address, 'en');
} finally {
  await browser.close();
  await server.close();
  await rm(state, { recursive: true, force: true });
}

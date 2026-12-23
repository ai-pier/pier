import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Adapter, Message, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const WIDE_MIXED_TABLE = [
  '## 方案对比（混合代码与中文）',
  '',
  '| 方案 | 对应 RPC / 现有调用方 | 是否原生批量 | 入参 | 返回内容 | 评价 |',
  '| --- | --- | :---: | --- | --- | --- |',
  '| **A.** `ad.audit.cmp_proxy` · `ItemService.GetContentByEntityId`（最推荐） | `quality-assurance-next` 线上在用（经 `/snapshot/translation`） | 是 | `idQueryFields: [{ entityId, entityType }]`（`Material=3` / `MaterialTask=4`） | `MaterialType`、`ImgUri`、`Vid`、`CoverUri`、`Text`、`SiteUrl`、`CarouselContent`（图集/音频） | **最贴合批量场景**；返回的是 `Uri` / `Vid`，同域直接拼 `/audit/platform/route/image/get?uri=...` 和 `/audit/platform/route/video/play?type=8&vid=...` 即可预览，或配合 `ad.audit.mix` 的 `MGetPlayInfosV2` / `MGetImageXURLs` 换直链 |',
].join('\n');

const PURE_CJK_TABLE = [
  '## 纯中文宽表',
  '',
  '| 方案 | 是否原生批量 | 入参说明 | 返回内容 | 性能表现 | 评价 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| 方案一 | 是 | 传入素材实体标识列表进行批量查询并按分片并发拉取 | 返回素材基础元数据与可预览地址以及关联任务信息 | 平均延迟约二十毫秒且支持高并发批处理 | 最贴合批量场景，接入成本低，线上已有成熟调用方，推荐作为首选方案直接落地并持续观察一周性能指标 |',
].join('\n');

const COMPACT_TWO_COL_TABLE = [
  '## 紧凑两列表',
  '',
  '| 字段 | 说明 |',
  '| --- | --- |',
  '| `timeout_ms` | 单次请求超时时间（毫秒），默认三万毫秒，超过后自动中止并返回可重试错误码以便上层处理 |',
].join('\n');

const USER_WIDE_TABLE = [
  '| 列一 | 列二 | 列三 | 列四 | 列五 |',
  '| --- | --- | --- | --- | --- |',
  '| `alpha_service` | `beta_endpoint` | 是 | `payload: { itemId, entityType }` | 这是一段用于验证用户消息气泡内宽表格横向滚动的中文说明 |',
].join('\n');

test(
  'wide Markdown tables scroll horizontally without squishing columns across desktop, mobile, themes, and user bubbles',
  { timeout: 60000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-md-table-'));
    const nativeId = 'md-table-session';
    const turnId = 'turn-1';
    const now = new Date().toISOString();
    const session: NativeSession = {
      nativeId,
      title: 'Markdown 表格横向滚动验证',
      cwd: state,
      updatedAt: now,
    };
    const messages: Message[] = [
      {
        id: 'u1',
        turnId,
        role: 'user',
        text: USER_WIDE_TABLE,
        at: now,
      },
      {
        id: 'a1',
        turnId,
        role: 'assistant',
        text: [WIDE_MIXED_TABLE, '', PURE_CJK_TABLE, '', COMPACT_TWO_COL_TABLE].join('\n'),
        at: now,
      },
    ];
    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [session];
      },
      async lookup() {
        return session;
      },
      async read() {
        return {
          session,
          messages,
          access: { mode: 'reply' },
        };
      },
      async send() {
        throw new Error('Unexpected send');
      },
    };

    const journal = new SendJournal(state);
    const server = buildServer({
      service: new PierService([{ adapter, source: 'sample' }], () => true),
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    t.after(async () => {
      await server.close();
      await rm(state, { recursive: true, force: true });
    });

    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    page.setDefaultTimeout(7000);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.addInitScript(() => {
      localStorage.setItem('ai-pier.editor-markdown', 'true');
    });
    await page.goto(url + '/#token=' + journal.token);
    await page.getByTestId('session-row').filter({ hasText: session.title }).click();
    const transcript = page.getByTestId('transcript');
    await transcript.getByText('方案对比（混合代码与中文）').waitFor();

    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((value) => localStorage.setItem('ai-pier.theme', value), theme);
      await page.reload();
      await page.locator(`html[data-theme="${theme}"]`).waitFor();
      await transcript.getByText('方案对比（混合代码与中文）').waitFor();

      for (const viewport of [
        { width: 1440, height: 900, mobile: false },
        { width: 390, height: 844, mobile: true },
      ]) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.evaluate(
          () =>
            new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            ),
        );

        const metrics = await page.evaluate(() => {
          const docOverflow =
            document.documentElement.scrollWidth - document.documentElement.clientWidth;
          const assistant = document.querySelector('.entry-assistant');
          const wraps = Array.from(assistant?.querySelectorAll('.markdown-table-wrap') ?? []);
          const measureWrap = (wrap: Element) => {
            const el = wrap as HTMLElement;
            const table = el.querySelector('table') as HTMLTableElement;
            const style = getComputedStyle(el);
            const tableStyle = getComputedStyle(table);
            const ths = Array.from(table.querySelectorAll('thead th')).map((th) => ({
              text: th.textContent?.trim() ?? '',
              width: th.getBoundingClientRect().width,
              height: th.getBoundingClientRect().height,
              whiteSpace: getComputedStyle(th).whiteSpace,
            }));
            const tds = Array.from(table.querySelectorAll('tbody tr:first-child td')).map((td) => ({
              width: td.getBoundingClientRect().width,
              height: td.getBoundingClientRect().height,
              overflowWrap: getComputedStyle(td).overflowWrap,
              tier: td.getAttribute('data-cell-tier'),
            }));
            const prevScroll = el.scrollLeft;
            el.scrollLeft = el.scrollWidth;
            const scrolledTo = el.scrollLeft;
            el.scrollLeft = prevScroll;
            return {
              overflowX: style.overflowX,
              tableDisplay: tableStyle.display,
              tableMarginTop: parseFloat(tableStyle.marginTop),
              tableMarginBottom: parseFloat(tableStyle.marginBottom),
              clientWidth: el.clientWidth,
              scrollWidth: el.scrollWidth,
              tableWidth: table.getBoundingClientRect().width,
              scrolledTo,
              ths,
              tds,
            };
          };

          const userWrap = document.querySelector(
            '.flow-user-words.is-markdown .markdown-table-wrap',
          );
          return {
            docOverflow,
            assistantWraps: wraps.map(measureWrap),
            userWrap: userWrap ? measureWrap(userWrap) : null,
          };
        });

        assert.ok(
          metrics.docOverflow <= 1,
          `page should not overflow horizontally (${theme}, ${viewport.width}px): overflow=${metrics.docOverflow}`,
        );
        assert.equal(metrics.assistantWraps.length, 3, 'expected 3 assistant tables');

        // 1. Wide mixed CJK + inline code table
        const mixed = metrics.assistantWraps[0];
        assert.equal(mixed.overflowX, 'auto');
        assert.equal(mixed.tableDisplay, 'table');
        assert.equal(mixed.tableMarginTop, 0);
        assert.equal(mixed.tableMarginBottom, 0);
        assert.ok(
          mixed.scrollWidth > mixed.clientWidth + 100,
          `mixed wide table should scroll horizontally (${theme}, ${viewport.width}px): ${mixed.scrollWidth} vs ${mixed.clientWidth}`,
        );
        assert.ok(mixed.scrolledTo > 0, 'mixed wide table must be horizontally scrollable');
        assert.equal(mixed.ths[2].text, '是否原生批量');
        assert.ok(
          mixed.ths[2].height <= 46,
          `header "是否原生批量" must stay single-line, got height=${mixed.ths[2].height}`,
        );
        assert.ok(
          mixed.ths[2].width < 150,
          `compact column "是否原生批量" should stay compact, got width=${mixed.ths[2].width}`,
        );
        assert.equal(mixed.tds[3].overflowWrap, 'break-word');
        const minMdWidth = viewport.mobile ? 160 : 190;
        const minLgWidth = viewport.mobile ? 215 : 270;
        assert.ok(
          mixed.tds[3].width >= minMdWidth,
          `params column should not be squished (${viewport.width}px): got ${mixed.tds[3].width}`,
        );
        assert.ok(
          mixed.tds[4].width >= minMdWidth,
          `returns column should not be squished (${viewport.width}px): got ${mixed.tds[4].width}`,
        );
        assert.ok(
          mixed.tds[5].width >= minLgWidth,
          `evaluation column should stay wide enough (${viewport.width}px): got ${mixed.tds[5].width}`,
        );

        // 2. Pure CJK wide table (no English tokens to prop up min-content)
        const cjk = metrics.assistantWraps[1];
        assert.ok(
          cjk.scrollWidth > cjk.clientWidth + 50,
          `pure-CJK 6-col table should scroll horizontally (${theme}, ${viewport.width}px): ${cjk.scrollWidth} vs ${cjk.clientWidth}`,
        );
        assert.ok(
          cjk.ths[1].height <= 46,
          `pure-CJK header "是否原生批量" must stay single-line, got height=${cjk.ths[1].height}`,
        );
        assert.ok(
          cjk.tds[5].width >= minLgWidth,
          `pure-CJK evaluation column must not collapse to header width (${viewport.width}px): got ${cjk.tds[5].width}`,
        );

        // 3. Compact 2-column table should fit without unnecessary horizontal scroll
        const compact = metrics.assistantWraps[2];
        assert.ok(
          compact.scrollWidth <= compact.clientWidth + 1,
          `compact 2-col table should fit without scrolling (${theme}, ${viewport.width}px): ${compact.scrollWidth} vs ${compact.clientWidth}`,
        );
        assert.ok(
          compact.tableWidth >= compact.clientWidth - 4,
          `compact 2-col table should fill wrapper width (${viewport.width}px): ${compact.tableWidth} vs ${compact.clientWidth}`,
        );

        // 4. Wide table inside Markdown user bubble
        assert.ok(metrics.userWrap, 'expected table inside Markdown UserBubble');
        assert.equal(metrics.userWrap.overflowX, 'auto');
        assert.ok(
          metrics.userWrap.scrollWidth > metrics.userWrap.clientWidth + 50,
          `user bubble wide table should scroll horizontally (${theme}, ${viewport.width}px): ${metrics.userWrap.scrollWidth} vs ${metrics.userWrap.clientWidth}`,
        );
        assert.ok(metrics.userWrap.scrolledTo > 0, 'user bubble table must scroll horizontally');
      }
    }

    assert.deepEqual(errors, []);
  },
);

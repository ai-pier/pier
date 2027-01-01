import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { chromium, type Page } from 'playwright';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  PierError,
  type Adapter,
  type Detail,
  type Message,
  type NativeSession,
  type Receipt,
  type Session,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createCaptainPlugin } from '../plugins/captain/src/index.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function makeSolidPng(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = rgb[0];
    row[1 + x * 3 + 1] = rgb[1];
    row[1 + x * 3 + 2] = rgb[2];
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

interface FakeRecord {
  id: string;
  title: string;
  cwd: string;
  messages: Message[];
  updatedAt: string;
}

class DualSessionDocAdapter implements Adapter {
  readonly agent = 'codex' as const;
  readonly supportsPierMcp = true;
  readonly sessions = new Map<string, FakeRecord>();
  private seq = 0;

  addSession(id: string, title: string, cwd: string, messages: Message[]): FakeRecord {
    const rec: FakeRecord = {
      id,
      title,
      cwd,
      messages: [...messages],
      updatedAt: new Date().toISOString(),
    };
    this.sessions.set(id, rec);
    return rec;
  }

  async list(): Promise<NativeSession[]> {
    return [...this.sessions.values()].map((s) => ({
      nativeId: s.id,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      activity: { state: 'idle' },
    }));
  }

  async lookup(nativeId: string): Promise<NativeSession> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new PierError('not_found', `Not found: ${nativeId}`, 404);
    return {
      nativeId: s.id,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      activity: { state: 'idle' },
    };
  }

  async read(nativeId: string): Promise<Detail> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new PierError('not_found', `Not found: ${nativeId}`, 404);
    return {
      session: {
        nativeId: s.id,
        id: s.id,
        agent: this.agent,
        title: s.title,
        cwd: s.cwd,
        updatedAt: s.updatedAt,
        activity: { state: 'idle' },
      } as unknown as Session,
      access: { mode: 'reply' },
      messages: [...s.messages],
      turns: [{ id: 'turn-1', status: 'completed' }],
    } as unknown as Detail;
  }

  async create(cwd: string, text: string): Promise<Receipt> {
    const id = `captain-native-${++this.seq}`;
    const turnId = `t-init-${this.seq}`;
    this.addSession(id, '船长', cwd, [
      { id: `u-${++this.seq}`, role: 'user', text, turnId },
      { id: `a-${++this.seq}`, role: 'assistant', text: '船长已就绪。', turnId },
    ]);
    return { nativeId: id, turnId };
  }

  async send(nativeId: string, text: string): Promise<Receipt> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new PierError('not_found', `Not found: ${nativeId}`, 404);
    const turnId = `t-${++this.seq}`;
    s.messages.push({ id: `u-${++this.seq}`, role: 'user', text, turnId });
    s.updatedAt = new Date().toISOString();
    return { nativeId, turnId };
  }

  creationCapabilities() {
    return { pierMcp: true };
  }
}

async function verifyOpenedMarkdownPreview(
  page: Page,
  contextLabel: string,
  expectedImgCount: number,
  expectCarouselSlides: boolean,
) {
  const mdStage = page.getByTestId('artifact-markdown-preview');
  await mdStage.waitFor({ state: 'visible' });

  const alertBox = mdStage.getByTestId('markdown-alert').first();
  await alertBox.waitFor({ state: 'visible' });
  const stageText = await mdStage.innerText();
  assert.ok(
    !stageText.includes('[!NOTE]') && !stageText.includes('[!TIP]'),
    `${contextLabel}: raw GFM alert markers must not leak`,
  );
  assert.ok(
    !stageText.includes('文件未在会话中引用'),
    `${contextLabel}: embedded Markdown images must not fail with artifact_not_referenced`,
  );

  const images = mdStage.locator('[data-testid="inline-artifact-image"] img');
  await page.waitForFunction(
    (minCount) => {
      const imgs = [
        ...document.querySelectorAll(
          '[data-testid="artifact-markdown-preview"] [data-testid="inline-artifact-image"] img',
        ),
      ] as HTMLImageElement[];
      return imgs.length >= minCount && imgs.every((img) => img.complete && img.naturalWidth > 0);
    },
    expectedImgCount,
    { timeout: 15_000 },
  );
  assert.ok((await images.count()) >= expectedImgCount);

  if (expectCarouselSlides) {
    const carousel = mdStage.getByTestId('markdown-carousel');
    await carousel.waitFor({ state: 'visible' });
    assert.equal(await carousel.getByTestId('markdown-carousel-count').innerText(), '1 / 3');
    const nextBtn = carousel.getByRole('button', { name: 'Next slide' });
    for (const expectedStep of ['2 / 3', '3 / 3']) {
      await nextBtn.click();
      await page.waitForFunction(
        (step) => {
          const count = document.querySelector(
            '[data-testid="markdown-carousel-count"]',
          )?.textContent;
          const img = document.querySelector(
            '[data-testid="markdown-carousel-slide"] [data-testid="inline-artifact-image"] img',
          ) as HTMLImageElement | null;
          return count === step && Boolean(img && img.complete && img.naturalWidth > 0);
        },
        expectedStep,
        { timeout: 15_000 },
      );
    }
  }

  const alertColor = await alertBox.evaluate((el) => getComputedStyle(el).color);
  const effectiveTheme = await mdStage.evaluate((el) => {
    const scoped = el.closest('[data-pier-theme]')?.getAttribute('data-pier-theme');
    return scoped || document.documentElement.dataset.theme || 'light';
  });
  const rgb = alertColor.match(/\d+/g)?.map(Number) ?? [0, 0, 0];
  const luma = 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
  if (effectiveTheme === 'dark') {
    assert.ok(luma > 160, `${contextLabel} (dark): alert text color ${alertColor} must be bright`);
  } else {
    assert.ok(luma < 100, `${contextLabel} (light): alert text color ${alertColor} must be dark`);
  }

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(
    overflow <= 1,
    `${contextLabel} (${effectiveTheme}): page horizontal overflow must be <=1px, got ${overflow}px`,
  );
}

test(
  'Chromium E2E: opening symlinked Markdown artifacts from both Captain & Coordinator sessions loads embedded images, carousel slides, GitHub Alerts, and 390px tables cleanly',
  { timeout: 120_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-md-art-web-e2e-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    const stateDir = join(root, 'state');
    const realHome = join(root, 'real-home');
    const aliasHome = join(root, 'alias-home');
    const docsReal = join(realHome, 'artifacts', 'session-abc');
    const subAssetsReal = join(docsReal, 'assets');
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(subAssetsReal, { recursive: true }),
    ]);
    await chmod(stateDir, 0o700);
    await symlink(realHome, aliasHome);

    const docsAlias = join(aliasHome, 'artifacts', 'session-abc');
    const imgHeroAlias = join(docsAlias, 'hero.png');
    const imgSlide1Alias = join(docsAlias, 'slide-1.png');
    const imgSlide2Alias = join(docsAlias, 'slide-2.png');
    const imgSlide3Alias = join(docsAlias, 'slide-3.png');
    const doc1Alias = join(docsAlias, 'navigator-redesign.md');
    const doc2Alias = join(docsAlias, 'standby-handover.md');

    await Promise.all([
      writeFile(join(docsReal, 'hero.png'), makeSolidPng(120, 80, [37, 99, 235])),
      writeFile(join(subAssetsReal, 'diagram.png'), makeSolidPng(120, 80, [16, 185, 129])),
      writeFile(join(docsReal, 'slide-1.png'), makeSolidPng(120, 80, [59, 130, 246])),
      writeFile(join(docsReal, 'slide-2.png'), makeSolidPng(120, 80, [139, 92, 246])),
      writeFile(join(docsReal, 'slide-3.png'), makeSolidPng(120, 80, [245, 158, 11])),
      writeFile(
        join(docsReal, 'navigator-redesign.md'),
        [
          '# 对话目录重构方案',
          '',
          '> [!NOTE]',
          '> 本文档为设计提案，验证 Markdown 内嵌图片与告警框渲染。',
          '',
          `![移动端原型](${imgHeroAlias})`,
          '',
          '![相对路径架构图](./assets/diagram.png)',
          '',
          '| 痛点 | 源码根因 | 影响 |',
          '| --- | --- | --- |',
          `| 1. 只展示当前页 | [SessionThreadPane.tsx](file://${docsAlias}/navigator-redesign.md#L1-L5) 调用 \`userPrompts(page.messages)\` | 翻找历史困难 |`,
        ].join('\n'),
      ),
      writeFile(
        join(docsReal, 'standby-handover.md'),
        [
          '# 临时替补主控交接方案',
          '',
          '> [!TIP]',
          '> 支持轮播多图预览，左右切换核验三端原型。',
          '',
          '````carousel',
          `![桌面设置](${imgSlide1Alias})`,
          '<!-- slide -->',
          `![桌面值班](${imgSlide2Alias})`,
          '<!-- slide -->',
          `![手机窄屏](${imgSlide3Alias})`,
          '````',
        ].join('\n'),
      ),
    ]);

    const adapter = new DualSessionDocAdapter();
    adapter.addSession('coord-native-1', '核心研发主控', root, [
      { id: 'u-1', role: 'user', text: '请输出两份设计方案文档', turnId: 'turn-1' },
      {
        id: 'a-1',
        role: 'assistant',
        text: `两份提案已产出：[navigator-redesign.md](file://${doc1Alias}) 与 [standby-handover.md](file://${doc2Alias})。`,
        turnId: 'turn-1',
      },
    ]);

    const journal = new SendJournal(stateDir);
    const events = new EventStore(stateDir);
    const server = buildServer({
      journal,
      events,
      service: new PierService([{ adapter, source: 'md-e2e-src' }], () => true),
      webRoot: resolve('apps/web/dist'),
      plugins: [
        createMattersPlugin({ worktreeBase: join(root, 'worktrees') }),
        createCaptainPlugin(),
      ],
    });
    t.after(() => server.close());

    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const headers = { authorization: `Bearer ${journal.token}` };

    const startCapRes = await server.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers,
      payload: {
        id: 'cap-doc-e2e',
        name: '船长',
        agent: 'codex',
        cwd: root,
        requestId: randomUUID(),
      },
    });
    assert.equal(startCapRes.statusCode, 200, startCapRes.body);
    const capNative = [...adapter.sessions.values()].find((s) =>
      s.id.startsWith('captain-native-'),
    )!;
    capNative.messages.push({
      id: 'a-cap-docs',
      role: 'assistant',
      turnId: 't-cap-docs',
      text: `主控已同步两份设计文档：[navigator-redesign.md](file://${doc1Alias}) · [standby-handover.md](file://${doc2Alias})`,
    });

    const browser = await chromium.launch();
    t.after(() => browser.close());
    const pageErrors: string[] = [];

    // --- A. 390px Mobile (Dark): Open BOTH docs from Captain session ---
    const mobile = await browser.newPage({
      locale: 'zh-CN',
      colorScheme: 'dark',
      viewport: { width: 390, height: 844 },
    });
    mobile.setDefaultTimeout(15_000);
    mobile.on('pageerror', (err) => pageErrors.push(`mobile: ${err.message}`));
    await mobile.addInitScript(() => {
      localStorage.setItem('ai-pier.theme', 'dark');
    });

    await mobile.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await mobile.locator('[data-workspace-view-tab="captain"]').first().click();
    const portal = mobile.getByTestId('host-session-portal');
    await portal.waitFor({ state: 'visible' });

    await portal
      .getByTestId('file-link-chip')
      .filter({ hasText: 'navigator-redesign.md' })
      .first()
      .click();
    await verifyOpenedMarkdownPreview(mobile, 'captain-mobile-doc1', 2, false);

    await mobile.getByTestId('side-pane-close').click();
    await mobile.getByTestId('artifact-markdown-preview').waitFor({ state: 'hidden' });
    await portal
      .getByTestId('file-link-chip')
      .filter({ hasText: 'standby-handover.md' })
      .first()
      .click();
    await verifyOpenedMarkdownPreview(mobile, 'captain-mobile-doc2', 1, true);
    await mobile.close();

    // --- B. 1440px Desktop: Open BOTH docs from Coordinator session ---
    const desktop = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    desktop.setDefaultTimeout(15_000);
    desktop.on('pageerror', (err) => pageErrors.push(`desktop: ${err.message}`));

    await desktop.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await desktop.getByTestId('session-row').filter({ hasText: '核心研发主控' }).first().click();

    await desktop
      .getByTestId('file-link-chip')
      .filter({ hasText: 'navigator-redesign.md' })
      .first()
      .click();
    await verifyOpenedMarkdownPreview(desktop, 'coord-desktop-doc1', 2, false);

    await desktop
      .getByTestId('file-link-chip')
      .filter({ hasText: 'standby-handover.md' })
      .first()
      .click();
    await verifyOpenedMarkdownPreview(desktop, 'coord-desktop-doc2', 1, true);
    await desktop.close();

    assert.deepEqual(pageErrors, []);
  },
);

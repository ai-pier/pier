import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createPierHub, createPierNode } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { artifactLimits, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { sessionArtifactSchema } from '../apps/daemon/src/federated-service.ts';

function buildMinimalPdf(title = 'Decision PDF', padBytes = 0): Buffer {
  const safeTitle = title.replace(/[()\\]/g, '');
  const stream = `BT /F1 18 Tf 48 720 Td (${safeTitle}) Tj ET\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let body = '%PDF-1.4\n';
  if (padBytes > 0) {
    // Valid PDF comment padding so large chunked RPC fixtures stay valid PDF documents.
    body += '%' + 'A'.repeat(padBytes) + '\n';
  }
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'ascii'));
    body += obj;
  }
  const xrefOffset = Buffer.byteLength(body, 'ascii');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, 'ascii');
}

async function waitFor<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(50);
  }
  throw lastError ?? new Error('Timed out waiting for condition');
}

test('Federated sessionArtifactSchema discriminatedUnion enforces per-kind bounds and payload shapes', () => {
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/notes.md',
      name: 'notes.md',
      kind: 'markdown',
      mimeType: 'text/markdown',
      language: 'markdown',
      size: 12,
      content: '# Hello world',
    }).success,
    true,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/report.pdf',
      name: 'report.pdf',
      kind: 'pdf',
      mimeType: 'application/pdf',
      size: 100,
      dataBase64: Buffer.from('%PDF-1.4\n').toString('base64'),
    }).success,
    true,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/chart.png',
      name: 'chart.png',
      kind: 'image',
      mimeType: 'image/png',
      size: 10,
      dataBase64: 'iVBORw0KGgo=',
    }).success,
    true,
  );

  // Oversized text artifact (> 2 MiB) MUST be rejected by federated schema
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/huge.txt',
      name: 'huge.txt',
      kind: 'text',
      mimeType: 'text/plain',
      size: artifactLimits.textBytes + 1,
      content: 'x',
    }).success,
    false,
  );
  // Text kind carrying dataBase64 or omitting content MUST be rejected
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/bad.txt',
      name: 'bad.txt',
      kind: 'text',
      mimeType: 'text/plain',
      size: 4,
      dataBase64: 'AAAA',
    }).success,
    false,
  );
  // Image kind with non-image mimeType or > 5 MiB MUST be rejected
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/bad.png',
      name: 'bad.png',
      kind: 'image',
      mimeType: 'application/pdf',
      size: 4,
      dataBase64: 'AAAA',
    }).success,
    false,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/big.png',
      name: 'big.png',
      kind: 'image',
      mimeType: 'image/png',
      size: artifactLimits.imageBytes + 1,
      dataBase64: 'AAAA',
    }).success,
    false,
  );
  // PDF kind with wrong mimeType, content field, or > 20 MiB MUST be rejected
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/bad.pdf',
      name: 'bad.pdf',
      kind: 'pdf',
      mimeType: 'text/html',
      size: 4,
      dataBase64: 'AAAA',
    }).success,
    false,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/bad.pdf',
      name: 'bad.pdf',
      kind: 'pdf',
      mimeType: 'application/pdf',
      size: 4,
      content: '%PDF-1.4',
      dataBase64: 'AAAA',
    }).success,
    false,
  );
  assert.equal(
    sessionArtifactSchema.safeParse({
      path: '/tmp/huge.pdf',
      name: 'huge.pdf',
      kind: 'pdf',
      mimeType: 'application/pdf',
      size: artifactLimits.pdfBytes + 1,
      dataBase64: 'AAAA',
    }).success,
    false,
  );
});

test(
  'Bare absolute Markdown links (inline styles, ref links, escaped parens) + PDF preview/download/popup/revoke + chunked federated PDF E2E',
  { timeout: 90_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-bare-pdf-e2e-'));
    const stateDir = join(root, 'hub-state');
    const nodeDir = join(root, 'node-state');
    const filesDir = join(root, 'research-out');
    await Promise.all([
      mkdir(stateDir, { mode: 0o700 }),
      mkdir(nodeDir, { mode: 0o700 }),
      mkdir(filesDir, { recursive: true }),
    ]);
    t.after(() => rm(root, { recursive: true, force: true }));

    const htmlFile = join(filesDir, 'report.html');
    const pdfFile = join(filesDir, 'report.pdf');
    const pdfFile2 = join(filesDir, 'deck(v2).pdf');
    const largeChunkedPdf = join(filesDir, 'large-chunked.pdf');
    const mdFile = join(filesDir, 'appendix.md');
    const tsFile = join(filesDir, 'engine.ts');
    const pdfBytes = buildMinimalPdf('Architecture Decision Report');
    const pdfBytes2 = buildMinimalPdf('Secondary Deck PDF');
    // ~2.2 MiB valid PDF (~2.93 MiB base64) exceeds maxRpcFrame (1 MiB), exercising chunked RPC.
    const largePdfBytes = buildMinimalPdf('Chunked Federated PDF', 2_200_000);

    await Promise.all([
      writeFile(
        htmlFile,
        `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Interactive Research Report</title></head>
<body style="font-family:sans-serif;padding:16px">
  <h1>Interactive Research Report</h1>
  <p id="sandbox-check">pending</p>
  <script>
    try {
      void window.parent.document.title;
      document.getElementById('sandbox-check').textContent = 'UNSAFE';
    } catch {
      document.getElementById('sandbox-check').textContent = 'ISOLATED_SANDBOX';
    }
  </script>
</body>
</html>`,
      ),
      writeFile(pdfFile, pdfBytes),
      writeFile(pdfFile2, pdfBytes2),
      writeFile(largeChunkedPdf, largePdfBytes),
      writeFile(
        mdFile,
        `# 完整技术附录\n\n核心结论与基准数据已整理完毕，详见 [核心实现](${tsFile}:3:2)。\n`,
      ),
      writeFile(
        tsFile,
        [
          'export interface Benchmark {',
          '  name: string;',
          '  latencyMs: number;',
          '  passed: boolean;',
          '}',
        ].join('\n'),
      ),
    ]);

    const mainSession: NativeSession = {
      nativeId: 'bare-links-1',
      cwd: filesDir,
      title: '调研交付产物会话',
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    };

    const escapedPdf2 = pdfFile2.replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const assistantReply = [
      '调研交付物已全部生成：',
      `[**查看交互式调研报告**](${htmlFile}) · [PDF 决策版][exec-pdf] · [完整技术附录](${mdFile}) · [补充幻灯片](${escapedPdf2})`,
      `关键实现见 [\`engine.ts\`](${tsFile}:3:2)。`,
      '非文件导航示例（绝不能误判为文件芯片）：[设置](/settings) · [会话接口](/api/sessions) · [协议相对链接](//evil.example/report.pdf)',
      '',
      `[exec-pdf]: ${pdfFile}`,
    ].join('\n\n');

    const localAdapter: Adapter = {
      agent: 'codex',
      async list() {
        return [mainSession];
      },
      async lookup() {
        return mainSession;
      },
      async read() {
        return {
          session: mainSession,
          access: { mode: 'reply' },
          messages: [
            { id: 'u-1', turnId: 't-1', role: 'user', text: '请输出调研报告、PDF 与技术附录' },
            { id: 'a-1', turnId: 't-1', role: 'assistant', text: assistantReply },
          ],
        };
      },
      async send() {
        return { nativeId: mainSession.nativeId };
      },
    };

    const hub = await createPierHub({
      stateDir,
      bindings: [{ source: 'local-fixture', adapter: localAdapter }],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => hub.close());

    const baseUrl = await hub.listen();

    // Verify federated remote node >1 MiB chunked WSS RPC for a 2.2 MiB PDF artifact
    const remoteSession: NativeSession = {
      nativeId: 'remote-pdf-1',
      cwd: filesDir,
      title: '远端大 PDF 分块产物会话',
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    };
    const remoteAdapter: Adapter = {
      agent: 'codex',
      async list() {
        return [remoteSession];
      },
      async lookup() {
        return remoteSession;
      },
      async read() {
        return {
          session: remoteSession,
          access: { mode: 'reply' },
          messages: [
            { id: 'ru-1', turnId: 'rt-1', role: 'user', text: '导出远端大 PDF' },
            {
              id: 'ra-1',
              turnId: 'rt-1',
              role: 'assistant',
              text: `请查看 [大体积 PDF 决策版](${largeChunkedPdf})`,
            },
          ],
        };
      },
      async send() {
        return { nativeId: remoteSession.nativeId };
      },
    };
    const api = new PierClient({ baseUrl, token: hub.masterToken });
    const node = createPierNode({
      stateDir: nodeDir,
      name: 'remote-box',
      bindings: [{ adapter: remoteAdapter, source: nodeDir }],
    });
    t.after(() => node.close());
    await node.pairWithCode({
      origin: baseUrl,
      code: (await api.createDevicePairCode({ origin: baseUrl })).code,
    });
    const remoteSessionId = await waitFor(
      async () =>
        (await api.list()).sessions.find((s) => s.title === '远端大 PDF 分块产物会话')?.id,
    );
    const remotePdf = await api.readArtifact(remoteSessionId, largeChunkedPdf);
    assert.equal(remotePdf.kind, 'pdf');
    assert.equal(remotePdf.mimeType, 'application/pdf');
    assert.equal(remotePdf.size, largePdfBytes.length);
    assert.ok(remotePdf.size > 2_000_000, 'verified chunked RPC >1 MiB PDF transfer');
    assert.equal(remotePdf.dataBase64, largePdfBytes.toString('base64'));

    // Launch real Chromium browser for desktop & mobile, light & dark E2E checks
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      acceptDownloads: true,
    });
    t.after(() => context.close());

    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    // Instrument URL.revokeObjectURL to verify Blob URLs are cleaned up on switch & close
    await page.addInitScript(() => {
      const revoked: string[] = [];
      const origRevoke = URL.revokeObjectURL.bind(URL);
      URL.revokeObjectURL = (url: string) => {
        revoked.push(url);
        origRevoke(url);
      };
      (window as unknown as { __revokedBlobUrls?: string[] }).__revokedBlobUrls = revoked;
    });

    await page.goto(baseUrl + '/#token=' + encodeURIComponent(hub.masterToken));
    await page.getByTestId('session-row').filter({ hasText: '调研交付产物会话' }).click();
    await page.getByTestId('thread-title').getByText('调研交付产物会话').waitFor();

    // 1. Assert bare absolute Markdown links (inline, ref, escaped parens) render as clickable file chips
    //    AND preserve nested inline styling (<strong> and <code>).
    const chips = page.getByTestId('transcript').getByTestId('file-link-chip');
    await chips.filter({ hasText: '查看交互式调研报告' }).waitFor();
    assert.equal(await chips.count(), 5, 'only the 5 real file links become file chips');

    const htmlChip = chips.filter({ hasText: '查看交互式调研报告' });
    const pdfChip = chips.filter({ hasText: 'PDF 决策版' });
    const mdChip = chips.filter({ hasText: '完整技术附录' });
    const pdf2Chip = chips.filter({ hasText: '补充幻灯片' });
    const codeChip = chips.filter({ hasText: 'engine.ts:3' });

    assert.equal(await htmlChip.locator('strong').textContent(), '查看交互式调研报告');
    assert.equal(await codeChip.locator('code').textContent(), 'engine.ts');
    assert.equal(await htmlChip.getAttribute('data-file-kind'), 'html');
    assert.equal(await pdfChip.getAttribute('data-file-kind'), 'pdf');
    assert.equal(await pdf2Chip.getAttribute('data-file-kind'), 'pdf');
    assert.equal(await mdChip.getAttribute('data-file-kind'), 'markdown');
    assert.equal(await codeChip.getAttribute('data-file-kind'), 'code');
    assert.equal(await htmlChip.getAttribute('title'), htmlFile);
    assert.equal(await pdfChip.getAttribute('title'), pdfFile);
    assert.equal(await pdf2Chip.getAttribute('title'), pdfFile2);

    // Non-file routes must NOT become file chips
    assert.equal(await chips.filter({ hasText: '设置' }).count(), 0);
    assert.equal(await chips.filter({ hasText: '会话接口' }).count(), 0);
    assert.equal(await chips.filter({ hasText: '协议相对链接' }).count(), 0);

    // 2. Click HTML bare link -> sandboxed iframe preview
    await htmlChip.click();
    const sidePane = page.getByTestId('pier-side-pane');
    await sidePane.waitFor();
    const htmlIframe = sidePane.getByTestId('artifact-html-iframe');
    await htmlIframe.waitFor();
    const sandboxAttr = (await htmlIframe.getAttribute('sandbox')) ?? '';
    assert.equal(sandboxAttr.includes('allow-scripts'), true);
    assert.equal(sandboxAttr.includes('allow-same-origin'), false);
    await sidePane
      .frameLocator('[data-testid="artifact-html-iframe"]')
      .locator('#sandbox-check')
      .getByText('ISOLATED_SANDBOX')
      .waitFor();

    // 3. Click Markdown bare link -> rendered Markdown preview (including nested bare file link)
    await mdChip.click();
    const mdPreview = sidePane.getByTestId('artifact-markdown-preview');
    await mdPreview.getByRole('heading', { name: '完整技术附录' }).waitFor();
    await mdPreview.getByTestId('file-link-chip').filter({ hasText: '核心实现:3' }).waitFor();

    // 4. Click Code :3:2 bare link -> line 3 highlighted
    await codeChip.click();
    const codeView = sidePane.getByTestId('artifact-code-view');
    await codeView.waitFor();
    assert.equal(
      await codeView.locator('[data-line="3"]').getAttribute('data-highlighted'),
      'true',
    );

    // 5. Click reference-style PDF link -> PDF preview + fallback hint + real Download + real Popup
    await pdfChip.click();
    const pdfPreview = sidePane.getByTestId('artifact-pdf-preview');
    await pdfPreview.waitFor();
    await pdfPreview.getByTestId('artifact-pdf-fallback-hint').waitFor();
    const pdfIframe = pdfPreview.getByTestId('artifact-pdf-iframe');
    await pdfIframe.waitFor();
    const pdfBlobUrl1 = await pdfIframe.getAttribute('src');
    assert.ok(
      pdfBlobUrl1 && pdfBlobUrl1.startsWith('blob:'),
      `expected blob: iframe src, got ${pdfBlobUrl1}`,
    );

    const openLink = pdfPreview.getByTestId('artifact-pdf-open');
    const downloadLink = pdfPreview.getByTestId('artifact-pdf-download');
    await openLink.waitFor();
    await downloadLink.waitFor();

    // Real download event verification (filename + %PDF- bytes)
    const [download] = await Promise.all([page.waitForEvent('download'), downloadLink.click()]);
    assert.equal(download.suggestedFilename(), 'report.pdf');
    const downloadedPath = await download.path();
    assert.ok(downloadedPath, 'downloaded PDF must produce a file on disk');
    const downloadedBytes = await readFile(downloadedPath);
    assert.equal(downloadedBytes.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.deepEqual(downloadedBytes, pdfBytes);

    // Real popup / new-tab open verification (full Chromium commits blob: URL on the popup;
    // headless shell without the PDF extension hands the exact blob: URL off as a download).
    const popupTargetPromise = new Promise<string>((resolveTarget, rejectTarget) => {
      let settled = false;
      const finish = (url: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        page.off('download', onDownload);
        context.off('page', onPage);
        resolveTarget(url);
      };
      const onDownload = (dl: import('playwright').Download) => {
        if (dl.url() === pdfBlobUrl1) finish(dl.url());
      };
      const onPage = (popupPage: import('playwright').Page) => {
        if (popupPage === page) return;
        if (popupPage.url() === pdfBlobUrl1) {
          finish(popupPage.url());
          return;
        }
        popupPage.on('download', onDownload);
        popupPage.on('framenavigated', (frame) => {
          if (frame === popupPage.mainFrame() && frame.url() === pdfBlobUrl1) {
            finish(frame.url());
          }
        });
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        page.off('download', onDownload);
        context.off('page', onPage);
        rejectTarget(new Error('Timed out waiting for PDF new-tab target URL'));
      }, 10_000);
      page.on('download', onDownload);
      context.on('page', onPage);
    });
    const [popup, openedUrl] = await Promise.all([
      page.waitForEvent('popup'),
      popupTargetPromise,
      openLink.click(),
    ]);
    assert.equal(openedUrl, pdfBlobUrl1);
    if (!popup.isClosed()) await popup.close();

    const assertNoHorizontalOverflow = async (label: string) => {
      const metrics = await page.evaluate(() => {
        const doc = document.documentElement;
        const pane = document.querySelector<HTMLElement>('[data-testid="pier-side-pane"]');
        const bar = document.querySelector<HTMLElement>('[data-testid="artifact-pdf-bar"]');
        const openBtn = document.querySelector<HTMLElement>('[data-testid="artifact-pdf-open"]');
        const dlBtn = document.querySelector<HTMLElement>('[data-testid="artifact-pdf-download"]');
        return {
          vw: window.innerWidth,
          docScroll: doc.scrollWidth,
          paneScroll: pane ? pane.scrollWidth - pane.clientWidth : 0,
          barScroll: bar ? bar.scrollWidth - bar.clientWidth : 0,
          openRight: openBtn ? openBtn.getBoundingClientRect().right : 0,
          dlRight: dlBtn ? dlBtn.getBoundingClientRect().right : 0,
        };
      });
      assert.ok(
        metrics.docScroll <= metrics.vw + 1,
        `${label}: document horizontal overflow (${metrics.docScroll} > ${metrics.vw})`,
      );
      assert.ok(metrics.paneScroll <= 1, `${label}: side pane overflow (${metrics.paneScroll})`);
      assert.ok(metrics.barScroll <= 1, `${label}: pdf bar overflow (${metrics.barScroll})`);
      assert.ok(
        metrics.openRight <= metrics.vw + 1 && metrics.dlRight <= metrics.vw + 1,
        `${label}: pdf action buttons clipped (openRight=${metrics.openRight}, dlRight=${metrics.dlRight}, vw=${metrics.vw})`,
      );
    };

    await assertNoHorizontalOverflow('desktop-light');

    // 6. Switch to second PDF (escaped paren link) -> verifies first blob URL is revoked on switch!
    await pdf2Chip.click();
    await pdfPreview.getByText('deck(v2).pdf').waitFor();
    const pdfBlobUrl2 = await pdfPreview.getByTestId('artifact-pdf-iframe').getAttribute('src');
    assert.ok(
      pdfBlobUrl2 && pdfBlobUrl2.startsWith('blob:') && pdfBlobUrl2 !== pdfBlobUrl1,
      'switching PDFs must allocate a fresh blob URL',
    );
    const revokedAfterSwitch = await page.evaluate(
      () => (window as unknown as { __revokedBlobUrls?: string[] }).__revokedBlobUrls ?? [],
    );
    assert.ok(
      revokedAfterSwitch.includes(pdfBlobUrl1),
      'switching away from first PDF tab must revoke its blob URL',
    );

    // 7. Dark Theme on Desktop
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await assertNoHorizontalOverflow('desktop-dark');

    // 8. Mobile 390x844 Dark Theme -> drawer mode, PDF preview + hint + buttons fit cleanly
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="pier-side-pane"]')?.getAttribute('data-mode') ===
        'drawer',
    );
    await pdfPreview.waitFor();
    await assertNoHorizontalOverflow('mobile-dark');

    // 9. Mobile 390x844 Light Theme -> verify no overflow in drawer AND on transcript file chips
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
    });
    await assertNoHorizontalOverflow('mobile-light-drawer');

    // Close drawer and verify second Blob URL is also revoked
    await sidePane.getByTestId('side-pane-back').click();
    await sidePane.waitFor({ state: 'detached' });

    const revokedAfterClose = await page.evaluate(
      () => (window as unknown as { __revokedBlobUrls?: string[] }).__revokedBlobUrls ?? [],
    );
    assert.ok(
      revokedAfterClose.includes(pdfBlobUrl2),
      'closing PDF drawer must revoke active PDF blob URL',
    );

    const mobileTranscriptOverflow = await page.evaluate(() => ({
      vw: window.innerWidth,
      docScroll: document.documentElement.scrollWidth,
    }));
    assert.ok(
      mobileTranscriptOverflow.docScroll <= mobileTranscriptOverflow.vw + 1,
      `mobile transcript overflow: ${mobileTranscriptOverflow.docScroll} > ${mobileTranscriptOverflow.vw}`,
    );

    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('; ')}`);
  },
);

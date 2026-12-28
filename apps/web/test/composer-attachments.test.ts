import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { basename } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const html = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/fixture.css">
<style>
  html, body, #root { margin: 0; padding: 0; width: 100%; overflow-x: hidden; background: var(--bg-canvas); }
</style>
<div id="root"></div>
<script type="module" src="/fixture.js"></script>`;

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

async function readBody(req: import('node:http').IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function serveFixture() {
  const bundle = await build({
    entryPoints: {
      fixture: fileURLToPath(new URL('./composer-attachments.fixture.tsx', import.meta.url)),
    },
    bundle: true,
    jsx: 'automatic',
    format: 'esm',
    outdir: 'out',
    loader: { '.woff2': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
  });
  const assets = new Map(
    bundle.outputFiles.map((file) => ['/' + basename(file.path), file.contents]),
  );

  const sentMessages: Array<{ text: string; imagesCount: number }> = [];
  const createdSessions: Array<{ text: string; cwd: string; agent: string }> = [];
  const uploadedFiles: Array<{ url: string; filename: string; size: number }> = [];

  const server = createServer(async (req, res) => {
    const url = req.url ?? '/';
    const path = url.split('?')[0] ?? '/';
    if (path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
      return;
    }
    const asset = assets.get(path);
    if (asset) {
      res
        .writeHead(200, { 'Content-Type': path.endsWith('.css') ? 'text/css' : 'text/javascript' })
        .end(asset);
      return;
    }

    if (req.method === 'POST' && (path.endsWith('/attachments') || path === '/api/attachments')) {
      const body = await readBody(req);
      const rawName = String(req.headers['x-pier-filename'] ?? 'attachment');
      const filename = decodeURIComponent(rawName);
      uploadedFiles.push({ url: path, filename, size: body.byteLength });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          id: 'att123456789',
          name: filename,
          path: `/mock/state/attachments/scope123/att123456789-${filename}`,
          size: body.byteLength,
          mediaType: String(req.headers['x-pier-media-type'] ?? 'application/octet-stream'),
          sha256: 'a'.repeat(64),
        }),
      );
      return;
    }

    if (req.method === 'POST' && path.endsWith('/messages')) {
      const raw = (await readBody(req)).toString('utf8');
      const parsed = JSON.parse(raw) as { text: string; images?: unknown[] };
      sentMessages.push({ text: parsed.text, imagesCount: parsed.images?.length ?? 0 });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          nativeId: 'attach-ui-1',
          clientMessageId: 'msg-1',
        }),
      );
      return;
    }

    if (req.method === 'POST' && path === '/api/sessions') {
      const raw = (await readBody(req)).toString('utf8');
      const parsed = JSON.parse(raw) as { text: string; cwd: string; agent: string };
      createdSessions.push(parsed);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          sessionId: 'sample.aaaaaaaaaaaaaaaaaaaaaaaa.created-1',
          nativeId: 'created-1',
        }),
      );
      return;
    }

    if (req.method === 'GET' && path === '/api/runtimes') {
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify([{ id: 'sample', label: 'Sample', canCreate: true }]));
      return;
    }

    if (req.method === 'GET' && path === '/api/providers') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([]));
      return;
    }

    if (req.method === 'GET' && path.includes('/execution-presets')) {
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ presets: [] }));
      return;
    }

    if (req.method === 'GET' && path.includes('/permission-modes')) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([]));
      return;
    }

    if (req.method === 'GET' && path.includes('models')) {
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ models: [] }));
      return;
    }

    if (req.method === 'GET' && path === '/api/devices') {
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ devices: [] }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({}));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    server,
    url: 'http://127.0.0.1:' + address.port,
    sentMessages,
    createdSessions,
    uploadedFiles,
  };
}

test('ComposerForm supports mixed image + zip upload, pure zip send, and narrow light/dark layout', async () => {
  const env = await serveFixture();
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('PAGEERROR:', err));
    await page.goto(`${env.url}/?view=composer&theme=light`, { waitUntil: 'networkidle' });

    const fileInput = page.locator('input[type="file"]');
    assert.equal(await fileInput.getAttribute('accept'), null);

    // Mixed selection: PNG image + ZIP archive.
    await fileInput.setInputFiles([
      { name: 'preview.png', mimeType: 'image/png', buffer: ONE_PIXEL_PNG },
      {
        name: 'super-long-skill-package-name-for-mobile-overflow-check.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from('PK\x03\x04skill-zip-bytes'),
      },
    ]);

    await page.locator('[data-testid="attachment-chip"][data-status="ready"]').waitFor();
    await page.locator('.draft-photo').waitFor();
    assert.equal(env.uploadedFiles.length, 1);
    assert.equal(
      env.uploadedFiles[0]!.filename,
      'super-long-skill-package-name-for-mobile-overflow-check.zip',
    );

    // Verify 390px narrow screen has no horizontal overflow in both light and dark themes.
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      const metrics = await page.evaluate(() => {
        const chip = document.querySelector('[data-testid="attachment-chip"]');
        const rect = chip?.getBoundingClientRect();
        return {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          chipRight: rect ? rect.right : 0,
        };
      });
      assert.ok(
        metrics.scrollWidth <= metrics.clientWidth + 1,
        `${theme} theme overflowed 390px viewport: scrollWidth=${metrics.scrollWidth}, clientWidth=${metrics.clientWidth}`,
      );
      assert.ok(
        metrics.chipRight <= 391,
        `${theme} chip exceeded 390px viewport: ${metrics.chipRight}`,
      );
    }

    // Remove the image, keep text empty, and verify pure-attachment send works.
    await page.locator('.draft-photo-remove').click();
    assert.equal(await page.locator('.draft-photo').count(), 0);
    const sendButton = page.locator('[data-testid="send"]');
    assert.equal(await sendButton.isDisabled(), false);
    await sendButton.click();

    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="attachment-chip"]').length === 0,
    );
    assert.equal(env.sentMessages.length, 1);
    assert.equal(env.sentMessages[0]!.imagesCount, 0);
    assert.ok(
      env.sentMessages[0]!.text.includes(
        '/mock/state/attachments/scope123/att123456789-super-long-skill-package-name-for-mobile-overflow-check.zip',
      ),
    );
  } finally {
    await browser.close();
    env.server.close();
  }
});

test('NewSession supports zip attachment upload, empty-file validation error, removal, and pure attachment create', async () => {
  const env = await serveFixture();
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('NEW_SESSION_PAGEERROR:', err));
    await page.goto(`${env.url}/?view=new-session&theme=dark`, { waitUntil: 'networkidle' });

    const fileInput = page.locator('input[type="file"]');
    assert.equal(await fileInput.getAttribute('accept'), null);

    // Empty file shows clear error.
    await fileInput.setInputFiles([
      { name: 'empty.zip', mimeType: 'application/zip', buffer: Buffer.alloc(0) },
    ]);
    await page.locator('.home-error').waitFor();

    // Valid zip uploads and allows removal.
    await fileInput.setInputFiles([
      { name: 'temp.zip', mimeType: 'application/zip', buffer: Buffer.from('temp-zip') },
    ]);
    await page.locator('[data-testid="attachment-chip"][data-status="ready"]').waitFor();
    await page.locator('[data-testid="attachment-remove"]').click();
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 0);

    // Upload another zip and submit with empty text.
    await fileInput.setInputFiles([
      { name: 'my-skill.zip', mimeType: 'application/zip', buffer: Buffer.from('skill-package') },
    ]);
    await page.locator('[data-testid="attachment-chip"][data-status="ready"]').waitFor();
    const sendBtn = page.locator('[data-testid="home-send"]');
    assert.equal(await sendBtn.isDisabled(), false);
    await sendBtn.click();

    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="attachment-chip"]').length === 0,
    );
    assert.equal(env.createdSessions.length, 1);
    assert.ok(
      env.createdSessions[0]!.text.includes(
        '/mock/state/attachments/scope123/att123456789-my-skill.zip',
      ),
    );
  } finally {
    await browser.close();
    env.server.close();
  }
});

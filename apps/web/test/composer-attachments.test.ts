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

async function serveFixture(options?: { failFirstCreate?: boolean; delayMessagesMs?: number }) {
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
  let createAttempts = 0;

  const server = createServer(async (req, res) => {
    const url = req.url ?? '/';
    const parsedUrl = new URL(url, 'http://127.0.0.1');
    const path = parsedUrl.pathname;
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
      const deviceId = parsedUrl.searchParams.get('deviceId');
      uploadedFiles.push({ url, filename, size: body.byteLength });
      const uploadPath = deviceId
        ? `/${deviceId}/${filename}`
        : `/mock/state/attachments/scope123/att123456789-${filename}`;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          id: 'att123456789',
          name: filename,
          path: uploadPath,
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
      if (options?.delayMessagesMs) {
        await new Promise((r) => setTimeout(r, options.delayMessagesMs));
      }
      if (res.writableEnded || res.destroyed) return;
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
      createAttempts += 1;
      if (options?.failFirstCreate && createAttempts === 1) {
        res.writeHead(500, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            error: { code: 'create_failed', message: 'Simulated create failure' },
          }),
        );
        return;
      }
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
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          id: 'local-hub',
          name: 'Local Device',
          devices: [
            {
              id: 'device-R',
              name: 'Remote Device R',
              online: true,
              creationAgents: ['sample'],
              creationAgentLabels: { sample: 'Sample' },
            },
          ],
        }),
      );
      return;
    }

    if (req.method === 'POST' && path === '/api/agent-tools') {
      const raw = (await readBody(req)).toString('utf8');
      const parsed = JSON.parse(raw) as { tool?: string };
      if (parsed.tool === 'workspace_devices') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            changed: true,
            revision: 'rev-1',
            devices: [
              {
                id: 'device-R',
                name: 'Remote Device R',
                online: true,
                creationAgents: ['sample'],
                creationAgentLabels: { sample: 'Sample' },
              },
            ],
          }),
        );
        return;
      }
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

test('P1-1: switching NewSession from remote device back to local never leaks remote attachment into local draft', async () => {
  const env = await serveFixture();
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 900, height: 800 } });
    const page = await context.newPage();
    await page.goto(`${env.url}/?view=new-session&deviceId=device-R`, { waitUntil: 'networkidle' });

    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles([
      { name: 'report.zip', mimeType: 'application/zip', buffer: Buffer.from('remote-report') },
    ]);
    await page.locator('[data-testid="attachment-chip"][data-status="ready"]').waitFor();
    assert.ok(env.uploadedFiles[0]!.url.includes('deviceId=device-R'));

    // Expand environment panel and switch back to local device via SelectMenu.
    await page.locator('[data-testid="home-env-summary"]').click();
    await page.locator('[data-testid="new-session-device-select"]').click();
    await page.locator('[role="option"]').first().click();
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 0);

    // Remount NewSession on local device and verify local draft has no remote attachment.
    await page.goto(`${env.url}/?view=new-session`, { waitUntil: 'networkidle' });
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 0);

    const prompt = page.locator('[data-testid="home-prompt"]');
    await prompt.fill('Local only prompt');
    await page.locator('[data-testid="home-send"]').click();
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="home-prompt"]') as HTMLTextAreaElement)?.value ===
        '',
    );
    assert.equal(env.createdSessions.length, 1);
    assert.equal(env.createdSessions[0]!.text, 'Local only prompt');
    assert.equal(env.createdSessions[0]!.text.includes('/device-R/report.zip'), false);
  } finally {
    await browser.close();
    env.server.close();
  }
});

test('P1-2A: NewSession failed create preserves rawText + structured attachment; removing attachment prevents stale path', async () => {
  const env = await serveFixture({ failFirstCreate: true });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 900, height: 800 } });
    const page = await context.newPage();
    await page.goto(`${env.url}/?view=new-session`, { waitUntil: 'networkidle' });

    await page.locator('input[type="file"]').setInputFiles([
      {
        name: 'remove-after-fail.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from('fail-zip'),
      },
    ]);
    await page.locator('[data-testid="attachment-chip"][data-status="ready"]').waitFor();

    // First submit fails (500).
    await page.locator('[data-testid="home-send"]').click();
    await page.locator('.home-failed-send').waitFor();

    // Input remains empty (rawText was not polluted) and chip is still removable.
    assert.equal(await page.locator('[data-testid="home-prompt"]').inputValue(), '');
    await page.locator('[data-testid="attachment-remove"]').click();
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 0);
    const homeSendCount = await page.locator('[data-testid="home-send"]').count();
    if (homeSendCount > 0) {
      assert.equal(await page.locator('[data-testid="home-send"]').isDisabled(), true);
    } else {
      // Empty composer swaps send button for voice dictation button so submit is unavailable.
      assert.equal(homeSendCount, 0);
    }

    // Typing fresh text and submitting must not include the removed attachment path.
    await page.locator('[data-testid="home-prompt"]').fill('Fresh prompt without attachment');
    await page.locator('[data-testid="home-send"]').click();
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="home-prompt"]') as HTMLTextAreaElement)?.value ===
        '',
    );
    assert.equal(env.createdSessions.length, 1);
    assert.equal(env.createdSessions[0]!.text, 'Fresh prompt without attachment');
    assert.equal(env.createdSessions[0]!.text.includes('remove-after-fail.zip'), false);
  } finally {
    await browser.close();
    env.server.close();
  }
});

test('P1-2B & E3: Composer cancel restores rawText + attachment cleanly and English settlement uses English header', async () => {
  const env = await serveFixture({ delayMessagesMs: 400 });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 900, height: 800 } });
    const page = await context.newPage();
    await page.goto(`${env.url}/?view=composer&lang=en`, { waitUntil: 'networkidle' });

    await page
      .locator('input[type="file"]')
      .setInputFiles([
        { name: 'cancel-me.zip', mimeType: 'application/zip', buffer: Buffer.from('cancel-zip') },
      ]);
    await page.locator('[data-testid="attachment-chip"][data-status="ready"]').waitFor();

    // Submit pure attachment and cancel while pending.
    await page.locator('[data-testid="send"]').click();
    await page.locator('[data-testid="cancel-pending-send"]').waitFor();
    await page.locator('[data-testid="cancel-pending-send"]').click();

    // Restored draft keeps rawText empty and attachment chip intact.
    assert.equal(await page.locator('[data-testid="reply-input"]').inputValue(), '');
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 1);

    // Removing the attachment chip leaves empty input and send button disabled or replaced by voice button.
    await page.locator('[data-testid="attachment-remove"]').click();
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 0);
    assert.equal(await page.locator('[data-testid="reply-input"]').inputValue(), '');
    const replySendCount = await page.locator('[data-testid="send"]').count();
    if (replySendCount > 0) {
      assert.equal(await page.locator('[data-testid="send"]').isDisabled(), true);
    } else {
      assert.equal(replySendCount, 0);
    }

    // Upload again and let it settle in English locale; verify English header in sent draft.
    await page
      .locator('input[type="file"]')
      .setInputFiles([
        { name: 'english-check.zip', mimeType: 'application/zip', buffer: Buffer.from('en-zip') },
      ]);
    await page.locator('[data-testid="attachment-chip"][data-status="ready"]').waitFor();
    await page.locator('[data-testid="send"]').click();
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="attachment-chip"]').length === 0,
    );
    const sentDraftRaw = await page.evaluate(() => {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.includes('sent:')) return localStorage.getItem(k);
      }
      return null;
    });
    assert.ok(sentDraftRaw);
    assert.ok(sentDraftRaw.includes('Uploaded attachments:'));
    assert.equal(sentDraftRaw.includes('已上传附件：'), false);
  } finally {
    await browser.close();
    env.server.close();
  }
});

test('R2-P1A: explicit initialText (switch runtime) never inherits home draft or pending attachments, even after switching devices', async () => {
  const env = await serveFixture();
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 900, height: 800 } });
    const page = await context.newPage();

    // 1. Seed home draft with report.zip and leave it unsent, plus a stale pending creation with attachments.
    await page.goto(`${env.url}/?view=new-session`, { waitUntil: 'networkidle' });
    await page
      .locator('input[type="file"]')
      .setInputFiles([
        { name: 'report.zip', mimeType: 'application/zip', buffer: Buffer.from('home-report') },
      ]);
    await page.locator('[data-testid="attachment-chip"][data-status="ready"]').waitFor();
    await page.evaluate(() => {
      localStorage.setItem(
        'ai-pier.draft.new-session',
        JSON.stringify({
          agent: 'sample',
          cwd: '/tmp/pier-attach-ui',
          text: 'stale home text',
          images: [],
          attachments: [
            {
              key: 'att-pending-home',
              id: 'att-pending',
              name: 'pending-home.zip',
              path: '/mock/state/attachments/scope123/pending-home.zip',
              size: 42,
              mediaType: 'application/zip',
              sha256: 'b'.repeat(64),
            },
          ],
          requestId: '11111111-1111-4111-8111-111111111111',
        }),
      );
    });

    // 2. Open switch-runtime NewSession with explicit initialText.
    await page.goto(
      `${env.url}/?view=new-session&initialText=${encodeURIComponent('switch runtime only')}&seedNonce=2`,
      { waitUntil: 'networkidle' },
    );
    assert.equal(
      await page.locator('[data-testid="home-prompt"]').inputValue(),
      'switch runtime only',
    );
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 0);

    // Switch device to remote and back to local inside the seeded entry: must still not inherit report.zip.
    await page.locator('[data-testid="home-env-summary"]').click();
    await page.locator('[data-testid="new-session-device-select"]').click();
    await page.locator('[role="option"]').nth(1).click();
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 0);
    await page.locator('[data-testid="new-session-device-select"]').click();
    await page.locator('[role="option"]').first().click();
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 0);

    // Submit the switch-runtime session: request body must be clean initialText only.
    await page.locator('[data-testid="home-send"]').click();
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="home-prompt"]') as HTMLTextAreaElement)?.value ===
        '',
    );
    assert.equal(env.createdSessions.length, 1);
    assert.equal(env.createdSessions[0]!.text, 'switch runtime only');
    assert.equal(env.createdSessions[0]!.text.includes('Uploaded attachments:'), false);
    assert.equal(env.createdSessions[0]!.text.includes('report.zip'), false);
    assert.equal(env.createdSessions[0]!.text.includes('pending-home.zip'), false);

    // 3. Return to normal Home NewSession: original home draft attachment remains intact.
    await page.evaluate(() => localStorage.removeItem('ai-pier.draft.new-session'));
    await page.goto(`${env.url}/?view=new-session`, { waitUntil: 'networkidle' });
    await page.locator('[data-testid="attachment-chip"][data-status="ready"]').waitFor();
    const chipText = await page.locator('[data-testid="attachment-chip"]').textContent();
    assert.ok(chipText?.includes('report.zip'));
  } finally {
    await browser.close();
    env.server.close();
  }
});

test('R2-P1B: seeded switch-runtime entry handles new attachment failure + removal without polluting home draft', async () => {
  const env = await serveFixture({ failFirstCreate: true });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 900, height: 800 } });
    const page = await context.newPage();

    // Seed home draft with home-keep.zip.
    await page.goto(`${env.url}/?view=new-session`, { waitUntil: 'networkidle' });
    await page
      .locator('input[type="file"]')
      .setInputFiles([
        { name: 'home-keep.zip', mimeType: 'application/zip', buffer: Buffer.from('keep-me') },
      ]);
    await page.locator('[data-testid="attachment-chip"][data-status="ready"]').waitFor();

    // Enter seeded switch-runtime page, attach switch-temp.zip, fail first submit, remove chip, then retry.
    await page.goto(
      `${env.url}/?view=new-session&initialText=${encodeURIComponent('switch with file')}&seedNonce=3`,
      { waitUntil: 'networkidle' },
    );
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 0);
    await page.locator('input[type="file"]').setInputFiles([
      {
        name: 'switch-temp.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from('temp-switch'),
      },
    ]);
    await page.locator('[data-testid="attachment-chip"][data-status="ready"]').waitFor();

    await page.locator('[data-testid="home-send"]').click();
    await page.locator('.home-failed-send').waitFor();
    assert.equal(
      await page.locator('[data-testid="home-prompt"]').inputValue(),
      'switch with file',
    );

    await page.locator('[data-testid="attachment-remove"]').click();
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 0);

    await page.locator('[data-testid="home-send"]').click();
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="home-prompt"]') as HTMLTextAreaElement)?.value ===
        '',
    );
    assert.equal(env.createdSessions.length, 1);
    assert.equal(env.createdSessions[0]!.text, 'switch with file');
    assert.equal(env.createdSessions[0]!.text.includes('switch-temp.zip'), false);
    assert.equal(env.createdSessions[0]!.text.includes('home-keep.zip'), false);

    // Home draft remains untouched and still has home-keep.zip.
    await page.goto(`${env.url}/?view=new-session`, { waitUntil: 'networkidle' });
    await page.locator('[data-testid="attachment-chip"][data-status="ready"]').waitFor();
    const homeChipText = await page.locator('[data-testid="attachment-chip"]').textContent();
    assert.ok(homeChipText?.includes('home-keep.zip'));
    assert.equal(homeChipText?.includes('switch-temp.zip'), false);
  } finally {
    await browser.close();
    env.server.close();
  }
});

test('R3-P1A: in-page switch from switch-runtime back to Home via newSessionKey restores original home text and attachment', async () => {
  const env = await serveFixture();
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 900, height: 800 } });
    const page = await context.newPage();
    await page.goto(`${env.url}/?view=new-session-switch`, { waitUntil: 'networkidle' });

    // Save home draft text + report.zip without sending.
    await page.locator('[data-testid="home-prompt"]').fill('original home');
    await page
      .locator('input[type="file"]')
      .setInputFiles([
        { name: 'report.zip', mimeType: 'application/zip', buffer: Buffer.from('home-report') },
      ]);
    await page.locator('[data-testid="attachment-chip"][data-status="ready"]').waitFor();

    // Switch in-page to switch-runtime seeded entry (no reload).
    await page.locator('[data-testid="switch-to-seeded"]').click();
    assert.equal(
      await page.locator('[data-testid="home-prompt"]').inputValue(),
      'switch runtime only',
    );
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 0);

    // Switch back in-page to ordinary Home (simulating sidebar "New Chat").
    await page.locator('[data-testid="switch-to-home"]').click();
    await page.locator('[data-testid="attachment-chip"][data-status="ready"]').waitFor();
    assert.equal(await page.locator('[data-testid="home-prompt"]').inputValue(), 'original home');
    const chipText = await page.locator('[data-testid="attachment-chip"]').textContent();
    assert.ok(chipText?.includes('report.zip'));

    // Verify persisted home draft in localStorage was never overwritten.
    const storedHome = await page.evaluate(() =>
      localStorage.getItem('ai-pier.draft.home-composer'),
    );
    assert.ok(storedHome);
    const parsedHome = JSON.parse(storedHome) as {
      text: string;
      attachments?: Array<{ name: string }>;
    };
    assert.equal(parsedHome.text, 'original home');
    assert.equal(parsedHome.attachments?.[0]?.name, 'report.zip');
  } finally {
    await browser.close();
    env.server.close();
  }
});

test('R3-P1B: reused NewSession instance toggling initialText (including empty string) back to undefined never wipes home draft', async () => {
  const env = await serveFixture();
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 900, height: 800 } });
    const page = await context.newPage();
    await page.goto(`${env.url}/?view=new-session-switch&reuse=1`, { waitUntil: 'networkidle' });

    // Save pure-text home draft without sending.
    await page.locator('[data-testid="home-prompt"]').fill('keep my pure home draft');
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('ai-pier.draft.home-composer');
      return raw !== null && raw.includes('keep my pure home draft');
    });

    const waitPromptValue = (expected: string) =>
      page.waitForFunction(
        (exp) =>
          (document.querySelector('[data-testid="home-prompt"]') as HTMLTextAreaElement)?.value ===
          exp,
        expected,
      );

    // Toggle to seeded text on the SAME component instance, then back to undefined.
    await page.locator('[data-testid="switch-to-seeded"]').click();
    await waitPromptValue('switch runtime only');
    await page.locator('[data-testid="switch-to-home"]').click();
    await waitPromptValue('keep my pure home draft');

    // Toggle to empty-string initialText='' on the SAME instance, then back to undefined.
    await page.locator('[data-testid="switch-to-empty-seeded"]').click();
    await waitPromptValue('');
    await page.locator('[data-testid="switch-to-home"]').click();
    await waitPromptValue('keep my pure home draft');

    // Confirm localStorage home draft remained intact throughout.
    const storedHome = await page.evaluate(() =>
      localStorage.getItem('ai-pier.draft.home-composer'),
    );
    assert.ok(storedHome);
    const parsedHome = JSON.parse(storedHome) as { text: string };
    assert.equal(parsedHome.text, 'keep my pure home draft');
  } finally {
    await browser.close();
    env.server.close();
  }
});

test('QA1-D004: 501 node_upgrade_required failed attachment survives S->T->S switch, retries cleanly, and never pollutes ready draft or send payload', async () => {
  const env = await serveFixture();
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 900, height: 800 } });
    const page = await context.newPage();
    let uploadAttempts = 0;
    await page.route('**/api/sessions/*/attachments', async (route) => {
      uploadAttempts += 1;
      await route.fulfill({
        status: 501,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'node_upgrade_required',
            message: 'node_upgrade_required: 当前节点不支持附件上传，请升级节点',
          },
        }),
      });
    });

    await page.goto(`${env.url}/?view=composer-switch`, { waitUntil: 'networkidle' });

    // Select a PDF in Session S -> fails with HTTP 501 node_upgrade_required.
    await page.locator('input[type="file"]').setInputFiles([
      {
        name: 'qa26-unsupported.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4\n'),
      },
    ]);
    const errorChip = page.locator('[data-testid="attachment-chip"][data-status="error"]');
    await errorChip.waitFor();
    assert.equal(uploadAttempts, 1);
    assert.ok((await errorChip.getAttribute('title'))?.includes('node_upgrade_required'));

    // Switch S -> T: T must be completely clean.
    await page.locator('[data-testid="switch-session-t"]').click();
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 0);

    // Switch T -> S: error chip, filename, error reason, and retry button are all restored.
    await page.locator('[data-testid="switch-session-s"]').click();
    await errorChip.waitFor();
    assert.ok((await errorChip.textContent())?.includes('qa26-unsupported.pdf'));
    assert.ok((await errorChip.getAttribute('title'))?.includes('node_upgrade_required'));

    // Click Retry -> fires a second POST attempt and stays in error state.
    await page.locator('[data-testid="attachment-retry"]').click();
    await page.waitForFunction(() => {
      const chip = document.querySelector('[data-testid="attachment-chip"]');
      return chip?.getAttribute('data-status') === 'error';
    });
    assert.equal(uploadAttempts, 2);

    // Verify localStorage ready draft contains NO failed attachment.
    const storedDrafts = await page.evaluate(() => {
      const out: Record<string, string | null> = {};
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.startsWith('ai-pier.draft.')) out[k] = localStorage.getItem(k);
      }
      return out;
    });
    for (const val of Object.values(storedDrafts)) {
      assert.equal(val?.includes('qa26-unsupported.pdf') ?? false, false);
    }

    // Remove error chip cleanly.
    await page.locator('[data-testid="attachment-remove"]').click();
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 0);
  } finally {
    await browser.close();
    env.server.close();
  }
});

test('QA1-D004: Composer renders normally and preserves failed attachment across S->T->S when window.sessionStorage getter throws SecurityError', async () => {
  const env = await serveFixture();
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 900, height: 800 } });
    const page = await context.newPage();
    const pageErrors: Error[] = [];
    page.on('pageerror', (err) => pageErrors.push(err));
    await page.addInitScript(() => {
      Object.defineProperty(window, 'sessionStorage', {
        configurable: true,
        get() {
          throw new DOMException('Blocked by sandbox policy', 'SecurityError');
        },
      });
    });
    await page.route('**/api/sessions/*/attachments', async (route) => {
      await route.fulfill({
        status: 501,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'node_upgrade_required',
            message: 'node_upgrade_required: 当前节点不支持附件上传，请升级节点',
          },
        }),
      });
    });

    await page.goto(`${env.url}/?view=composer-switch`, { waitUntil: 'networkidle' });
    assert.equal(pageErrors.length, 0, 'Restricted sessionStorage must not crash Composer');

    await page.locator('input[type="file"]').setInputFiles([
      {
        name: 'sandboxed-501.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4\n'),
      },
    ]);
    const errorChip = page.locator('[data-testid="attachment-chip"][data-status="error"]');
    await errorChip.waitFor();

    await page.locator('[data-testid="switch-session-t"]').click();
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 0);

    await page.locator('[data-testid="switch-session-s"]').click();
    await errorChip.waitFor();
    assert.ok((await errorChip.textContent())?.includes('sandboxed-501.pdf'));
    assert.equal(pageErrors.length, 0);
  } finally {
    await browser.close();
    env.server.close();
  }
});

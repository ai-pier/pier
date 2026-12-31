import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { Presentation, TurnFailureLink } from '@ai-pier/core';

const reactDir = resolve(import.meta.dirname, '..');

type NoticePresentation = Extract<Presentation, { kind: 'notice' }>;

interface SsrHarness {
  renderNotice: (
    notice: NoticePresentation,
    text: string,
    options?: { isEn?: boolean; defaultOpen?: boolean },
  ) => string;
  renderActionLinks: (links: readonly TurnFailureLink[], options?: { isEn?: boolean }) => string;
}

async function createSsrHarness(): Promise<{
  harness: SsrHarness;
  cleanup: () => Promise<void>;
}> {
  const workDir = await mkdtemp(join(tmpdir(), 'pier-notice-action-links-'));
  const outFile = join(workDir, 'notice-harness.mjs');
  const contents = `
    import { renderToStaticMarkup } from 'react-dom/server';
    import { Notice, FailureActionLinks } from './src/flow/NoticeCard.tsx';

    export function renderNotice(notice, text, options = {}) {
      return renderToStaticMarkup(
        <Notice
          notice={notice}
          text={text}
          isEn={options.isEn ?? false}
          defaultOpen={options.defaultOpen ?? false}
        />,
      );
    }

    export function renderActionLinks(links, options = {}) {
      return renderToStaticMarkup(
        <FailureActionLinks links={links} isEn={options.isEn ?? false} />,
      );
    }
  `;

  await build({
    stdin: { contents, resolveDir: reactDir, loader: 'tsx' },
    outfile: outFile,
    absWorkingDir: reactDir,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    banner: {
      js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`,
    },
  });

  const harness = (await import(pathToFileURL(outFile).href)) as SsrHarness;
  return {
    harness,
    cleanup: () => rm(workDir, { recursive: true, force: true }),
  };
}

test('Notice infers quota actions only from explicit labels or billing path segments', async (t) => {
  const { harness, cleanup } = await createSsrHarness();
  t.after(cleanup);
  const root = 'https://example.com/';
  for (const path of ['pricing', 'explanation', 'details?from=quota', 'planet']) {
    assert.match(harness.renderActionLinks([{ url: root + path }]), /打开链接/);
  }
  assert.match(harness.renderActionLinks([{ url: root + 'account/billing?x=1' }]), /查看额度/);
  assert.match(
    harness.renderActionLinks([{ url: root + 'pricing', label: 'Manage billing' }]),
    /查看额度/,
  );
  assert.match(
    harness.renderActionLinks([{ url: root + 'plans' }], { isEn: true }),
    /Manage quota/,
  );
});

test('Notice renders clickable action links, copy controls, highlighted detail URLs, and rejects unsafe protocols', async (t) => {
  const { harness, cleanup } = await createSsrHarness();
  t.after(cleanup);

  const verificationNotice: NoticePresentation = {
    kind: 'notice',
    title: '账号需要验证，请在 Antigravity 中完成验证后重发',
    status: 'failed',
    links: [
      {
        url: 'https://accounts.google.com/v3/signin/continue?plt=sample_token&flowName=GlifWebSignIn',
        label: 'Verify your account',
      },
      {
        url: 'https://support.example.com/appeal?case=9',
        label: 'Submit appeal',
      },
      {
        url: 'https://support.google.com/accounts?p=example_help',
        label: 'Learn more',
      },
    ],
    detail: {
      code: 403,
      reason: 'VALIDATION_REQUIRED',
      validation_url:
        'https://accounts.google.com/v3/signin/continue?plt=sample_token&flowName=GlifWebSignIn',
      learn_more_url: 'https://support.google.com/accounts?p=example_help',
    },
  };

  const zhHtml = harness.renderNotice(verificationNotice, 'Verification Required', {
    isEn: false,
    defaultOpen: true,
  });
  assert.match(zhHtml, /账号需要验证，请在 Antigravity 中完成验证后重发/);
  assert.match(zhHtml, /前往验证/);
  assert.match(zhHtml, /提交申诉/);
  assert.match(zhHtml, /了解更多/);
  assert.match(zhHtml, /accounts\.google\.com/);
  assert.match(zhHtml, /support\.google\.com/);
  assert.match(zhHtml, /target="_blank"/);
  assert.match(zhHtml, /rel="noopener noreferrer"/);
  assert.match(zhHtml, /复制链接/);
  assert.match(
    zhHtml,
    /<a class="flow-detail-link" href="https:\/\/accounts\.google\.com\/v3\/signin\/continue\?plt=sample_token&amp;flowName=GlifWebSignIn" target="_blank" rel="noopener noreferrer"/,
  );

  const enHtml = harness.renderNotice(verificationNotice, 'Verification Required', {
    isEn: true,
    defaultOpen: false,
  });
  assert.match(enHtml, /Verify your account/);
  assert.match(enHtml, /Submit appeal/);
  assert.match(enHtml, /Copy/);

  // XSS protocols must never render as clickable links.
  const xssHtml = harness.renderActionLinks([
    { url: 'javascript:alert(1)', label: 'Click evil' },
    { url: 'data:text/html,<script>alert(1)</script>', label: 'Data evil' },
    { url: 'file:///etc/passwd', label: 'File evil' },
  ]);
  assert.equal(xssHtml, '');

  // Fallback extraction from notice.detail when notice.links is absent.
  const fallbackHtml = harness.renderNotice(
    {
      kind: 'notice',
      title: '账号需要验证，请在 Antigravity 中完成验证后重发',
      status: 'failed',
      detail: {
        code: 403,
        reason: 'VALIDATION_REQUIRED',
        validation_url: 'https://verify.example.com/start?api_key=leak_me&flow=1',
      },
    },
    'Verification Required',
    { isEn: false, defaultOpen: true },
  );
  assert.match(fallbackHtml, /href="https:\/\/verify\.example\.com\/start\?flow=1"/);
  assert.doesNotMatch(fallbackHtml, /leak_me/);
});

test('Notice failure card renders with zero horizontal overflow at 390px in light and dark themes', async (t) => {
  const fixtureSource = `
    import { createRoot } from 'react-dom/client';
    import './src/primitives.css';
    import './src/flow.css';
    import { Notice } from './src/flow/NoticeCard.tsx';

    const longHost = 'very-long-account-verification-subdomain.accounts.example-provider.invalid';
    const longUrl = 'https://' + longHost + '/v3/signin/continue?plt=' + 'a'.repeat(140) + '&flowName=GlifWebSignIn';
    const notice = {
      kind: 'notice',
      title: '账号需要验证，请在 Antigravity 中完成验证后重发',
      status: 'failed',
      links: [
        { url: longUrl, label: 'Verify your account' },
        { url: 'https://support.example.com/accounts?p=verification_help_guide', label: 'Learn more' },
      ],
      detail: {
        code: 403,
        reason: 'VALIDATION_REQUIRED',
        validation_url: longUrl,
        learn_more_url: 'https://support.example.com/accounts?p=verification_help_guide',
      },
    };

    createRoot(document.getElementById('root')!).render(
      <div data-pier-ui="" style={{ padding: '12px', maxWidth: '100%' }}>
        <Notice notice={notice} text="Verification Required" isEn={false} defaultOpen={true} />
      </div>,
    );
  `;

  const bundle = await build({
    stdin: { contents: fixtureSource, resolveDir: reactDir, loader: 'tsx' },
    bundle: true,
    jsx: 'automatic',
    format: 'esm',
    outdir: 'out',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
  });
  const assets = new Map(
    bundle.outputFiles.map((file) => ['/' + basename(file.path), file.contents]),
  );

  const pageHtml = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/stdin.css">
<style>
  html, body, #root { margin: 0; padding: 0; width: 100%; background: var(--pier-surface, #ffffff); }
</style>
<div id="root"></div>
<script type="module" src="/stdin.js"></script>`;

  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(pageHtml);
      return;
    }
    const asset = assets.get(path);
    if (asset) {
      res
        .writeHead(200, { 'Content-Type': path.endsWith('.css') ? 'text/css' : 'text/javascript' })
        .end(asset);
      return;
    }
    res.writeHead(404).end('not found');
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  t.after(() => browser.close());

  for (const theme of ['light', 'dark'] as const) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.evaluate((mode) => {
      if (mode === 'dark') {
        document.documentElement.setAttribute('data-theme', 'dark');
        document.documentElement.setAttribute('data-pier-theme', 'dark');
      } else {
        document.documentElement.removeAttribute('data-theme');
        document.documentElement.removeAttribute('data-pier-theme');
      }
    }, theme);

    await page.locator('[data-testid="failure-action-link"]').first().waitFor({ state: 'visible' });

    const metrics = await page.evaluate(() => {
      const items = [...document.querySelectorAll('[data-testid="failure-action-link-item"]')];
      const links = [...document.querySelectorAll('[data-testid="failure-action-link"]')];
      const detailLinks = [...document.querySelectorAll('.flow-detail-link')];
      const maxRight = Math.max(
        ...items.map((el) => el.getBoundingClientRect().right),
        ...links.map((el) => el.getBoundingClientRect().right),
        ...detailLinks.map((el) => el.getBoundingClientRect().right),
      );
      const firstAnchor = links[0] as HTMLAnchorElement | undefined;
      return {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        maxRight,
        linkCount: links.length,
        detailLinkCount: detailLinks.length,
        target: firstAnchor?.target ?? '',
        rel: firstAnchor?.rel ?? '',
        anchorColor: firstAnchor ? getComputedStyle(firstAnchor).color : '',
      };
    });

    assert.equal(metrics.linkCount, 2, `${theme}: expected 2 action links`);
    assert.ok(metrics.detailLinkCount >= 2, `${theme}: expected highlighted detail URLs`);
    assert.equal(metrics.target, '_blank');
    assert.equal(metrics.rel, 'noopener noreferrer');
    assert.ok(
      metrics.scrollWidth <= metrics.clientWidth + 1,
      `${theme} overflowed 390px viewport: scrollWidth=${metrics.scrollWidth}, clientWidth=${metrics.clientWidth}`,
    );
    assert.ok(
      metrics.maxRight <= 390.5,
      `${theme} link element exceeded 390px viewport: maxRight=${metrics.maxRight}`,
    );
    assert.ok(metrics.anchorColor.startsWith('rgb'), `${theme} link color should resolve`);

    await context.close();
  }
});

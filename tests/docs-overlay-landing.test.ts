import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { topologyFlowHops, topologyNodes } from '../apps/web/src/docs-site/arch-data-topology.ts';
import {
  docCatalog,
  docGroups,
  journeyCards,
  mergeDocCatalog,
  mergeDocGroups,
  mergeJourneyCards,
  mergeShowcaseFeatures,
  mergeTopologyFlowHops,
  mergeTopologyNodes,
  sanitizeDocsOverlay,
  showcaseFeatures,
  type DocsOverlayManifest,
} from '../apps/web/src/docs-site/catalog.ts';

const webDir = fileURLToPath(new URL('../apps/web/', import.meta.url));
const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

test('sanitizeDocsOverlay enforces allowlists, reserved-key stripping, and hidden-doc visibility parity', () => {
  const malicious = JSON.parse(
    `{
      "hiddenDocSlugs": ["zero-server-tailscale", "zero-server-tailscale", "not-a-doc", "../x"],
      "landingOverrides": {
        "quickStartSubtitle": { "zh": "自定义快速上手副标题", "en": "Custom quick-start subtitle" },
        "journeySubtitle": { "zh": "自定义场景副标题", "en": "Custom journey subtitle" },
        "journeyCards": {
          "multi-device": {
            "tag": { "zh": "多机互联", "en": "Multi-Device" },
            "title": { "zh": "局域网与中心化配对", "en": "LAN & Hub Pairing" },
            "desc": { "zh": "统一多机协同说明", "en": "Unified multi-device collaboration" },
            "bullets": { "zh": ["要点 A", "要点 B"], "en": ["Point A", "Point B"] },
            "slug": "multi-device"
          },
          "pier-world": {
            "slug": "zero-server-tailscale",
            "title": { "zh": "保留标题丢弃隐藏链接", "en": "Keep title drop hidden slug" }
          },
          "wrong-id": { "title": { "zh": "未知卡片", "en": "Unknown card" } },
          "constructor": { "title": { "zh": "污染", "en": "Pollute" } }
        },
        "showcaseFeatures": {
          "multi-device-context": {
            "title": { "zh": "跨机 @session 直供", "en": "Cross-Machine @session Handoff" },
            "primaryCta": { "label": { "zh": "查看多机文档 →", "en": "Multi-Device Docs →" }, "slug": "multi-device" }
          },
          "parallel-matters": {
            "primaryCta": { "label": { "zh": "隐藏目标", "en": "Hidden target" }, "slug": "zero-server-tailscale" }
          },
          "nonexistent-feature": { "title": { "zh": "无效", "en": "Invalid" } }
        },
        "topologyNodes": {
          "wss-tunnel": {
            "subtitle": { "zh": "证书固定出站 WSS 通道", "en": "Pinned Outbound WSS Tunnel" },
            "protocolTags": ["Pinned TLS", "JSON-RPC"],
            "highlights": { "zh": ["纯出站连接"], "en": ["Outbound only"] },
            "docSlug": "multi-device",
            "docLabel": { "zh": "查看多机指南 →", "en": "Read Multi-Device Guide →" }
          },
          "hub": {
            "__proto__": { "polluted": true },
            "subtitle": { "zh": "含保留键应整条丢弃", "en": "Drop reserved key patch" }
          }
        },
        "topologyFlowHops": {
          "hop-3": {
            "edgeNote": { "zh": "通过出站证书固定 WSS 透传", "en": "Traverses pinned outbound WSS" }
          },
          "hop-99": { "edgeNote": { "zh": "无效", "en": "Invalid" } }
        }
      }
    }`,
  ) as unknown;

  const manifest = sanitizeDocsOverlay(malicious);
  assert.ok(manifest !== null);
  assert.deepEqual(manifest.hiddenDocSlugs, ['zero-server-tailscale']);
  assert.equal(manifest.landingOverrides?.quickStartSubtitle?.en, 'Custom quick-start subtitle');
  assert.equal(manifest.landingOverrides?.journeyCards?.['multi-device']?.slug, 'multi-device');
  assert.equal(manifest.landingOverrides?.journeyCards?.['pier-world']?.slug, undefined);
  assert.equal(
    manifest.landingOverrides?.journeyCards?.['pier-world']?.title?.en,
    'Keep title drop hidden slug',
  );
  assert.equal(manifest.landingOverrides?.journeyCards?.['wrong-id'], undefined);
  assert.equal(Object.hasOwn(manifest.landingOverrides?.journeyCards ?? {}, 'constructor'), false);
  assert.equal(manifest.landingOverrides?.showcaseFeatures?.['parallel-matters'], undefined);
  assert.equal(manifest.landingOverrides?.showcaseFeatures?.['nonexistent-feature'], undefined);
  assert.equal(manifest.landingOverrides?.topologyNodes?.hub, undefined);
  assert.equal(manifest.landingOverrides?.topologyFlowHops?.['hop-99'], undefined);

  // Attempting to hide every built-in doc without extraDocs is dropped cleanly
  const hideAll = sanitizeDocsOverlay({
    hiddenDocSlugs: docCatalog.map((d) => d.slug),
  });
  assert.equal(hideAll?.hiddenDocSlugs, undefined);
});

test('mergeDocCatalog, mergeDocGroups, and landing merge helpers preserve defaults without overlay and apply overrides cleanly', () => {
  assert.equal(mergeDocCatalog(null), docCatalog);
  assert.equal(mergeDocGroups(null), docGroups);
  assert.equal(mergeJourneyCards(journeyCards, null), journeyCards);
  assert.equal(mergeShowcaseFeatures(showcaseFeatures, null), showcaseFeatures);
  assert.equal(mergeTopologyNodes(topologyNodes, null), topologyNodes);
  assert.equal(mergeTopologyFlowHops(topologyFlowHops, null), topologyFlowHops);

  const singleHidden: DocsOverlayManifest = { hiddenDocSlugs: ['zero-server-tailscale'] };
  const catalog1 = mergeDocCatalog(singleHidden);
  assert.equal(
    catalog1.some((d) => d.slug === 'zero-server-tailscale'),
    false,
  );
  assert.equal(
    mergeDocGroups(singleHidden).some((g) => g.id === 'multidevice'),
    true,
  );

  const groupHidden: DocsOverlayManifest = {
    hiddenDocSlugs: ['multi-device', 'zero-server-tailscale'],
  };
  assert.equal(
    mergeDocGroups(groupHidden).some((g) => g.id === 'multidevice'),
    false,
  );

  const overlay: DocsOverlayManifest = {
    landingOverrides: {
      journeyCards: { 'pier-world': { title: { zh: '定制 2.5D', en: 'Custom 2.5D' } } },
      showcaseFeatures: {
        'multi-device-context': { title: { zh: '定制多机标题', en: 'Custom Multi-Device Title' } },
      },
      topologyNodes: { 'wss-tunnel': { docSlug: 'multi-device', protocolTags: ['Pinned WSS'] } },
      topologyFlowHops: { 'hop-3': { edgeNote: { zh: '定制跳点说明', en: 'Custom hop note' } } },
    },
  };

  assert.equal(
    mergeJourneyCards(journeyCards, overlay).find((c) => (c.id ?? c.slug) === 'pier-world')?.title
      .en,
    'Custom 2.5D',
  );
  assert.equal(
    mergeShowcaseFeatures(showcaseFeatures, overlay).find((f) => f.id === 'multi-device-context')
      ?.title.zh,
    '定制多机标题',
  );
  assert.equal(
    mergeTopologyNodes(topologyNodes, overlay).find((n) => n.id === 'wss-tunnel')?.docSlug,
    'multi-device',
  );
  assert.equal(
    mergeTopologyFlowHops(topologyFlowHops, overlay).find((h) => h.id === 'hop-3')?.edgeNote.zh,
    '定制跳点说明',
  );
});

test('build-overlay loadDocsOverlay enforces strict fail-closed validation on typos, duplicates, unknown IDs, reserved keys, empty patches & hiding all docs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-pier-overlay-landing-validate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { loadDocsOverlay, BUILTIN_DOC_SOURCES } = (await import(
    new URL('../apps/web/build-overlay.mjs', import.meta.url).href
  )) as {
    loadDocsOverlay: (path: string) => Promise<{ manifest: DocsOverlayManifest }>;
    BUILTIN_DOC_SOURCES: Record<string, { zh: string; en: string }>;
  };

  await writeFile(join(dir, 'custom.md'), '# Custom\n');
  const writeCase = async (name: string, rawJson: string) => {
    const file = join(dir, `${name}.json`);
    await writeFile(file, rawJson);
    return file;
  };

  // Duplicate hiddenDocSlugs
  await assert.rejects(
    async () =>
      loadDocsOverlay(
        await writeCase('dup-hidden', JSON.stringify({ hiddenDocSlugs: ['api', 'api'] })),
      ),
    /Duplicate doc slug "api"/,
  );
  // Unknown slug in hiddenDocSlugs
  await assert.rejects(
    async () =>
      loadDocsOverlay(
        await writeCase('unknown-hidden', JSON.stringify({ hiddenDocSlugs: ['not-a-doc'] })),
      ),
    /not a known built-in doc slug/,
  );
  // Hiding every built-in doc with zero extraDocs
  await assert.rejects(
    async () =>
      loadDocsOverlay(
        await writeCase(
          'hide-all',
          JSON.stringify({ hiddenDocSlugs: Object.keys(BUILTIN_DOC_SOURCES) }),
        ),
      ),
    /cannot hide every document/,
  );
  // Conflict with extraDocs
  await assert.rejects(
    async () =>
      loadDocsOverlay(
        await writeCase(
          'conflict-extra',
          JSON.stringify({
            extraDocs: [
              { slug: 'custom-guide', group: 'start', title: 'Custom', files: './custom.md' },
            ],
            hiddenDocSlugs: ['custom-guide'],
          }),
        ),
      ),
    /conflicts with an extraDocs slug/,
  );
  // Unknown top-level key typo in landingOverrides
  await assert.rejects(
    async () =>
      loadDocsOverlay(
        await writeCase(
          'typo-top',
          JSON.stringify({ landingOverrides: { journeySubtitel: 'typo' } }),
        ),
      ),
    /landingOverrides\.journeySubtitel/,
  );
  // Unknown nested key in topologyNodes patch
  await assert.rejects(
    async () =>
      loadDocsOverlay(
        await writeCase(
          'typo-nested',
          JSON.stringify({ landingOverrides: { topologyNodes: { hub: { title: 'nope' } } } }),
        ),
      ),
    /landingOverrides\.topologyNodes\.hub\.title/,
  );
  // Unknown built-in card/feature/node/hop IDs
  await assert.rejects(
    async () =>
      loadDocsOverlay(
        await writeCase(
          'unknown-card-id',
          JSON.stringify({ landingOverrides: { journeyCards: { 'wrong-id': { title: 'X' } } } }),
        ),
      ),
    /landingOverrides\.journeyCards\.wrong-id/,
  );
  // Root-level reserved prototype keys (__proto__, constructor, prototype) fail closed
  for (const reserved of ['__proto__', 'constructor', 'prototype'] as const) {
    await assert.rejects(
      async () =>
        loadDocsOverlay(
          await writeCase(
            `root-${reserved}`,
            `{"${reserved}":{"polluted":true},"siteBadge":"Test"}`,
          ),
        ),
      new RegExp(`manifest\\.${reserved}.*reserved prototype property name`),
    );
  }
  // Empty / whitespace-only overlay markdown files fail closed at build time
  await writeFile(join(dir, 'empty.md'), '   \n\t\n');
  await assert.rejects(
    async () =>
      loadDocsOverlay(
        await writeCase(
          'empty-md',
          JSON.stringify({
            extraDocs: [{ slug: 'empty-doc', group: 'start', title: 'Empty', files: './empty.md' }],
          }),
        ),
      ),
    /must not be empty/,
  );
  // Reserved prototype keys (__proto__, constructor, prototype) in nested objects
  await assert.rejects(
    async () =>
      loadDocsOverlay(
        await writeCase(
          'proto-key',
          '{"landingOverrides":{"topologyNodes":{"__proto__":{"subtitle":"x"}}}}',
        ),
      ),
    /reserved prototype property name/,
  );
  await assert.rejects(
    async () =>
      loadDocsOverlay(
        await writeCase(
          'nested-constructor',
          '{"landingOverrides":{"quickStartSubtitle":{"zh":"ok","constructor":"bad"}}}',
        ),
      ),
    /reserved prototype property name/,
  );
  // Empty patch object {}
  await assert.rejects(
    async () =>
      loadDocsOverlay(
        await writeCase(
          'empty-patch',
          JSON.stringify({ landingOverrides: { topologyNodes: { hub: {} } } }),
        ),
      ),
    /must not be an empty object/,
  );
  // Hidden slug referenced by extraQuickStartTabs or landingOverrides
  await assert.rejects(
    async () =>
      loadDocsOverlay(
        await writeCase(
          'tab-hidden',
          JSON.stringify({
            hiddenDocSlugs: ['zero-server-tailscale'],
            extraQuickStartTabs: [
              { id: 'custom-tab', label: 'T', code: 'echo 1', docSlug: 'zero-server-tailscale' },
            ],
          }),
        ),
      ),
    /extraQuickStartTabs\[0\]\.docSlug/,
  );
  await assert.rejects(
    async () =>
      loadDocsOverlay(
        await writeCase(
          'topo-hidden',
          JSON.stringify({
            hiddenDocSlugs: ['zero-server-tailscale'],
            landingOverrides: {
              topologyNodes: { 'wss-tunnel': { docSlug: 'zero-server-tailscale' } },
            },
          }),
        ),
      ),
    /landingOverrides\.topologyNodes\.wss-tunnel\.docSlug/,
  );
});

test(
  'static export emits zero dead links when plugins & tailscale are hidden, and Chromium verifies versioned fetch, hidden-link GitHub fallback, URL normalization & mismatch alert',
  { timeout: 120_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'ai-pier-overlay-e2e-full-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    // Extra doc referencing visible & hidden built-in docs via both relative & root-absolute paths
    await writeFile(
      join(dir, 'extra-guide.md'),
      [
        '# Extra Guide',
        '',
        '- Visible doc: [Multi Device](./multi-device.md)',
        '- Visible root doc: [API](/docs/api.md)',
        '- Hidden ZH doc with anchor: [Tailscale](./zero-server-tailscale.md#setup)',
        '- Hidden EN doc: [Tailscale EN](./zero-server-tailscale.en.md)',
        '- Hidden plugins doc: [Plugins](../docs/plugins.md)',
        '- Hidden root-absolute EN doc with anchor: [Plugins Root](/docs/plugins.en.md#intro)',
      ].join('\n'),
    );

    const overlayFile = join(dir, 'overlay.json');
    const outDir = join(dir, 'site');
    await writeFile(
      overlayFile,
      JSON.stringify({
        hiddenDocSlugs: ['quick-start', 'plugins', 'zero-server-tailscale'],
        extraDocs: [
          {
            slug: 'extra-guide',
            group: 'start',
            title: { zh: '扩展指南', en: 'Extra Guide' },
            files: './extra-guide.md',
          },
        ],
        landingOverrides: {
          quickStartSubtitle: {
            zh: '定制开箱副标题：支持局域网与私有 Hub',
            en: 'Custom quick-start subtitle: LAN and private Hub ready',
          },
          journeyCards: {
            'multi-device': {
              title: { zh: '多机联邦与局域网直连', en: 'Multi-Device Hub & LAN Pairing' },
              slug: 'multi-device',
            },
          },
          topologyFlowHops: {
            'hop-3': {
              edgeNote: { zh: '经出站证书固定 WSS 透传至目标设备', en: 'Pinned outbound WSS' },
            },
          },
        },
      }),
    );

    execFileSync(
      process.execPath,
      [
        join(webDir, 'build.mjs'),
        '--showcase',
        '--no-sourcemaps',
        '--docs-overlay',
        overlayFile,
        outDir,
      ],
      { cwd: webDir, stdio: 'pipe' },
    );

    // P1-2: Verify llms.txt & static markdown have zero dead links
    const llmsTxt = await readFile(join(outDir, 'llms.txt'), 'utf8');
    assert.equal(
      llmsTxt.includes('docs/plugins.md'),
      false,
      'llms.txt must omit hidden plugins.md',
    );
    assert.equal(llmsTxt.includes('docs/plugins.en.md'), false);
    assert.equal(llmsTxt.includes('zero-server-tailscale'), false);
    assert.equal(llmsTxt.includes('extra-guide'), true);

    await assert.rejects(() => access(join(outDir, 'docs/plugins.md')));
    await assert.rejects(() => access(join(outDir, 'docs/zero-server-tailscale.md')));

    const extraOut = await readFile(join(outDir, 'docs/extra-guide.md'), 'utf8');
    assert.ok(extraOut.includes('(/docs/multi-device.md)'));
    assert.ok(extraOut.includes('(/docs/api.md)'));
    assert.ok(
      extraOut.includes(
        '(https://github.com/ai-pier/pier/blob/main/docs/zero-server-tailscale.md#setup)',
      ),
    );
    assert.ok(
      extraOut.includes(
        '(https://github.com/ai-pier/pier/blob/main/docs/zero-server-tailscale.en.md)',
      ),
    );
    assert.ok(extraOut.includes('(https://github.com/ai-pier/pier/blob/main/docs/plugins.md)'));
    assert.ok(
      extraOut.includes('(https://github.com/ai-pier/pier/blob/main/docs/plugins.en.md#intro)'),
    );

    const emittedOverlay = JSON.parse(
      await readFile(join(outDir, 'docs-overlay.json'), 'utf8'),
    ) as DocsOverlayManifest;
    const indexHtml = await readFile(join(outDir, 'index.html'), 'utf8');
    const versionMatch = /<meta name="pier-docs-version" content="([a-z0-9_-]+)" \/>/i.exec(
      indexHtml,
    );
    assert.ok(versionMatch?.[1], 'index.html must emit pier-docs-version meta tag');
    const expectedVersion = versionMatch[1];
    assert.equal(
      emittedOverlay.docsVersion,
      expectedVersion,
      'docs-overlay.json must carry the same-generation docsVersion fingerprint',
    );

    // P1-3 & P1-4: Real Chromium verification (normal + hidden CTA fallback + overlay 404/stale/empty-body)
    let overlayMode: 'normal' | '404' | 'stale' = 'normal';
    let emptyBundleApi = false;
    const requestedUrls: string[] = [];
    const server = createServer(async (req, res) => {
      const rawUrl = req.url ?? '/';
      requestedUrls.push(rawUrl);
      const urlPath = rawUrl.split('?')[0]!;
      if (urlPath === '/docs-overlay.json' && overlayMode === '404') {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      if (urlPath === '/docs-overlay.json' && overlayMode === 'stale') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ siteBadge: { zh: '旧缓存', en: 'Stale Cache' } }));
        return;
      }
      if (urlPath === '/docs-bundle.json' && emptyBundleApi) {
        const rawBundle = JSON.parse(
          await readFile(join(outDir, 'docs-bundle.json'), 'utf8'),
        ) as Record<string, { zh: string; en: string }>;
        rawBundle.api = { zh: '   ', en: '   ' };
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(rawBundle));
        return;
      }
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      try {
        const content = await readFile(join(outDir, rel));
        res.writeHead(200, {
          'content-type': MIME_BY_EXT[extname(rel).toLowerCase()] ?? 'application/octet-stream',
        });
        res.end(content);
      } catch {
        res.writeHead(404);
        res.end('Not found');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

    // 1. Direct visit to hidden #docs/zero-server-tailscale falls back to first visible doc AND normalizes URL
    await page.goto(`${baseUrl}/?lang=zh#docs/zero-server-tailscale`, { waitUntil: 'networkidle' });
    await page.locator('.docs-prose').waitFor();
    assert.match(
      page.url(),
      /#docs\/zero-intrusion$/,
      'Hidden hash must normalize to first visible doc',
    );
    assert.equal(
      await page.getByTestId('nav-quick-start').getAttribute('href'),
      '/?lang=zh#docs/zero-intrusion',
      'Quick Start nav must point to first visible doc when quick-start is hidden',
    );
    assert.ok(
      requestedUrls.includes(`/docs-overlay.json?v=${expectedVersion}`),
      'docs-overlay.json must include same-generation ?v= query',
    );
    assert.ok(
      requestedUrls.includes(`/docs-bundle.json?v=${expectedVersion}`),
      'docs-bundle.json must include same-generation ?v= query',
    );

    // 2. Hidden relative .md links inside multi-device render as external canonical GitHub links
    await page.goto(`${baseUrl}/?lang=zh#docs/multi-device`, { waitUntil: 'networkidle' });
    await page.locator('.docs-prose').waitFor();
    const hiddenLinkAttrs = await page.evaluate(() => {
      const links = [...document.querySelectorAll<HTMLAnchorElement>('.docs-prose a')];
      return links
        .filter((a) => a.href.includes('zero-server-tailscale'))
        .map((a) => ({ href: a.href, target: a.target, rel: a.rel }));
    });
    assert.ok(hiddenLinkAttrs.length > 0, 'multi-device must contain link to hidden tailscale doc');
    for (const link of hiddenLinkAttrs) {
      assert.match(
        link.href,
        /^https:\/\/github\.com\/ai-pier\/pier\/blob\/main\/docs\/zero-server-tailscale\.md/,
      );
      assert.equal(link.target, '_blank');
      assert.equal(link.rel, 'noopener noreferrer');
    }

    // 3. Topology inspector degrades un-overridden hidden docSlug CTA to canonical GitHub external link
    await page.goto(`${baseUrl}/?lang=zh#architecture/topology`, { waitUntil: 'networkidle' });
    await page.getByTestId('arch-topo-node-wss-tunnel').click();
    const extCta = page.getByTestId('arch-doc-external-link');
    await extCta.waitFor();
    assert.equal(
      await extCta.getAttribute('href'),
      'https://github.com/ai-pier/pier/blob/main/docs/zero-server-tailscale.md',
    );
    assert.equal(await extCta.getAttribute('target'), '_blank');

    // 3b. Homepage cards, packageMatrix & BuildAde CTAs degrade hidden 'plugins' doc to canonical GitHub external link
    await page.goto(`${baseUrl}/?lang=zh`, { waitUntil: 'networkidle' });
    const pluginsJourney = page.getByTestId('journey-plugins');
    await pluginsJourney.waitFor();
    assert.equal(await pluginsJourney.evaluate((el) => el.tagName), 'A');
    assert.equal(
      await pluginsJourney.getAttribute('href'),
      'https://github.com/ai-pier/pier/blob/main/docs/plugins.md',
    );
    assert.equal(await pluginsJourney.getAttribute('target'), '_blank');
    const pkgPluginsLink = page.getByTestId('pkg-row-@ai-pier/plugin-matters').locator('a');
    assert.equal(
      await pkgPluginsLink.getAttribute('href'),
      'https://github.com/ai-pier/pier/blob/main/docs/plugins.md',
    );

    await page.goto(`${baseUrl}/?lang=zh&view=build`, { waitUntil: 'networkidle' });
    const buildPluginsCta = page.getByTestId('build-cta-plugins');
    await buildPluginsCta.waitFor();
    assert.equal(await buildPluginsCta.evaluate((el) => el.tagName), 'A');
    assert.equal(
      await buildPluginsCta.getAttribute('href'),
      'https://github.com/ai-pier/pier/blob/main/docs/plugins.md',
    );
    assert.equal(await buildPluginsCta.getAttribute('target'), '_blank');
    const buildPathDocCta = page.getByTestId('ade-path-doc-workspace-view');
    assert.equal(await buildPathDocCta.evaluate((el) => el.tagName), 'A');
    assert.equal(
      await buildPathDocCta.getAttribute('href'),
      'https://github.com/ai-pier/pier/blob/main/docs/plugins.md',
    );

    // 4. Simulated overlay 404 or stale version mismatch -> ALL #docs/* routes (api, extra-guide, hidden) show alert
    await page.close();
    for (const mode of ['404', 'stale'] as const) {
      overlayMode = mode;
      for (const hash of ['#docs/api', '#docs/extra-guide', '#docs/zero-server-tailscale']) {
        const mismatchPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        await mismatchPage.goto(`${baseUrl}/?lang=zh${hash}`, { waitUntil: 'networkidle' });
        await mismatchPage.getByTestId('docs-asset-error').waitFor();
        await mismatchPage.getByTestId('docs-reload-btn').waitFor();
        assert.equal(await mismatchPage.locator('.docs-prose').count(), 0);
        await mismatchPage.close();
      }
    }

    // 5. Runtime empty/whitespace markdown body shows explicit alert instead of blank 0-char prose
    overlayMode = 'normal';
    emptyBundleApi = true;
    const emptyBodyPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await emptyBodyPage.goto(`${baseUrl}/?lang=zh#docs/api`, { waitUntil: 'networkidle' });
    await emptyBodyPage.getByTestId('docs-asset-error').waitFor();
    await emptyBodyPage.getByTestId('docs-reload-btn').waitFor();
    assert.equal(await emptyBodyPage.locator('.docs-prose').count(), 0);
    await emptyBodyPage.close();
  },
);

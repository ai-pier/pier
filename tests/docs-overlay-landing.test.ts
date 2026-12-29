import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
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

test('sanitizeDocsOverlay validates hiddenDocSlugs and landingOverrides while dropping invalid entries', () => {
  const manifest = sanitizeDocsOverlay({
    hiddenDocSlugs: ['zero-server-tailscale', 'zero-server-tailscale', 'INVALID_SLUG', '../x', 42],
    landingOverrides: {
      quickStartSubtitle: { zh: '自定义快速上手副标题', en: 'Custom quick-start subtitle' },
      journeySubtitle: { zh: '自定义场景副标题', en: 'Custom journey subtitle' },
      journeyCards: {
        'multi-device': {
          tag: { zh: '多机互联', en: 'Multi-Device' },
          title: { zh: '局域网与中心化配对', en: 'LAN & Hub Pairing' },
          desc: { zh: '统一多机协同说明', en: 'Unified multi-device collaboration' },
          bullets: { zh: ['要点 A', '要点 B'], en: ['Point A', 'Point B'] },
          slug: 'multi-device',
        },
        'bad key!': { title: { zh: '忽略', en: 'Ignored' } },
      },
      showcaseFeatures: {
        'multi-device-context': {
          title: { zh: '跨机 @session 直供', en: 'Cross-Machine @session Handoff' },
          primaryCta: {
            label: { zh: '查看多机文档 →', en: 'Multi-Device Docs →' },
            slug: 'multi-device',
          },
        },
      },
      topologyNodes: {
        'wss-tunnel': {
          subtitle: { zh: '证书固定出站 WSS 通道', en: 'Pinned Outbound WSS Tunnel' },
          protocolTags: ['Pinned TLS', 'JSON-RPC'],
          highlights: { zh: ['纯出站连接'], en: ['Outbound only'] },
          docSlug: 'multi-device',
          docLabel: { zh: '查看多机指南 →', en: 'Read Multi-Device Guide →' },
        },
      },
      topologyFlowHops: {
        'hop-3': {
          edgeNote: { zh: '通过出站证书固定 WSS 透传', en: 'Traverses pinned outbound WSS' },
        },
      },
    },
  });

  assert.ok(manifest !== null);
  assert.deepEqual(manifest.hiddenDocSlugs, ['zero-server-tailscale']);
  assert.equal(manifest.landingOverrides?.quickStartSubtitle?.en, 'Custom quick-start subtitle');
  assert.equal(manifest.landingOverrides?.journeySubtitle?.zh, '自定义场景副标题');
  assert.equal(manifest.landingOverrides?.journeyCards?.['multi-device']?.slug, 'multi-device');
  assert.equal(manifest.landingOverrides?.journeyCards?.['bad key!'], undefined);
  assert.equal(
    manifest.landingOverrides?.showcaseFeatures?.['multi-device-context']?.primaryCta?.slug,
    'multi-device',
  );
  assert.deepEqual(manifest.landingOverrides?.topologyNodes?.['wss-tunnel']?.protocolTags, [
    'Pinned TLS',
    'JSON-RPC',
  ]);
  assert.equal(
    manifest.landingOverrides?.topologyFlowHops?.['hop-3']?.edgeNote?.en,
    'Traverses pinned outbound WSS',
  );
});

test('mergeDocCatalog, mergeDocGroups, and landing merge helpers preserve defaults without overlay and apply overrides cleanly', () => {
  // Without overlay, exact original constant references are preserved
  assert.equal(mergeDocCatalog(null), docCatalog);
  assert.equal(mergeDocGroups(null), docGroups);
  assert.equal(mergeJourneyCards(journeyCards, null), journeyCards);
  assert.equal(mergeShowcaseFeatures(showcaseFeatures, null), showcaseFeatures);
  assert.equal(mergeTopologyNodes(topologyNodes, null), topologyNodes);
  assert.equal(mergeTopologyFlowHops(topologyFlowHops, null), topologyFlowHops);

  // Hiding one doc in multidevice keeps multidevice group visible
  const singleHidden: DocsOverlayManifest = { hiddenDocSlugs: ['zero-server-tailscale'] };
  const catalog1 = mergeDocCatalog(singleHidden);
  assert.equal(
    catalog1.some((d) => d.slug === 'zero-server-tailscale'),
    false,
  );
  assert.equal(
    catalog1.some((d) => d.slug === 'multi-device'),
    true,
  );
  assert.equal(
    mergeDocGroups(singleHidden).some((g) => g.id === 'multidevice'),
    true,
  );

  // Hiding all docs in multidevice removes the empty multidevice group
  const groupHidden: DocsOverlayManifest = {
    hiddenDocSlugs: ['multi-device', 'zero-server-tailscale'],
  };
  assert.equal(
    mergeDocGroups(groupHidden).some((g) => g.id === 'multidevice'),
    false,
  );

  // Landing & topology merges patch only matching keys
  const overlay: DocsOverlayManifest = {
    landingOverrides: {
      journeyCards: {
        'pier-world': { title: { zh: '定制 2.5D', en: 'Custom 2.5D' } },
      },
      showcaseFeatures: {
        'multi-device-context': {
          title: { zh: '定制多机标题', en: 'Custom Multi-Device Title' },
        },
      },
      topologyNodes: {
        'wss-tunnel': {
          docSlug: 'multi-device',
          protocolTags: ['Pinned WSS'],
        },
      },
      topologyFlowHops: {
        'hop-3': {
          edgeNote: { zh: '定制跳点说明', en: 'Custom hop note' },
        },
      },
    },
  };

  const mergedCards = mergeJourneyCards(journeyCards, overlay);
  assert.equal(mergedCards.find((c) => (c.id ?? c.slug) === 'pier-world')?.title.en, 'Custom 2.5D');
  assert.equal(
    mergedCards.find((c) => c.slug === 'quick-start'),
    journeyCards[0],
  );

  const mergedFeatures = mergeShowcaseFeatures(showcaseFeatures, overlay);
  assert.equal(
    mergedFeatures.find((f) => f.id === 'multi-device-context')?.title.zh,
    '定制多机标题',
  );
  assert.equal(
    mergedFeatures.find((f) => f.id === 'parallel-matters'),
    showcaseFeatures[0],
  );

  const mergedNodes = mergeTopologyNodes(topologyNodes, overlay);
  const wssNode = mergedNodes.find((n) => n.id === 'wss-tunnel');
  assert.equal(wssNode?.docSlug, 'multi-device');
  assert.deepEqual(wssNode?.protocolTags, ['Pinned WSS']);

  const mergedHops = mergeTopologyFlowHops(topologyFlowHops, overlay);
  assert.equal(mergedHops.find((h) => h.id === 'hop-3')?.edgeNote.zh, '定制跳点说明');
});

test('parseHashRoute falls back cleanly to first visible doc for hidden #docs/<slug>', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-pier-route-hidden-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const routeBundle = join(dir, 'route-utils.cjs');
  await build({
    absWorkingDir: webDir,
    stdin: {
      contents: `export { parseHashRoute } from './src/docs-site/docs-route-utils.ts';`,
      resolveDir: webDir,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    outfile: routeBundle,
    define: { 'process.env.NODE_ENV': '"production"' },
  });

  const { parseHashRoute } = (await import(pathToFileURL(routeBundle).href)) as {
    parseHashRoute: (
      knownDocs: ReadonlyMap<string, unknown>,
      allowPendingSlug?: boolean,
      hiddenDocSlugs?: readonly string[],
    ) => { page: string; slug: string };
  };

  const prevLocation = (globalThis as Record<string, unknown>).location;
  (globalThis as Record<string, unknown>).location = {
    hash: '#docs/zero-server-tailscale',
    search: '',
    pathname: '/',
    href: 'http://localhost/#docs/zero-server-tailscale',
  };
  t.after(() => {
    if (prevLocation === undefined) delete (globalThis as Record<string, unknown>).location;
    else (globalThis as Record<string, unknown>).location = prevLocation;
  });

  const visibleCatalog = mergeDocCatalog({ hiddenDocSlugs: ['zero-server-tailscale'] });
  const visibleMap = new Map(visibleCatalog.map((d) => [d.slug, d]));
  const route = parseHashRoute(visibleMap, false, ['zero-server-tailscale']);
  assert.equal(route.page, 'docs');
  assert.equal(route.slug, visibleCatalog[0]?.slug);
});

test('build-overlay loadDocsOverlay enforces fail-closed validation for hiddenDocSlugs and landingOverrides', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-pier-overlay-landing-validate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { loadDocsOverlay } = (await import(
    new URL('../apps/web/build-overlay.mjs', import.meta.url).href
  )) as {
    loadDocsOverlay: (path: string) => Promise<{ manifest: DocsOverlayManifest }>;
  };

  await writeFile(join(dir, 'custom.md'), '# Custom\n');

  // Conflict between hiddenDocSlugs and extraDocs fails closed
  const conflictFile = join(dir, 'conflict.json');
  await writeFile(
    conflictFile,
    JSON.stringify({
      extraDocs: [
        {
          slug: 'custom-guide',
          group: 'start',
          title: { zh: '自定义', en: 'Custom' },
          files: './custom.md',
        },
      ],
      hiddenDocSlugs: ['custom-guide'],
    }),
  );
  await assert.rejects(() => loadDocsOverlay(conflictFile), /conflicts with an extraDocs slug/);

  // extraQuickStartTabs.docSlug referencing a hidden slug fails closed
  const hiddenTabSlugFile = join(dir, 'hidden-tab-slug.json');
  await writeFile(
    hiddenTabSlugFile,
    JSON.stringify({
      hiddenDocSlugs: ['zero-server-tailscale'],
      extraQuickStartTabs: [
        {
          id: 'custom-tab',
          label: { zh: '测试', en: 'Test' },
          code: { zh: 'echo 1', en: 'echo 1' },
          docSlug: 'zero-server-tailscale',
        },
      ],
    }),
  );
  await assert.rejects(
    () => loadDocsOverlay(hiddenTabSlugFile),
    /extraQuickStartTabs\[0\]\.docSlug/,
  );

  // landingOverrides.topologyNodes.*.docSlug referencing a hidden slug fails closed
  const hiddenTopoSlugFile = join(dir, 'hidden-topo-slug.json');
  await writeFile(
    hiddenTopoSlugFile,
    JSON.stringify({
      hiddenDocSlugs: ['zero-server-tailscale'],
      landingOverrides: {
        topologyNodes: {
          'wss-tunnel': { docSlug: 'zero-server-tailscale' },
        },
      },
    }),
  );
  await assert.rejects(
    () => loadDocsOverlay(hiddenTopoSlugFile),
    /landingOverrides\.topologyNodes\.wss-tunnel\.docSlug/,
  );

  // landingOverrides.journeyCards.*.slug referencing a hidden slug fails closed
  const hiddenJourneySlugFile = join(dir, 'hidden-journey-slug.json');
  await writeFile(
    hiddenJourneySlugFile,
    JSON.stringify({
      hiddenDocSlugs: ['zero-server-tailscale'],
      landingOverrides: {
        journeyCards: {
          'multi-device': { slug: 'zero-server-tailscale' },
        },
      },
    }),
  );
  await assert.rejects(
    () => loadDocsOverlay(hiddenJourneySlugFile),
    /landingOverrides\.journeyCards\.multi-device\.slug/,
  );
});

test('build.mjs --showcase --docs-overlay removes hiddenDocSlugs from bundle, llms.txt & /docs/*.md and renders landingOverrides', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-pier-overlay-landing-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const overlayFile = join(dir, 'overlay.json');
  const outDir = join(dir, 'site');
  const overlayPayload: DocsOverlayManifest = {
    hiddenDocSlugs: ['zero-server-tailscale'],
    landingOverrides: {
      quickStartSubtitle: {
        zh: '定制开箱副标题：支持局域网与私有 Hub',
        en: 'Custom quick-start subtitle: LAN and private Hub ready',
      },
      journeySubtitle: {
        zh: '定制六大场景导览副标题',
        en: 'Custom six-journey guide subtitle',
      },
      journeyCards: {
        'multi-device': {
          title: { zh: '多机联邦与局域网直连', en: 'Multi-Device Hub & LAN Pairing' },
          slug: 'multi-device',
        },
      },
      showcaseFeatures: {
        'multi-device-context': {
          title: { zh: '跨机 @session 零复制粘贴', en: 'Cross-Machine @session Handoff' },
          primaryCta: {
            label: { zh: '查看多机部署指南 →', en: 'Read Multi-Device Guide →' },
            slug: 'multi-device',
          },
        },
      },
      topologyNodes: {
        'wss-tunnel': {
          subtitle: { zh: '证书固定 WSS 出站通道', en: 'Certificate-Pinned Outbound WSS' },
          protocolTags: ['Pinned TLS', 'JSON-RPC', 'Outbound Only'],
          docSlug: 'multi-device',
          docLabel: { zh: '查看多机配对指南 →', en: 'Read Multi-Device Pairing Guide →' },
        },
      },
      topologyFlowHops: {
        'hop-3': {
          edgeNote: {
            zh: '经出站证书固定 WSS 透传至目标设备',
            en: 'Traverses outbound certificate-pinned WSS to target device',
          },
        },
      },
    },
  };
  await writeFile(overlayFile, JSON.stringify(overlayPayload));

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

  // Verify docs-bundle.json, llms.txt, and static markdown omit hidden slug
  const bundle = JSON.parse(await readFile(join(outDir, 'docs-bundle.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  assert.equal(Object.hasOwn(bundle, 'zero-server-tailscale'), false);
  assert.equal(Object.hasOwn(bundle, 'multi-device'), true);

  const llmsTxt = await readFile(join(outDir, 'llms.txt'), 'utf8');
  assert.equal(llmsTxt.includes('zero-server-tailscale'), false);
  assert.equal(llmsTxt.includes('multi-device'), true);

  await assert.rejects(() => access(join(outDir, 'docs/zero-server-tailscale.md')));
  await assert.rejects(() => access(join(outDir, 'docs/zero-server-tailscale.en.md')));

  const emittedManifest = JSON.parse(
    await readFile(join(outDir, 'docs-overlay.json'), 'utf8'),
  ) as DocsOverlayManifest;
  assert.deepEqual(emittedManifest.hiddenDocSlugs, ['zero-server-tailscale']);
  assert.equal(
    emittedManifest.landingOverrides?.topologyNodes?.['wss-tunnel']?.docSlug,
    'multi-device',
  );

  // Verify SSR rendering of DocsLanding & ArchitectureInteractive with and without overlay
  const ssrBundle = join(dir, 'ssr-landing-overrides.cjs');
  await build({
    absWorkingDir: webDir,
    stdin: {
      contents: `
        import { createElement } from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { ArchitectureInteractive } from './src/docs-site/ArchitectureInteractive.tsx';
        import { mergeDocCatalog, mergeQuickStartTabs } from './src/docs-site/catalog.ts';
        import { DocsLanding } from './src/docs-site/DocsLanding.tsx';

        export function renderLanding(locale, overlay) {
          return renderToStaticMarkup(
            createElement(DocsLanding, {
              locale,
              isEn: locale === 'en',
              base: '/',
              perspective: 'use',
              onSelectPerspective: () => {},
              overlay,
              mergedCatalog: mergeDocCatalog(overlay),
              mergedQuickStartTabs: mergeQuickStartTabs(overlay),
              demoHref: () => '/demo/',
              onNavigateDoc: () => {},
            }),
          );
        }

        export function renderTopology(locale, overlay) {
          return renderToStaticMarkup(
            createElement(ArchitectureInteractive, {
              locale,
              activeView: 'topology',
              overlay,
              onSelectView: () => {},
              onNavigateHome: () => {},
              onNavigateDoc: () => {},
            }),
          );
        }
      `,
      resolveDir: webDir,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    outfile: ssrBundle,
    define: { 'process.env.NODE_ENV': '"production"' },
  });

  const harness = (await import(pathToFileURL(ssrBundle).href)) as {
    renderLanding: (locale: 'zh' | 'en', overlay: DocsOverlayManifest | null) => string;
    renderTopology: (locale: 'zh' | 'en', overlay: DocsOverlayManifest | null) => string;
  };

  const landingWithOverlay = harness.renderLanding('zh', emittedManifest);
  assert.ok(landingWithOverlay.includes('定制开箱副标题：支持局域网与私有 Hub'));
  assert.ok(landingWithOverlay.includes('定制六大场景导览副标题'));
  assert.ok(landingWithOverlay.includes('多机联邦与局域网直连'));
  assert.ok(landingWithOverlay.includes('查看多机部署指南 →'));
  assert.equal(landingWithOverlay.includes('零服务器多机方案（Tailscale Serve）'), false);

  const landingDefault = harness.renderLanding('zh', null);
  assert.ok(landingDefault.includes('零服务器多机方案（Tailscale Serve）'));

  const topoWithOverlay = harness.renderTopology('zh', emittedManifest);
  assert.ok(topoWithOverlay.includes('证书固定 WSS 出站通道'));
  assert.equal(topoWithOverlay.includes('Tailscale Serve'), false);

  const topoDefault = harness.renderTopology('zh', null);
  assert.ok(topoDefault.includes('Tailscale Serve'));
});

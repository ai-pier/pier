import { buildHtmlRuntime } from '@ai-pier/react/build-html-runtime';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { precompressBuildOutput } from './build-compress.mjs';
import { emitMachineReadableDocs } from './build-llms.mjs';
import { BUILTIN_DOC_SOURCES, loadDocsOverlay } from './build-overlay.mjs';
import { collectStaticModulePreloads, normalizeBase } from './build-preload.mjs';
import { buildPwaAssets } from './build-pwa.mjs';

const webDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(webDir, '../..');

const args = process.argv.slice(2);
let outdirArg;
let baseArg = '/';
let showcaseOnly = false;
let noSourcemaps = false;
let noSplitting = false;
let docsOverlayArg;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--no-sourcemaps') noSourcemaps = true;
  else if (arg === '--no-splitting') noSplitting = true;
  else if (arg === '--showcase') showcaseOnly = true;
  else if (arg === '--base') baseArg = args[++i] ?? '/';
  else if (arg.startsWith('--base=')) baseArg = arg.slice('--base='.length);
  else if (arg === '--docs-overlay') {
    const next = args[++i];
    if (!next || next.startsWith('--')) {
      throw new Error('Missing path argument for --docs-overlay.');
    }
    docsOverlayArg = next;
  } else if (arg.startsWith('--docs-overlay=')) {
    const value = arg.slice('--docs-overlay='.length);
    if (!value) throw new Error('Missing path argument for --docs-overlay.');
    docsOverlayArg = value;
  } else if (!arg.startsWith('--') && !outdirArg) outdirArg = arg;
}

if (docsOverlayArg && !showcaseOnly) {
  throw new Error('--docs-overlay can only be used together with --showcase.');
}

const docsOverlay = docsOverlayArg ? await loadDocsOverlay(docsOverlayArg) : undefined;

const basePrefix = normalizeBase(baseArg);
const outdir = resolve(outdirArg ?? join(webDir, 'dist'));
const source = relative(outdir, webDir);
if (source === '' || (!isAbsolute(source) && source !== '..' && !source.startsWith('..' + sep)))
  throw new Error('Web output cannot replace its source directory or an ancestor.');
await mkdir(dirname(outdir), { recursive: true });
const staging = await mkdtemp(join(dirname(outdir), '.' + basename(outdir) + '-build-'));
try {
  const entryPoints = showcaseOnly
    ? ['src/main.tsx', 'src/app.css', 'src/docs-site/main.tsx', 'src/docs-site/docs.css']
    : ['src/main.tsx', 'src/app.css', 'src/vue-preview.ts', 'src/vue-preview.css'];
  const { metafile } = await build({
    absWorkingDir: webDir,
    entryPoints,
    outdir: staging,
    entryNames: 'assets/[name]-[hash]',
    ...(noSplitting ? { publicPath: basePrefix } : { chunkNames: 'assets/chunk-[hash]' }),
    assetNames: 'assets/[name]-[hash]',
    splitting: !noSplitting,
    bundle: true,
    loader: { '.woff2': 'file' },
    minify: true,
    sourcemap: noSourcemaps ? false : 'external',
    metafile: true,
    legalComments: 'linked',
    format: 'esm',
    jsx: 'automatic',
    platform: 'browser',
    target: 'es2022',
    define: {
      'process.env.NODE_ENV': '"production"',
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    },
  });
  const html = await readFile(join(webDir, 'src/index.html'), 'utf8');
  function asset(entry) {
    const path = Object.keys(metafile.outputs).find(
      (path) => metafile.outputs[path].entryPoint === entry,
    );
    if (!path) throw new Error('Missing built entry ' + entry);
    return basePrefix + relative(staging, resolve(webDir, path)).split(sep).join('/');
  }
  await buildHtmlRuntime(staging);
  await writeFile(
    join(staging, 'assets', 'pier-artifact-sandbox.html'),
    `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"></head><body style="margin:0;background:#fff"><script>addEventListener('message',function h(e){if(e.source!==parent||!e.data||e.data.type!=='pier:artifact-html'||typeof e.data.html!=='string')return;removeEventListener('message',h);document.open();document.write(e.data.html);document.close();});parent.postMessage({type:'pier:artifact-sandbox-ready'},'*');</script></body></html>`,
  );
  await cp(join(repoRoot, 'packages/react/licenses'), staging + '/licenses', { recursive: true });
  const iconHead = await buildPwaAssets(webDir, staging, {
    installable: !showcaseOnly,
    basePrefix,
  });
  const buildManifestSeed = Object.keys(metafile.outputs)
    .map((path) => relative(staging, resolve(webDir, path)).split(sep).join('/'))
    .filter((relPath) => !relPath.endsWith('.map'))
    .sort()
    .join('\n');
  function computePageBuildId(scriptAsset, stylesAsset) {
    return createHash('sha256')
      .update(scriptAsset)
      .update('\0')
      .update(stylesAsset)
      .update('\0')
      .update(buildManifestSeed)
      .digest('hex')
      .slice(0, 12);
  }
  function page(script, styles, extraHead = '') {
    const scriptAsset = asset(script);
    const stylesAsset = asset(styles);
    const buildId = computePageBuildId(scriptAsset, stylesAsset);
    let out = html.replace('{{script}}', scriptAsset).replace('{{styles}}', stylesAsset);
    out = showcaseOnly
      ? out.replace('    <link rel="manifest" href="./manifest.webmanifest" />\n', '')
      : out.replace('href="./manifest.webmanifest"', `href="${basePrefix}manifest.webmanifest"`);
    const preloads = collectStaticModulePreloads(metafile, script, { webDir, staging, basePrefix });
    const buildMeta = `<meta name="pier-web-build" content="${buildId}" />`;
    const headAdditions = [buildMeta, ...preloads, ...(extraHead ? [extraHead] : [])].join(
      '\n    ',
    );
    if (headAdditions) out = out.replace('</head>', `    ${headAdditions}\n  </head>`);
    return out;
  }

  if (showcaseOnly) {
    await cp(join(repoRoot, 'docs/images'), staging + '/images', { recursive: true });
    if (docsOverlay?.imagesDir) {
      await cp(docsOverlay.imagesDir, staging + '/images', { recursive: true, force: true });
    }
    const hiddenDocSlugs = new Set(docsOverlay?.manifest?.hiddenDocSlugs ?? []);
    const docsBundle = {};
    for (const [slug, files] of Object.entries(BUILTIN_DOC_SOURCES)) {
      if (hiddenDocSlugs.has(slug)) continue;
      docsBundle[slug] = {
        zh: await readFile(join(repoRoot, files.zh), 'utf8'),
        en: await readFile(join(repoRoot, files.en), 'utf8'),
      };
    }
    let rawOverlayJson = '';
    if (docsOverlay) {
      Object.assign(docsBundle, docsOverlay.extraBundle);
      rawOverlayJson = JSON.stringify(docsOverlay.manifest);
    }
    const docsBundleJson = JSON.stringify(docsBundle);
    const docsVersion = createHash('sha256')
      .update(docsBundleJson)
      .update('\0')
      .update(rawOverlayJson)
      .digest('hex')
      .slice(0, 12);
    if (docsOverlay) {
      await writeFile(
        staging + '/docs-overlay.json',
        JSON.stringify({ ...docsOverlay.manifest, docsVersion }),
      );
    }
    await writeFile(staging + '/docs-bundle.json', docsBundleJson);
    await emitMachineReadableDocs({
      staging,
      basePrefix,
      docsBundle,
      docsOverlay,
      builtinDocSources: BUILTIN_DOC_SOURCES,
    });

    const baseMeta = [
      `<meta name="pier-base" content="${basePrefix}" />`,
      `<meta name="pier-mode" content="showcase" />`,
    ].join('\n    ');
    const escapeMetaAttr = (value) =>
      String(value)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    const portalMeta = [
      baseMeta,
      `<meta name="pier-docs-version" content="${docsVersion}" />`,
      ...(docsOverlay
        ? [
            `<meta name="pier-docs-overlay" content="1" />`,
            ...(docsOverlay.manifest?.imagesBaseUrl
              ? [
                  `<meta name="pier-images-base" content="${escapeMetaAttr(docsOverlay.manifest.imagesBaseUrl)}" />`,
                ]
              : []),
          ]
        : []),
    ].join('\n    ');
    const portalHtml = page(
      'src/docs-site/main.tsx',
      'src/docs-site/docs.css',
      [iconHead, portalMeta].join('\n    '),
    ).replace(
      /<title>.*?<\/title>/,
      '<title>AI Pier — Zero-Hijack Multi-Device Agent Command & Matter Substrate</title>',
    );
    const demoMeta = docsOverlay
      ? [baseMeta, `<meta name="pier-demo-extensions" content="1" />`].join('\n    ')
      : baseMeta;
    const demoHtml = page(
      'src/main.tsx',
      'src/app.css',
      [iconHead, demoMeta].join('\n    '),
    ).replace(/<title>.*?<\/title>/, '<title>AI Pier — Interactive Showcase</title>');
    await writeFile(staging + '/index.html', portalHtml);
    await writeFile(staging + '/404.html', portalHtml);
    await mkdir(staging + '/demo', { recursive: true });
    await writeFile(staging + '/demo/index.html', demoHtml);
    await mkdir(staging + '/examples', { recursive: true });
    await writeFile(
      staging + '/examples/index.html',
      `<!doctype html><meta http-equiv="refresh" content="0;url=${basePrefix}demo/"><a href="${basePrefix}demo/">Open AI Pier Demo</a>`,
    );
    await writeFile(staging + '/.nojekyll', '');
  } else {
    const standardExtraHead =
      basePrefix !== '/'
        ? [iconHead, `<meta name="pier-base" content="${basePrefix}" />`].join('\n    ')
        : iconHead;
    await writeFile(
      staging + '/index.html',
      page('src/main.tsx', 'src/app.css', standardExtraHead),
    );
    await mkdir(staging + '/vue', { recursive: true });
    await writeFile(
      staging + '/vue/index.html',
      page('src/vue-preview.ts', 'src/vue-preview.css', standardExtraHead),
    );
    await mkdir(staging + '/examples', { recursive: true });
    await writeFile(
      staging + '/examples/index.html',
      page('src/main.tsx', 'src/app.css', standardExtraHead).replace(
        /<title>.*?<\/title>/,
        '<title>AI Pier · 能力样板间</title>',
      ),
    );
    for (const route of ['basics']) {
      const directory = staging + '/examples/' + route;
      await mkdir(directory, { recursive: true });
      await writeFile(
        directory + '/index.html',
        `<!doctype html><meta http-equiv="refresh" content="0;url=${basePrefix}examples/"><a href="${basePrefix}examples/">打开功能示例</a>`,
      );
    }
  }
  await build({
    absWorkingDir: repoRoot,
    entryPoints: ['packages/react/src/flow/highlight.worker.ts'],
    outfile: join(staging, 'assets/highlight-worker.js'),
    bundle: true,
    minify: true,
    sourcemap: noSourcemaps ? false : 'external',
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
  });
  await precompressBuildOutput(staging);
  // A generation owns its complete output. Retaining previous hashed assets can
  // otherwise ship deleted code in later distributions.
  await rm(outdir, { recursive: true, force: true });
  await rename(staging, outdir);
} finally {
  await rm(staging, { recursive: true, force: true });
}

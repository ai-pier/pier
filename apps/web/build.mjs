import { buildHtmlRuntime } from '@ai-pier/react/build-html-runtime';
import { build } from 'esbuild';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const args = process.argv.slice(2);
let outdirArg;
let baseArg = '/';
let showcaseOnly = false;
let noSourcemaps = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--no-sourcemaps') noSourcemaps = true;
  else if (arg === '--showcase') showcaseOnly = true;
  else if (arg === '--base') baseArg = args[++i] ?? '/';
  else if (arg.startsWith('--base=')) baseArg = arg.slice('--base='.length);
  else if (!arg.startsWith('--') && !outdirArg) outdirArg = arg;
}

function normalizeBase(input) {
  const trimmed = (input || '/').trim();
  const leading = trimmed.startsWith('/') ? trimmed : '/' + trimmed;
  return leading.endsWith('/') ? leading : leading + '/';
}

const basePrefix = normalizeBase(baseArg);
const outdir = resolve(outdirArg ?? 'dist');
const source = relative(outdir, process.cwd());
if (source === '' || (!isAbsolute(source) && source !== '..' && !source.startsWith('..' + sep)))
  throw new Error('Web output cannot replace its source directory or an ancestor.');
await mkdir(dirname(outdir), { recursive: true });
const staging = await mkdtemp(join(dirname(outdir), '.' + basename(outdir) + '-build-'));
try {
  const entryPoints = showcaseOnly
    ? ['src/main.tsx', 'src/app.css', 'src/docs-site/main.tsx', 'src/docs-site/docs.css']
    : ['src/main.tsx', 'src/app.css', 'src/vue-preview.ts', 'src/vue-preview.css'];
  const { metafile } = await build({
    entryPoints,
    outdir: staging,
    entryNames: 'assets/[name]-[hash]',
    chunkNames: 'assets/chunk-[hash]',
    assetNames: 'assets/[name]-[hash]',
    splitting: true,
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
  const html = await readFile('src/index.html', 'utf8');
  function asset(entry) {
    const path = Object.keys(metafile.outputs).find(
      (path) => metafile.outputs[path].entryPoint === entry,
    );
    if (!path) throw new Error('Missing built entry ' + entry);
    return basePrefix + relative(staging, resolve(path)).split(sep).join('/');
  }
  await buildHtmlRuntime(staging);
  await writeFile(
    join(staging, 'assets', 'pier-artifact-sandbox.html'),
    `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"></head><body style="margin:0;background:#fff"><script>addEventListener('message',function h(e){if(e.source!==parent||!e.data||e.data.type!=='pier:artifact-html'||typeof e.data.html!=='string')return;removeEventListener('message',h);document.open();document.write(e.data.html);document.close();});parent.postMessage({type:'pier:artifact-sandbox-ready'},'*');</script></body></html>`,
  );
  await cp('src/brands', staging + '/brands', { recursive: true });
  await cp('../../packages/react/licenses', staging + '/licenses', { recursive: true });
  function page(script, styles, extraHead = '') {
    let out = html.replace('{{script}}', asset(script)).replace('{{styles}}', asset(styles));
    if (extraHead) out = out.replace('</head>', `    ${extraHead}\n  </head>`);
    return out;
  }

  if (showcaseOnly) {
    const repoRoot = resolve('../..');
    await cp(join(repoRoot, 'docs/images'), staging + '/images', { recursive: true });
    const docSources = {
      'quick-start': { zh: 'examples/README.zh-CN.md', en: 'examples/README.md' },
      workspace: { zh: 'docs/workspace.md', en: 'docs/workspace.en.md' },
      plugins: { zh: 'docs/plugins.md', en: 'docs/plugins.en.md' },
      matters: { zh: 'docs/matters.md', en: 'docs/matters.en.md' },
      'multi-device': { zh: 'docs/multi-device.md', en: 'docs/multi-device.en.md' },
      'zero-server-tailscale': {
        zh: 'docs/zero-server-tailscale.md',
        en: 'docs/zero-server-tailscale.en.md',
      },
      api: { zh: 'docs/api.md', en: 'docs/api.en.md' },
      architecture: { zh: 'docs/integration.md', en: 'docs/architecture.md' },
      'runtime-extensions': {
        zh: 'docs/runtime-extensions.md',
        en: 'docs/runtime-extensions.en.md',
      },
      extensions: { zh: 'docs/extensions.md', en: 'docs/extensions.en.md' },
      'hub-platform': { zh: 'packages/hub/README.md', en: 'packages/hub/README.md' },
      development: { zh: 'docs/development.md', en: 'docs/development.en.md' },
    };
    const docsBundle = {};
    for (const [slug, files] of Object.entries(docSources)) {
      docsBundle[slug] = {
        zh: await readFile(join(repoRoot, files.zh), 'utf8'),
        en: await readFile(join(repoRoot, files.en), 'utf8'),
      };
    }
    await writeFile(staging + '/docs-bundle.json', JSON.stringify(docsBundle));

    const baseMeta = [
      `<meta name="pier-base" content="${basePrefix}" />`,
      `<meta name="pier-mode" content="showcase" />`,
    ].join('\n    ');
    const portalHtml = page('src/docs-site/main.tsx', 'src/docs-site/docs.css', baseMeta).replace(
      /<title>.*?<\/title>/,
      '<title>AI Pier — Open Multi-Device Agent Substrate & Docs</title>',
    );
    const demoHtml = page('src/main.tsx', 'src/app.css', baseMeta).replace(
      /<title>.*?<\/title>/,
      '<title>AI Pier — Interactive Showcase</title>',
    );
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
    await writeFile(staging + '/index.html', page('src/main.tsx', 'src/app.css'));
    await mkdir(staging + '/vue', { recursive: true });
    await writeFile(staging + '/vue/index.html', page('src/vue-preview.ts', 'src/vue-preview.css'));
    await mkdir(staging + '/examples', { recursive: true });
    await writeFile(
      staging + '/examples/index.html',
      page('src/main.tsx', 'src/app.css').replace(
        /<title>.*?<\/title>/,
        '<title>AI Pier · 能力样板间</title>',
      ),
    );
    for (const route of ['basics']) {
      const directory = staging + '/examples/' + route;
      await mkdir(directory, { recursive: true });
      await writeFile(
        directory + '/index.html',
        '<!doctype html><meta http-equiv="refresh" content="0;url=/examples/"><a href="/examples/">打开功能示例</a>',
      );
    }
  }
  // A generation owns its complete output. Retaining previous hashed assets can
  // otherwise ship deleted code in later distributions.
  await rm(outdir, { recursive: true, force: true });
  await rename(staging, outdir);
} finally {
  await rm(staging, { recursive: true, force: true });
}

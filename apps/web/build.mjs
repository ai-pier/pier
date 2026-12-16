import { buildHtmlRuntime } from '@ai-pier/react/build-html-runtime';
import { build } from 'esbuild';
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const webDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(webDir, '../..');

const BUILTIN_DOC_SOURCES = {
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

const BUILTIN_GROUP_IDS = new Set(['start', 'multidevice', 'customize', 'platform']);
const BUILTIN_QUICK_START_TAB_IDS = new Set(['agent', 'single', 'multidevice', 'platform']);
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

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

function normalizeBase(input) {
  const trimmed = (input || '/').trim();
  const leading = trimmed.startsWith('/') ? trimmed : '/' + trimmed;
  return leading.endsWith('/') ? leading : leading + '/';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseLocalizedText(value, field, { allowEmpty = false, preserveWhitespace = false } = {}) {
  if (typeof value === 'string') {
    const text = preserveWhitespace ? value : value.trim();
    if (!allowEmpty && !text.trim()) {
      throw new Error(`Overlay field "${field}" must be a non-empty string.`);
    }
    return { zh: text, en: text };
  }
  if (!isPlainObject(value)) {
    throw new Error(`Overlay field "${field}" must be a string or { zh, en } object.`);
  }
  if (value.zh !== undefined && typeof value.zh !== 'string') {
    throw new Error(`Overlay field "${field}.zh" must be a string.`);
  }
  if (value.en !== undefined && typeof value.en !== 'string') {
    throw new Error(`Overlay field "${field}.en" must be a string.`);
  }
  const rawZh =
    typeof value.zh === 'string' ? (preserveWhitespace ? value.zh : value.zh.trim()) : undefined;
  const rawEn =
    typeof value.en === 'string' ? (preserveWhitespace ? value.en : value.en.trim()) : undefined;
  const zh = rawZh !== undefined && rawZh.trim() ? rawZh : rawEn;
  const en = rawEn !== undefined && rawEn.trim() ? rawEn : rawZh;
  if (!allowEmpty && (!zh?.trim() || !en?.trim())) {
    throw new Error(`Overlay field "${field}" must provide non-empty zh/en text.`);
  }
  return { zh: zh ?? '', en: en ?? '' };
}

function validateHttpUrl(raw, field) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`Overlay field "${field}" must be a non-empty http(s) URL.`);
  }
  const trimmed = raw.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Overlay field "${field}" is not a valid URL: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Overlay field "${field}" must use http:// or https://.`);
  }
  return trimmed;
}

function parseOptionalLocalizedUrl(value, field) {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const url = validateHttpUrl(value, field);
    return { zh: url, en: url };
  }
  if (!isPlainObject(value)) {
    throw new Error(`Overlay field "${field}" must be a URL string or { zh, en } object.`);
  }
  const zh = value.zh !== undefined ? validateHttpUrl(value.zh, `${field}.zh`) : undefined;
  const en = value.en !== undefined ? validateHttpUrl(value.en, `${field}.en`) : undefined;
  if (!zh && !en) {
    throw new Error(`Overlay field "${field}" must specify at least one of zh or en.`);
  }
  return { zh: zh ?? en, en: en ?? zh };
}

function parsePosition(value, field) {
  if (value === undefined) return 'start';
  if (value !== 'start' && value !== 'end') {
    throw new Error(`Overlay field "${field}" must be "start" or "end".`);
  }
  return value;
}

async function readOverlayMarkdownFile(overlayDir, relPath, field) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error(`Overlay field "${field}" must be a non-empty file path.`);
  }
  const resolvedPath = resolve(overlayDir, relPath);
  let fileStat;
  try {
    fileStat = await stat(resolvedPath);
  } catch {
    throw new Error(`Overlay markdown file for "${field}" does not exist: ${relPath}`);
  }
  if (!fileStat.isFile()) {
    throw new Error(`Overlay markdown path for "${field}" is not a file: ${relPath}`);
  }
  return readFile(resolvedPath, 'utf8');
}

async function loadDocsOverlay(overlayInput) {
  const resolvedInput = resolve(overlayInput);
  let inputStat;
  try {
    inputStat = await stat(resolvedInput);
  } catch {
    throw new Error(`Docs overlay path does not exist: ${overlayInput}`);
  }

  let overlayFile;
  let overlayDir;
  if (inputStat.isDirectory()) {
    overlayDir = resolvedInput;
    overlayFile = join(resolvedInput, 'overlay.json');
  } else if (inputStat.isFile()) {
    overlayFile = resolvedInput;
    overlayDir = dirname(resolvedInput);
  } else {
    throw new Error(`Docs overlay path must be a directory or JSON file: ${overlayInput}`);
  }

  let rawText;
  try {
    rawText = await readFile(overlayFile, 'utf8');
  } catch {
    throw new Error(`Docs overlay manifest not found: ${overlayFile}`);
  }

  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Invalid JSON in docs overlay manifest (${basename(overlayFile)}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(raw)) {
    throw new Error('Docs overlay manifest root must be a JSON object.');
  }

  const siteBadge =
    raw.siteBadge !== undefined ? parseLocalizedText(raw.siteBadge, 'siteBadge') : undefined;

  const extraGroups = [];
  const seenGroupIds = new Set();
  if (raw.extraGroups !== undefined) {
    if (!Array.isArray(raw.extraGroups)) {
      throw new Error('Overlay field "extraGroups" must be an array.');
    }
    for (let i = 0; i < raw.extraGroups.length; i++) {
      const group = raw.extraGroups[i];
      const prefix = `extraGroups[${i}]`;
      if (!isPlainObject(group)) {
        throw new Error(`Overlay field "${prefix}" must be an object.`);
      }
      if (typeof group.id !== 'string' || !SLUG_PATTERN.test(group.id)) {
        throw new Error(
          `Overlay field "${prefix}.id" must be a lowercase kebab-case identifier (letters, digits, hyphens).`,
        );
      }
      if (BUILTIN_GROUP_IDS.has(group.id)) {
        throw new Error(`Overlay group id "${group.id}" conflicts with a built-in group.`);
      }
      if (seenGroupIds.has(group.id)) {
        throw new Error(`Duplicate overlay group id "${group.id}".`);
      }
      seenGroupIds.add(group.id);
      extraGroups.push({
        id: group.id,
        label: parseLocalizedText(group.label, `${prefix}.label`),
        position: parsePosition(group.position, `${prefix}.position`),
      });
    }
  }

  const validGroupIds = new Set([...BUILTIN_GROUP_IDS, ...seenGroupIds]);
  const extraDocs = [];
  const extraBundle = {};
  const seenSlugs = new Set();
  if (raw.extraDocs !== undefined) {
    if (!Array.isArray(raw.extraDocs)) {
      throw new Error('Overlay field "extraDocs" must be an array.');
    }
    for (let i = 0; i < raw.extraDocs.length; i++) {
      const doc = raw.extraDocs[i];
      const prefix = `extraDocs[${i}]`;
      if (!isPlainObject(doc)) {
        throw new Error(`Overlay field "${prefix}" must be an object.`);
      }
      if (typeof doc.slug !== 'string' || !SLUG_PATTERN.test(doc.slug)) {
        throw new Error(
          `Overlay field "${prefix}.slug" must be a lowercase kebab-case slug (letters, digits, hyphens).`,
        );
      }
      if (Object.hasOwn(BUILTIN_DOC_SOURCES, doc.slug)) {
        throw new Error(`Overlay doc slug "${doc.slug}" conflicts with a built-in doc slug.`);
      }
      if (seenSlugs.has(doc.slug)) {
        throw new Error(`Duplicate overlay doc slug "${doc.slug}".`);
      }
      seenSlugs.add(doc.slug);

      if (typeof doc.group !== 'string' || !validGroupIds.has(doc.group)) {
        throw new Error(
          `Overlay field "${prefix}.group" ("${String(doc.group ?? '')}") must match a built-in group or an id in extraGroups.`,
        );
      }

      const title = parseLocalizedText(doc.title, `${prefix}.title`);
      const summary =
        doc.summary !== undefined
          ? parseLocalizedText(doc.summary, `${prefix}.summary`, { allowEmpty: true })
          : { zh: '', en: '' };
      const sourceUrl = parseOptionalLocalizedUrl(doc.sourceUrl, `${prefix}.sourceUrl`);

      let zhContent;
      let enContent;
      if (typeof doc.files === 'string') {
        const content = await readOverlayMarkdownFile(overlayDir, doc.files, `${prefix}.files`);
        zhContent = content;
        enContent = content;
      } else if (isPlainObject(doc.files)) {
        const hasZh = doc.files.zh !== undefined;
        const hasEn = doc.files.en !== undefined;
        if (!hasZh && !hasEn) {
          throw new Error(`Overlay field "${prefix}.files" must specify at least one of zh or en.`);
        }
        const readZh = hasZh
          ? await readOverlayMarkdownFile(overlayDir, doc.files.zh, `${prefix}.files.zh`)
          : undefined;
        const readEn = hasEn
          ? await readOverlayMarkdownFile(overlayDir, doc.files.en, `${prefix}.files.en`)
          : undefined;
        zhContent = readZh ?? readEn;
        enContent = readEn ?? readZh;
      } else {
        throw new Error(
          `Overlay field "${prefix}.files" must be a relative file path or { zh, en } object.`,
        );
      }

      extraBundle[doc.slug] = { zh: zhContent, en: enContent };
      extraDocs.push({
        slug: doc.slug,
        group: doc.group,
        title,
        summary,
        ...(sourceUrl ? { sourceUrl } : {}),
      });
    }
  }

  const validDocSlugs = new Set([...Object.keys(BUILTIN_DOC_SOURCES), ...seenSlugs]);
  const extraQuickStartTabs = [];
  const seenTabIds = new Set();
  if (raw.extraQuickStartTabs !== undefined) {
    if (!Array.isArray(raw.extraQuickStartTabs)) {
      throw new Error('Overlay field "extraQuickStartTabs" must be an array.');
    }
    for (let i = 0; i < raw.extraQuickStartTabs.length; i++) {
      const tab = raw.extraQuickStartTabs[i];
      const prefix = `extraQuickStartTabs[${i}]`;
      if (!isPlainObject(tab)) {
        throw new Error(`Overlay field "${prefix}" must be an object.`);
      }
      if (typeof tab.id !== 'string' || !SLUG_PATTERN.test(tab.id)) {
        throw new Error(
          `Overlay field "${prefix}.id" must be a lowercase kebab-case identifier (letters, digits, hyphens).`,
        );
      }
      if (BUILTIN_QUICK_START_TAB_IDS.has(tab.id)) {
        throw new Error(
          `Overlay quick-start tab id "${tab.id}" conflicts with a built-in quick-start tab.`,
        );
      }
      if (seenTabIds.has(tab.id)) {
        throw new Error(`Duplicate overlay quick-start tab id "${tab.id}".`);
      }
      seenTabIds.add(tab.id);

      const label = parseLocalizedText(tab.label, `${prefix}.label`);
      const code = parseLocalizedText(tab.code, `${prefix}.code`, { preserveWhitespace: true });
      const note =
        tab.note !== undefined
          ? parseLocalizedText(tab.note, `${prefix}.note`, { allowEmpty: true })
          : undefined;
      let docSlug;
      if (tab.docSlug !== undefined) {
        if (typeof tab.docSlug !== 'string' || !validDocSlugs.has(tab.docSlug)) {
          throw new Error(
            `Overlay field "${prefix}.docSlug" ("${String(tab.docSlug)}") must reference a built-in or overlay doc slug.`,
          );
        }
        docSlug = tab.docSlug;
      }
      let kind;
      if (tab.kind !== undefined) {
        if (tab.kind !== 'command' && tab.kind !== 'prompt') {
          throw new Error(`Overlay field "${prefix}.kind" must be "command" or "prompt".`);
        }
        kind = tab.kind;
      }
      const position = parsePosition(tab.position, `${prefix}.position`);
      extraQuickStartTabs.push({
        id: tab.id,
        label,
        code,
        ...(note ? { note } : {}),
        ...(kind ? { kind } : {}),
        ...(docSlug ? { docSlug } : {}),
        position,
      });
    }
  }

  let hiddenQuickStartTabIds;
  if (raw.hiddenQuickStartTabIds !== undefined) {
    if (!Array.isArray(raw.hiddenQuickStartTabIds)) {
      throw new Error('Overlay field "hiddenQuickStartTabIds" must be an array of tab ids.');
    }
    const seenHidden = new Set();
    const cleaned = [];
    for (let i = 0; i < raw.hiddenQuickStartTabIds.length; i++) {
      const id = raw.hiddenQuickStartTabIds[i];
      if (typeof id !== 'string' || !SLUG_PATTERN.test(id.trim())) {
        throw new Error(
          `Overlay field "hiddenQuickStartTabIds[${i}]" must be a lowercase kebab-case identifier.`,
        );
      }
      const normalized = id.trim();
      if (!seenHidden.has(normalized)) {
        seenHidden.add(normalized);
        cleaned.push(normalized);
      }
    }
    if (cleaned.length > 0) {
      hiddenQuickStartTabIds = cleaned;
    }
  }

  let replaceQuickStartTabs;
  if (raw.replaceQuickStartTabs !== undefined) {
    if (typeof raw.replaceQuickStartTabs !== 'boolean') {
      throw new Error('Overlay field "replaceQuickStartTabs" must be a boolean.');
    }
    if (raw.replaceQuickStartTabs) {
      replaceQuickStartTabs = true;
    }
  }

  let imagesDir;
  if (raw.extraImagesDir !== undefined) {
    if (typeof raw.extraImagesDir !== 'string' || !raw.extraImagesDir.trim()) {
      throw new Error('Overlay field "extraImagesDir" must be a non-empty directory path.');
    }
    const candidateDir = resolve(overlayDir, raw.extraImagesDir);
    let imgStat;
    try {
      imgStat = await stat(candidateDir);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        imgStat = undefined;
      } else {
        throw err;
      }
    }
    if (imgStat) {
      if (!imgStat.isDirectory()) {
        throw new Error(`Overlay "extraImagesDir" is not a directory: ${raw.extraImagesDir}`);
      }
      imagesDir = candidateDir;
    }
  }

  return {
    manifest: {
      ...(siteBadge ? { siteBadge } : {}),
      extraGroups,
      extraDocs,
      extraQuickStartTabs,
      ...(hiddenQuickStartTabIds ? { hiddenQuickStartTabIds } : {}),
      ...(replaceQuickStartTabs ? { replaceQuickStartTabs } : {}),
    },
    extraBundle,
    imagesDir,
  };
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
  await cp(join(webDir, 'src/brands'), staging + '/brands', { recursive: true });
  await cp(join(repoRoot, 'packages/react/licenses'), staging + '/licenses', { recursive: true });
  await mkdir(staging + '/icons', { recursive: true });
  await cp(join(webDir, 'src/pwa/icon.svg'), staging + '/icons/icon.svg');
  await cp(join(webDir, 'src/pwa/icon-192.png'), staging + '/icons/icon-192.png');
  await cp(join(webDir, 'src/pwa/icon-512.png'), staging + '/icons/icon-512.png');
  const iconHead = [
    `<link rel="icon" type="image/svg+xml" href="${basePrefix}icons/icon.svg" />`,
    `<link rel="apple-touch-icon" href="${basePrefix}icons/icon-192.png" />`,
  ].join('\n    ');
  const pwaHead = [
    `<link rel="manifest" href="${basePrefix}manifest.webmanifest" />`,
    iconHead,
  ].join('\n    ');
  function page(script, styles, extraHead = '') {
    let out = html.replace('{{script}}', asset(script)).replace('{{styles}}', asset(styles));
    if (extraHead) out = out.replace('</head>', `    ${extraHead}\n  </head>`);
    return out;
  }

  if (showcaseOnly) {
    await cp(join(repoRoot, 'docs/images'), staging + '/images', { recursive: true });
    if (docsOverlay?.imagesDir) {
      await cp(docsOverlay.imagesDir, staging + '/images', { recursive: true, force: true });
    }
    const docsBundle = {};
    for (const [slug, files] of Object.entries(BUILTIN_DOC_SOURCES)) {
      docsBundle[slug] = {
        zh: await readFile(join(repoRoot, files.zh), 'utf8'),
        en: await readFile(join(repoRoot, files.en), 'utf8'),
      };
    }
    if (docsOverlay) {
      Object.assign(docsBundle, docsOverlay.extraBundle);
      await writeFile(staging + '/docs-overlay.json', JSON.stringify(docsOverlay.manifest));
    }
    await writeFile(staging + '/docs-bundle.json', JSON.stringify(docsBundle));

    const baseMeta = [
      `<meta name="pier-base" content="${basePrefix}" />`,
      `<meta name="pier-mode" content="showcase" />`,
    ].join('\n    ');
    const portalMeta = docsOverlay
      ? [baseMeta, `<meta name="pier-docs-overlay" content="1" />`].join('\n    ')
      : baseMeta;
    const portalHtml = page(
      'src/docs-site/main.tsx',
      'src/docs-site/docs.css',
      [iconHead, portalMeta].join('\n    '),
    ).replace(
      /<title>.*?<\/title>/,
      '<title>AI Pier — Open Multi-Device Agent Substrate & Docs</title>',
    );
    const demoHtml = page(
      'src/main.tsx',
      'src/app.css',
      [iconHead, baseMeta].join('\n    '),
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
    const manifest = {
      name: 'AI Pier',
      short_name: 'Pier',
      description: 'AI Pier — Multi-Device Agent Workspace',
      start_url: basePrefix,
      scope: basePrefix,
      display: 'standalone',
      background_color: '#ffffff',
      theme_color: '#ffffff',
      icons: [
        {
          src: `${basePrefix}icons/icon.svg`,
          sizes: 'any',
          type: 'image/svg+xml',
          purpose: 'any',
        },
        {
          src: `${basePrefix}icons/icon-192.png`,
          sizes: '192x192',
          type: 'image/png',
          purpose: 'any maskable',
        },
        {
          src: `${basePrefix}icons/icon-512.png`,
          sizes: '512x512',
          type: 'image/png',
          purpose: 'any maskable',
        },
      ],
    };
    await writeFile(staging + '/manifest.webmanifest', JSON.stringify(manifest, null, 2) + '\n');
    await cp(join(webDir, 'src/pwa/sw.js'), staging + '/sw.js');
    await writeFile(staging + '/index.html', page('src/main.tsx', 'src/app.css', pwaHead));
    await mkdir(staging + '/vue', { recursive: true });
    await writeFile(
      staging + '/vue/index.html',
      page('src/vue-preview.ts', 'src/vue-preview.css', iconHead),
    );
    await mkdir(staging + '/examples', { recursive: true });
    await writeFile(
      staging + '/examples/index.html',
      page('src/main.tsx', 'src/app.css', iconHead).replace(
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

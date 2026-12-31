import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

const SW_CACHE_NAME_DEV = "const CACHE_NAME = 'pier-static-dev';";
const SW_MAINTENANCE_HASH_DEV = "const MAINTENANCE_SCRIPT_SHA256 = 'dev';";
const SW_MAINTENANCE_SCRIPT_RE = /const MAINTENANCE_INLINE_SCRIPT = ("(?:[^"\\]|\\.)*");/;

function computeMaintenanceScriptSha256(swTemplate) {
  const match = SW_MAINTENANCE_SCRIPT_RE.exec(swTemplate);
  if (!match || !match[1]) {
    throw new Error('Service worker source is missing MAINTENANCE_INLINE_SCRIPT.');
  }
  const scriptSource = JSON.parse(match[1]);
  if (typeof scriptSource !== 'string' || scriptSource.length === 0) {
    throw new Error('Service worker MAINTENANCE_INLINE_SCRIPT must be a non-empty string.');
  }
  return createHash('sha256').update(scriptSource, 'utf8').digest('base64');
}

async function collectFingerprintFiles(rootDir, currentDir, out) {
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return;
    }
    throw error;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await collectFingerprintFiles(rootDir, fullPath, out);
    } else if (entry.isFile()) {
      const lower = entry.name.toLowerCase();
      if (lower.endsWith('.map') || lower.endsWith('.br') || lower.endsWith('.gz')) continue;
      out.push(relative(rootDir, fullPath).split(sep).join('/'));
    }
  }
}

async function computeStaticAssetFingerprint(staging) {
  const files = [];
  await collectFingerprintFiles(staging, join(staging, 'assets'), files);
  await collectFingerprintFiles(staging, join(staging, 'icons'), files);
  files.sort();
  const hash = createHash('sha256');
  for (const relPath of files) {
    hash.update(relPath);
    hash.update('\0');
    hash.update(await readFile(join(staging, relPath)));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 12);
}

/** Package public, data-free install resources; all URLs resolve beside the manifest. */
export async function buildPwaAssets(webDir, staging, { installable, basePrefix }) {
  const source = join(webDir, 'src/pwa');
  await mkdir(join(staging, 'icons'), { recursive: true });
  for (const icon of ['icon.svg', 'icon-192.png', 'icon-512.png']) {
    await cp(join(source, icon), join(staging, 'icons', icon));
  }
  if (installable) {
    await cp(join(source, 'manifest.webmanifest'), join(staging, 'manifest.webmanifest'));
    const fingerprint = await computeStaticAssetFingerprint(staging);
    const swTemplate = await readFile(join(source, 'sw.js'), 'utf8');
    if (!swTemplate.includes(SW_CACHE_NAME_DEV)) {
      throw new Error('Service worker source is missing the CACHE_NAME placeholder.');
    }
    if (!swTemplate.includes(SW_MAINTENANCE_HASH_DEV)) {
      throw new Error(
        'Service worker source is missing the MAINTENANCE_SCRIPT_SHA256 placeholder.',
      );
    }
    const maintenanceHash = computeMaintenanceScriptSha256(swTemplate);
    const swBuilt = swTemplate
      .replace(SW_CACHE_NAME_DEV, `const CACHE_NAME = 'pier-static-${fingerprint}';`)
      .replace(SW_MAINTENANCE_HASH_DEV, `const MAINTENANCE_SCRIPT_SHA256 = '${maintenanceHash}';`);
    await writeFile(join(staging, 'sw.js'), swBuilt);
  }
  return [
    `<link rel="icon" type="image/svg+xml" href="${basePrefix}icons/icon.svg" />`,
    `<link rel="apple-touch-icon" href="${basePrefix}icons/icon-192.png" />`,
  ].join('\n    ');
}

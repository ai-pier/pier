import { cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

/** Package public, data-free install resources; all URLs resolve beside the manifest. */
export async function buildPwaAssets(webDir, staging, { installable, basePrefix }) {
  const source = join(webDir, 'src/pwa');
  await mkdir(join(staging, 'icons'), { recursive: true });
  for (const icon of ['icon.svg', 'icon-192.png', 'icon-512.png']) {
    await cp(join(source, icon), join(staging, 'icons', icon));
  }
  if (installable) {
    await cp(join(source, 'manifest.webmanifest'), join(staging, 'manifest.webmanifest'));
    await cp(join(source, 'sw.js'), join(staging, 'sw.js'));
  }
  return [
    `<link rel="icon" type="image/svg+xml" href="${basePrefix}icons/icon.svg" />`,
    `<link rel="apple-touch-icon" href="${basePrefix}icons/icon-192.png" />`,
  ].join('\n    ');
}

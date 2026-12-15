// This file is published at ./build-html-runtime.mjs in the portable package.
import { cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

/** Copy the packaged worker, WASM and drawing frame to the host's public root. */
export async function buildHtmlRuntime(publicRoot) {
  const out = join(publicRoot, 'assets/pier-html');
  await mkdir(out, { recursive: true });
  await cp(new URL('./assets/pier-html/', import.meta.url), out, { recursive: true });
}

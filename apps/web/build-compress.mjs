import { readdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** Minimum raw file size (bytes) worth emitting `.br` and `.gz` pre-compressed variants for. */
export const MIN_PRECOMPRESS_BYTES = 1024;

/** Maximum compressed/original ratio required to keep a pre-compressed artifact. */
export const MAX_PRECOMPRESSED_RATIO = 0.95;

/** Static text extensions eligible for build-time Brotli + Gzip pre-compression (never `.map`). */
export const PRECOMPRESSIBLE_EXTENSIONS = new Set([
  '.js',
  '.css',
  '.svg',
  '.webmanifest',
  '.html',
  '.json',
]);

const PRECOMPRESS_CONCURRENCY = 4;

export function isPrecompressibleFile(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.map') || lower.endsWith('.br') || lower.endsWith('.gz')) {
    return false;
  }
  return PRECOMPRESSIBLE_EXTENSIONS.has(extname(lower));
}

async function collectCandidateFiles(dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectCandidateFiles(fullPath, out);
    } else if (entry.isFile() && isPrecompressibleFile(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

async function compressOneFile(filePath) {
  const raw = await readFile(filePath);
  if (raw.byteLength < MIN_PRECOMPRESS_BYTES) {
    return { skipped: true, brotliBytes: 0, gzipBytes: 0, originalBytes: raw.byteLength };
  }
  const threshold = Math.floor(raw.byteLength * MAX_PRECOMPRESSED_RATIO);
  const [br, gz] = await Promise.all([
    brotliAsync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
      },
    }),
    gzipAsync(raw, { level: 9 }),
  ]);
  const writes = [];
  let brotliBytes = 0;
  let gzipBytes = 0;
  if (br.byteLength < threshold) {
    brotliBytes = br.byteLength;
    writes.push(writeFile(`${filePath}.br`, br));
  }
  if (gz.byteLength < threshold) {
    gzipBytes = gz.byteLength;
    writes.push(writeFile(`${filePath}.gz`, gz));
  }
  if (writes.length > 0) {
    await Promise.all(writes);
  }
  return { skipped: false, brotliBytes, gzipBytes, originalBytes: raw.byteLength };
}

/**
 * Emit sibling `.br` and `.gz` artifacts for eligible static text files under `rootDir`.
 * Runs once at build time so `@fastify/static` can serve pre-compressed bytes with zero runtime CPU.
 */
export async function precompressBuildOutput(rootDir) {
  const candidates = await collectCandidateFiles(rootDir);
  if (candidates.length === 0) return { processed: 0, brotliCount: 0, gzipCount: 0 };

  let cursor = 0;
  let processed = 0;
  let brotliCount = 0;
  let gzipCount = 0;

  async function worker() {
    while (cursor < candidates.length) {
      const index = cursor++;
      const result = await compressOneFile(candidates[index]);
      if (!result.skipped) {
        processed += 1;
        if (result.brotliBytes > 0) brotliCount += 1;
        if (result.gzipBytes > 0) gzipCount += 1;
      }
    }
  }

  const workerCount = Math.min(PRECOMPRESS_CONCURRENCY, candidates.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return { processed, brotliCount, gzipCount };
}

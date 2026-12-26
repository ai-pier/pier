import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const pluginRoot = fileURLToPath(new URL('..', import.meta.url));

// Base64-encoded denylist tokens so no sensitive literal appears in open-source test code.
const encodedForbiddenPatterns = [
  'Ynl0ZWRhbmNl',
  'Ynl0ZWQub3Jn',
  'ZmFrZW1vZGVs',
  'Y29kZXY=',
  'c2xhcmRhcg==',
  'bGFya29mZmljZQ==',
  'ZmVpc2h1',
  'bGFyaw==',
  'eHViYWlmdQ==',
  'Z29vZnk=',
  'bWlhb2Rh',
  'ZGV2aW5mcmE=',
  'L2RhdGEwMC8=',
  '5pa56Iif',
  '5a2X6IqC',
  '6aOe5Lmm',
];

function collectTextFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTextFiles(full));
    } else if (/\.(?:ts|tsx|css|mjs|json|md)$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

test('OSS sanitization audit: zero internal terms, domains, usernames, or private paths', () => {
  const forbidden = encodedForbiddenPatterns.map((b64) =>
    Buffer.from(b64, 'base64').toString('utf8').toLowerCase(),
  );
  const files = collectTextFiles(pluginRoot);
  assert.ok(files.length >= 20, `expected >= 20 plugin files, got ${files.length}`);

  const hits: string[] = [];
  for (const file of files) {
    const content = readFileSync(file, 'utf8').toLowerCase();
    for (const token of forbidden) {
      if (content.includes(token)) {
        hits.push(`${file} matched forbidden token (${token.length} chars)`);
      }
    }
    if (/\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(content)) {
      hits.push(`${file} matched private 10.x IP`);
    }
  }
  assert.deepEqual(hits, []);
});

test('engineering quality gate: all .ts/.tsx/.css files <= 600 lines, zero production any, and zero setInterval', () => {
  const files = collectTextFiles(pluginRoot).filter((f) => /\.(?:ts|tsx|css)$/i.test(f));
  const lineViolations: string[] = [];
  const anyViolations: string[] = [];
  const intervalViolations: string[] = [];

  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const lines = text.trimEnd().split('\n').length;
    if (lines > 600) {
      lineViolations.push(`${file}: ${lines} lines > 600`);
    }
    if (!file.includes('/test/') && /\.(?:ts|tsx)$/.test(file)) {
      if (/\b:\s*any\b|\bas\s+any\b|<any>/.test(text)) {
        anyViolations.push(file);
      }
      if (/\bsetInterval\s*\(/.test(text)) {
        intervalViolations.push(file);
      }
    }
  }

  assert.deepEqual(lineViolations, []);
  assert.deepEqual(anyViolations, []);
  assert.deepEqual(intervalViolations, []);
});

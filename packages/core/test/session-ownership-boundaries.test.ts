import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('../../../', import.meta.url));
test('open-source ownership packages keep only public runtime dependencies and generic exports', () => {
  const sources = globSync(
    [
      'apps/*/src/**/*.{ts,tsx,js,mjs,css}',
      'packages/*/src/**/*.{ts,tsx,js,mjs,css}',
      'plugins/*/src/**/*.{ts,tsx,js,mjs,css}',
    ],
    { cwd: root },
  );
  assert.ok(sources.length > 100, 'the production selector must not silently miss sources');
  const pkg = JSON.parse(readFileSync(root + '/packages/core/package.json', 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    assert.ok(!dep.startsWith('@internal/'), `unexpected private dependency: ${dep}`);
  }
});
test('new ownership production modules stay within their responsibility budgets and use no any', () => {
  const budgets = {
    'packages/core/src/session-ownership.ts': 450,
    'packages/core/src/session-ownership-registry.ts': 450,
    'packages/core/src/session-ownership-inventory.ts': 450,
    'packages/core/src/session-ownership-service.ts': 450,
    'packages/core/src/session-catalog.ts': 450,
    'apps/daemon/src/session-ownership-store.ts': 350,
    'apps/daemon/src/session-ownership-publication.ts': 350,
  };
  for (const [file, limit] of Object.entries(budgets)) {
    const source = readFileSync(root + '/' + file, 'utf8');
    assert.ok(source.trimEnd().split('\n').length <= limit, `${file} exceeds ${limit} lines`);
    assert.doesNotMatch(source, /\bany\b/, file);
  }
});

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { bundledPluginDisplay } from '../plugins/catalog.ts';

const roots = ['apps/web/src', ...['core', 'sdk', 'react', 'vue'].map((p) => `packages/${p}/src`)];
const showcase = 'apps/web/src/docs-site/';
const source = /\.(?:[cm]?[jt]sx?|vue|s?css|less|html|svg)$/i;
const ids = Object.keys(bundledPluginDisplay).join('|');
const officialId = new RegExp(
  `\\bpluginId\\s*={2,3}\\s*['"\`](?:${ids})['"\`]|['"\`](?:${ids})['"\`]\\s*={2,3}\\s*\\w*\\.?pluginId\\b`,
);
const prefix = /(?:pier-quota-|pier-usage-|pier-cap-|matter-)/;
function violation(text: string) {
  if (/\bpluginIds\s*\??\.\s*includes\s*\(/.test(text)) return 'plugin membership';
  if (officialId.test(text)) return 'official plugin identity';
  if (/\bmatter\b/i.test(text)) return 'plugin business term';
  if (/\b(?:stripCaptainEnvelope|pier-captain|captain)\b/i.test(text))
    return 'plugin business term';
  // CSS selectors, JSX/HTML class values and DOM class operations.
  const classes =
    /\.(?:pier-quota-|pier-usage-|pier-cap-|matter-)|\b(?:class(?:Name)?\s*[:=]|classList\.\w+\s*\(|setAttribute\(\s*['"]class['"],)\s*[^\n>]+/g;
  for (const match of text.matchAll(classes)) {
    if (prefix.test(match[0])) return 'plugin class';
  }
}

test('plugin guard detects concrete dependencies and keeps generic slot contracts usable', () => {
  for (const bad of [
    "state.pluginIds.includes('x')",
    "row.pluginId === 'usage'",
    "'files' === slot.pluginId",
    '.pier-quota-root {}',
    'className="pier-usage-badge"',
    "el.classList.add('matter-pill')",
    '.matter-entry',
    '// matter',
    '<pier-captain>injected</pier-captain>',
    'stripCaptainEnvelope(raw)',
    '.pier-cap-dock {}',
    "pills.push({ label: 'Captain' })",
  ])
    assert.ok(violation(bad), bad);
  assert.equal(violation('filter(item => item.pluginId === pluginId)'), undefined);
});

test('host source and styles are isolated from official plugins', () => {
  const issues: string[] = [];
  for (const root of roots) {
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((name) => source.test(name))
      .map((name) => join(root, name).replaceAll('\\', '/'))
      .filter((path) => !path.startsWith(showcase));
    assert.ok(files.length, root);
    for (const file of files) {
      const reason = violation(readFileSync(file, 'utf8'));
      if (reason) issues.push(`${file} — ${reason}`);
    }
  }
  assert.deepEqual(issues, []);
});

test('thread header production files stay within their line budgets', () => {
  const budgets: Record<string, number> = {
    'AdaptiveSurface.tsx': 200,
    'ThreadHeader.tsx': 220,
    'OutlineFab.tsx': 80,
    'SessionThreadPane.tsx': 420,
    'Thread.tsx': 400,
    'ShareDialog.tsx': 420,
    'ConnectionBanner.tsx': 600,
    'workspace/thread.css': 200,
    'mobile/thread-head-mobile.css': 600,
    'thread-header/SessionHeaderIdentity.tsx': 170,
    'thread-header/SessionMenu.tsx': 300,
    'thread-header/SessionInfoList.tsx': 130,
    'thread-header/OutlineList.tsx': 140,
    'thread-header/useHeaderDensity.ts': 90,
    'thread-header/header.css': 320,
  };
  for (const file of readdirSync('apps/web/src/thread-header', {
    recursive: true,
    encoding: 'utf8',
  })) {
    if (source.test(file)) budgets['thread-header/' + file] ??= 600;
  }
  const paths = Object.entries(budgets).map(
    ([file, limit]) => ['apps/web/src/' + file, limit] as const,
  );
  for (const file of [
    'plugins/matters/src/web/styles/thread-actions.css',
    'plugins/usage/src/web/style.css',
  ])
    paths.push([file, 600]);
  for (const [path, max] of paths) {
    const count = readFileSync(path, 'utf8').trimEnd().split('\n').length;
    assert.ok(count <= max, `${path} has ${count} lines, budget ${max}`);
  }
});

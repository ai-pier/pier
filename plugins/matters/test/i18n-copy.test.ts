import assert from 'node:assert/strict';
import test from 'node:test';
import { mc } from '../src/web/i18n.ts';

function leafPaths(value: unknown, prefix = ''): string[] {
  if (typeof value === 'string') return [prefix];
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) =>
      leafPaths(child, prefix ? `${prefix}.${key}` : key),
    );
  }
  throw new Error(`Unsupported copy node at ${prefix}`);
}

test('zh and en matter copy share the exact same key tree and have no empty strings', () => {
  const zh = mc(false);
  const en = mc(true);
  const zhKeys = leafPaths(zh).sort();
  const enKeys = leafPaths(en).sort();
  assert.deepEqual(enKeys, zhKeys, 'English copy must cover every Chinese key');
  for (const key of zhKeys) {
    const zhValue = key.split('.').reduce<unknown>((acc, part) => {
      if (!acc || typeof acc !== 'object') return undefined;
      return (acc as Record<string, unknown>)[part];
    }, zh);
    const enValue = key.split('.').reduce<unknown>((acc, part) => {
      if (!acc || typeof acc !== 'object') return undefined;
      return (acc as Record<string, unknown>)[part];
    }, en);
    assert.equal(typeof zhValue, 'string', `zh.${key} must be a string`);
    assert.equal(typeof enValue, 'string', `en.${key} must be a string`);
    assert.ok((zhValue as string).trim().length > 0, `zh.${key} must not be empty`);
    assert.ok((enValue as string).trim().length > 0, `en.${key} must not be empty`);
  }
});

test('observe-only copy never leaks internal identifiers into user-facing strings', () => {
  const all = [...leafPaths(mc(false)), ...leafPaths(mc(true))];
  const needles = ['autoCallback', 'pendingCallback', 'autoWakeSupervisors', 'delegationId'];
  for (const key of all) {
    for (const dict of [mc(false), mc(true)]) {
      const value = key.split('.').reduce<unknown>((acc, part) => {
        if (!acc || typeof acc !== 'object') return undefined;
        return (acc as Record<string, unknown>)[part];
      }, dict);
      if (typeof value === 'string') {
        for (const needle of needles) {
          assert.ok(!value.includes(needle), `${key} leaks internal identifier ${needle}`);
        }
      }
    }
  }
});

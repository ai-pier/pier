import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertDistDependentFilesExist,
  DIST_DEPENDENT_TEST_FILES,
  filterFilesByGroup,
  parseShardSpec,
  parseTestConcurrency,
  parseTestGroup,
  partitionFiles,
  resolveTestFileWeights,
  shardFiles,
  TEST_FILE_WEIGHTS,
} from '../scripts/test-shards.ts';

const files = Array.from(
  { length: 37 },
  (_, i) => `tests/file-${String(i).padStart(3, '0')}.test.ts`,
);

test('partition union equals the full input set', () => {
  for (const total of [1, 2, 3, 4, 5, 8]) {
    const shards = partitionFiles(files, total);
    const union = shards.flat().sort();
    assert.deepEqual(union, [...files].sort(), `union mismatch for total=${total}`);
  }
});

test('partition shards are pairwise disjoint', () => {
  for (const total of [2, 3, 4, 7]) {
    const shards = partitionFiles(files, total);
    const seen = new Set<string>();
    for (const shard of shards) {
      for (const file of shard) {
        assert.equal(seen.has(file), false, `duplicate file ${file} in total=${total}`);
        seen.add(file);
      }
    }
  }
});

test('partition is deterministic across runs', () => {
  const first = partitionFiles(files, 3);
  const second = partitionFiles([...files].reverse(), 3);
  // Input order must not change the canonical partition.
  assert.deepEqual(first, second);
  assert.deepEqual(partitionFiles(files, 3), partitionFiles(files, 3));
});

test('shard sizes differ by at most one for equal weights', () => {
  const shards = partitionFiles(files, 3);
  const sizes = shards.map((shard) => shard.length);
  assert.equal(Math.max(...sizes) - Math.min(...sizes), 1);
  assert.deepEqual(sizes, [13, 12, 12]);
});

test('LPT weights keep total load balanced and still cover every file', () => {
  const weighted = ['heavy-a', 'heavy-b', 'mid-c', 'light-d', 'light-e'];
  const weights = new Map([
    ['heavy-a', 90],
    ['heavy-b', 80],
    ['mid-c', 40],
    ['light-d', 5],
    ['light-e', 5],
  ]);
  const shards = partitionFiles(weighted, 2, weights);
  const load = shards.map((shard) =>
    shard.reduce((sum, file) => sum + (weights.get(file) ?? 1), 0),
  );
  assert.deepEqual(load, [100, 120]);
  assert.deepEqual(shards.flat().sort(), [...weighted].sort());
  // The two heaviest files must land on different shards.
  const heavyShards = shards.filter(
    (shard) => shard.includes('heavy-a') || shard.includes('heavy-b'),
  );
  assert.equal(heavyShards.length, 2);
  assert.ok(shards[0]!.includes('heavy-a'));
  assert.ok(shards[1]!.includes('heavy-b'));
});

test('parseShardSpec accepts valid 1-based boundaries', () => {
  assert.deepEqual(parseShardSpec('1/3'), { index: 1, total: 3 });
  assert.deepEqual(parseShardSpec('3/3'), { index: 3, total: 3 });
  assert.deepEqual(parseShardSpec('  2/4  '), { index: 2, total: 4 });
  assert.equal(parseShardSpec(undefined), undefined);
  assert.equal(parseShardSpec(''), undefined);
});

test('parseShardSpec fails closed on malformed or out-of-range values', () => {
  for (const bad of [
    '0/3',
    '4/3',
    '3/2',
    '1/0',
    '1',
    '1/',
    '/3',
    '1/3/4',
    '-1/3',
    '1.5/3',
    'abc/3',
    '1/x',
    '99999999999999999999/3',
  ]) {
    assert.throws(() => parseShardSpec(bad), /Invalid --shard/, `expected rejection for ${bad}`);
  }
});

test('shardFiles returns the requested slice and empty shards are allowed', () => {
  const spec = parseShardSpec('2/3')!;
  const shard = shardFiles(files, spec);
  assert.equal(shard.length, 12);
  // Equal-weight round-robin assigns the second file to shard 2.
  assert.equal(shard[0], files[1]);
  assert.deepEqual(shardFiles([], parseShardSpec('1/3')!), []);
});

test('partitionFiles rejects invalid totals', () => {
  assert.throws(() => partitionFiles(files, 0), /Invalid shard total/);
  assert.throws(() => partitionFiles(files, -2), /Invalid shard total/);
  assert.throws(() => partitionFiles(files, 1.5), /Invalid shard total/);
});

test('resolveTestFileWeights prefers explicit hints and applies category baselines', () => {
  const weights = resolveTestFileWeights([
    'tests/cockpit-embed-recovery-height.test.ts',
    'tests/wave2-u4-vue-callback-stability-web.test.ts',
    'tests/wave2-u4-callback-stability-web.test.ts',
    'tests/wave2-frontend-unit.test.ts',
    'tests/ordinary-unit.test.ts',
    'tests/plugin-e2e.test.mjs',
  ]);
  assert.equal(weights.get('tests/cockpit-embed-recovery-height.test.ts'), 26);
  assert.equal(weights.get('tests/wave2-u4-vue-callback-stability-web.test.ts'), 9);
  assert.equal(weights.get('tests/wave2-u4-callback-stability-web.test.ts'), 7);
  assert.equal(weights.get('tests/wave2-frontend-unit.test.ts'), 3);
  assert.equal(weights.get('tests/ordinary-unit.test.ts'), 1);
  assert.equal(weights.get('tests/plugin-e2e.test.mjs'), 4);
});

test('every Wave-2 browser suite carries a weight above the unit baseline', () => {
  // Guard the balancing registration: a new Playwright wave2-* file must not
  // silently fall through to weight 1 and cluster on one shard.
  const wave2Web = [
    'tests/wave2-u4-vue-callback-stability-web.test.ts',
    'tests/wave2-u4-callback-stability-web.test.ts',
    'tests/wave2-u7-files-race-web.test.ts',
    'tests/wave2-u11-screen-probe-web.test.ts',
  ];
  const weights = resolveTestFileWeights(wave2Web);
  for (const file of wave2Web) {
    assert.ok(
      (weights.get(file) ?? 0) >= 5,
      `${file} should be registered as a heavy browser suite`,
    );
  }
  // Explicit map keys must all be repo-relative workspace test paths matching TEST_FILE_PATTERNS.
  const validTestKeyPattern =
    /^(?:tests|apps\/[^/]+\/test|packages\/[^/]+\/test|plugins\/[^/]+\/tests?)\//;
  for (const key of TEST_FILE_WEIGHTS.keys()) {
    assert.ok(validTestKeyPattern.test(key), `unexpected weight key: ${key}`);
  }
});

test('parseTestGroup accepts valid groups and fails closed on invalid values', () => {
  assert.equal(parseTestGroup(undefined), 'all');
  assert.equal(parseTestGroup(''), 'all');
  assert.equal(parseTestGroup('  unit  '), 'unit');
  assert.equal(parseTestGroup('node'), 'node');
  assert.equal(parseTestGroup('browser'), 'browser');
  assert.equal(parseTestGroup('dist'), 'dist');
  assert.equal(parseTestGroup('all'), 'all');
  for (const bad of ['e2e', 'units', 'DIST', '1']) {
    assert.throws(() => parseTestGroup(bad), /Invalid --group/);
  }
});

test('parseTestConcurrency defaults to 1 and fails closed outside 1..4', () => {
  assert.equal(parseTestConcurrency(undefined), 1);
  assert.equal(parseTestConcurrency(''), 1);
  assert.equal(parseTestConcurrency('1'), 1);
  assert.equal(parseTestConcurrency('2'), 2);
  assert.equal(parseTestConcurrency(' 4 '), 4);
  for (const bad of ['0', '5', '-1', '1.5', 'abc', '2a']) {
    assert.throws(() => parseTestConcurrency(bad), /Invalid --concurrency/);
  }
});

test('filterFilesByGroup cleanly splits unit and dist into disjoint sets', () => {
  const sample = [...files, ...DIST_DEPENDENT_TEST_FILES];
  const unit = filterFilesByGroup(sample, 'unit');
  const dist = filterFilesByGroup(sample, 'dist');
  const all = filterFilesByGroup(sample, 'all');

  assert.deepEqual(dist, [...DIST_DEPENDENT_TEST_FILES]);
  assert.deepEqual(unit, files);
  assert.deepEqual(all, sample);

  const unitShards = partitionFiles(unit, 8);
  const combined = [...unitShards.flat(), ...dist].sort();
  assert.equal(new Set(combined).size, combined.length);
  assert.deepEqual(combined, [...sample].sort());
});

test('assertDistDependentFilesExist fails closed when any dist file is missing', () => {
  assert.doesNotThrow(() =>
    assertDistDependentFilesExist([...files, ...DIST_DEPENDENT_TEST_FILES]),
  );
  assert.throws(
    () => assertDistDependentFilesExist(files),
    /DIST_DEPENDENT_TEST_FILES contains missing test file/,
  );
});

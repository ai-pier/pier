// Assert that the CI test matrix partitions exactly the file set test.mjs
// selects: every shard/group must be pairwise disjoint and their union must
// equal the full list with zero omissions and zero duplicates.
//
// Usage:
//   node scripts/check-shard-coverage.mjs                                    # Default 3-group split (4 node + 10 browser + dist)
//   node scripts/check-shard-coverage.mjs --node-shards=4 --browser-shards=10
//   node scripts/check-shard-coverage.mjs --unit-shards=8                    # Legacy 2-group split (8 unit + dist)
//   node scripts/check-shard-coverage.mjs 3                                  # Legacy full-suite N-shard mode
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertDistDependentFilesExist,
  discoverTestFiles,
  DIST_DEPENDENT_TEST_FILES,
  filterFilesByGroup,
  partitionFiles,
  resolveTestFileWeights,
} from './test-shards.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rawArgs = process.argv.slice(2);

let mode = 'three-way';
let nodeTotal = 4;
let browserTotal = 10;
let unitTotal = 8;
let legacyTotal = 3;

function parsePositiveInt(value, flagName) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${flagName} value "${value}": expected a positive integer.`);
  }
  return parsed;
}

if (rawArgs.length === 0) {
  if (process.env.SHARD_TOTAL && !process.env.UNIT_SHARD_TOTAL && !process.env.NODE_SHARD_TOTAL) {
    mode = 'legacy';
    legacyTotal = parsePositiveInt(process.env.SHARD_TOTAL, 'SHARD_TOTAL');
  } else if (process.env.UNIT_SHARD_TOTAL && !process.env.NODE_SHARD_TOTAL) {
    mode = 'unit-split';
    unitTotal = parsePositiveInt(process.env.UNIT_SHARD_TOTAL, 'UNIT_SHARD_TOTAL');
  } else {
    mode = 'three-way';
    nodeTotal = parsePositiveInt(process.env.NODE_SHARD_TOTAL ?? '4', 'NODE_SHARD_TOTAL');
    browserTotal = parsePositiveInt(process.env.BROWSER_SHARD_TOTAL ?? '10', 'BROWSER_SHARD_TOTAL');
  }
} else if (rawArgs.length === 1 && rawArgs[0].startsWith('--unit-shards=')) {
  mode = 'unit-split';
  unitTotal = parsePositiveInt(rawArgs[0].slice('--unit-shards='.length), '--unit-shards');
} else if (rawArgs.length === 1 && /^\d+$/.test(rawArgs[0])) {
  mode = 'legacy';
  legacyTotal = parsePositiveInt(rawArgs[0], 'shard total');
} else {
  let sawNode = false;
  let sawBrowser = false;
  for (const arg of rawArgs) {
    if (arg.startsWith('--node-shards=')) {
      nodeTotal = parsePositiveInt(arg.slice('--node-shards='.length), '--node-shards');
      sawNode = true;
    } else if (arg.startsWith('--browser-shards=')) {
      browserTotal = parsePositiveInt(arg.slice('--browser-shards='.length), '--browser-shards');
      sawBrowser = true;
    } else {
      throw new Error(
        `Invalid arguments "${rawArgs.join(' ')}": expected no args, --node-shards=<N> --browser-shards=<M>, --unit-shards=<N>, or <N>.`,
      );
    }
  }
  if (!sawNode || !sawBrowser) {
    throw new Error(
      `Invalid arguments "${rawArgs.join(' ')}": both --node-shards=<N> and --browser-shards=<M> are required together.`,
    );
  }
  mode = 'three-way';
}

function assertExactPartition(all, buckets, label) {
  const combined = buckets.flat().sort();
  const unique = new Set(combined);
  if (unique.size !== combined.length) {
    const counts = new Map();
    for (const file of combined) counts.set(file, (counts.get(file) ?? 0) + 1);
    const duplicated = [...counts.entries()].filter(([, count]) => count > 1);
    throw new Error(`${label} overlap: ${duplicated.map(([f]) => f).join(', ')}`);
  }
  if (combined.length !== all.length || combined.some((file, i) => file !== all[i])) {
    const missing = all.filter((file) => !unique.has(file));
    const extra = combined.filter((file) => !new Set(all).has(file));
    throw new Error(
      `${label} union does not match full selection (missing ${missing.length}, extra ${extra.length})`,
    );
  }
}

// Always verify every entry in DIST_DEPENDENT_TEST_FILES exists on disk.
for (const relPath of DIST_DEPENDENT_TEST_FILES) {
  const absPath = resolve(root, relPath);
  if (!existsSync(absPath)) {
    throw new Error(`DIST_DEPENDENT_TEST_FILES entry does not exist: ${relPath}`);
  }
}

const allRel = discoverTestFiles(root);
if (allRel.length === 0) throw new Error('discoverTestFiles selected no files');
assertDistDependentFilesExist(allRel);

// One lightweight CLI cross-check guarantees scripts/test.mjs resolves the
// exact same canonical file list as the in-process shard helper.
const cliCheck = spawnSync(process.execPath, ['scripts/test.mjs', '--list-files'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});
if (cliCheck.error) throw cliCheck.error;
if (cliCheck.status !== 0) {
  throw new Error(`test.mjs --list-files exited ${cliCheck.status}\n${cliCheck.stderr}`);
}
const cliAll = cliCheck.stdout
  .split('\n')
  .map((line) => line.trim())
  .filter(Boolean)
  .sort();
const allAbs = allRel.map((file) => resolve(root, file)).sort();
assertExactPartition(allAbs, [cliAll], 'test.mjs --list-files vs discoverTestFiles');

const toAbs = (files) => files.map((file) => resolve(root, file)).sort();

if (mode === 'legacy') {
  const shards = partitionFiles(allRel, legacyTotal, resolveTestFileWeights(allRel)).map(toAbs);
  assertExactPartition(allAbs, shards, `Shards (1..${legacyTotal})`);
  console.log(
    `Shard coverage OK: ${allRel.length} files partitioned into ${legacyTotal} disjoint shards.`,
  );
  for (let i = 0; i < legacyTotal; i += 1) {
    console.log(`  shard ${i + 1}/${legacyTotal}: ${shards[i].length} files`);
  }
} else if (mode === 'unit-split') {
  const unitRel = filterFilesByGroup(allRel, 'unit', { rootDir: root });
  const distRel = filterFilesByGroup(allRel, 'dist', { rootDir: root });
  const unitShards = partitionFiles(unitRel, unitTotal, resolveTestFileWeights(unitRel)).map(toAbs);
  const distAbs = toAbs(distRel);
  const expectedDist = toAbs(DIST_DEPENDENT_TEST_FILES);
  if (
    distAbs.length !== expectedDist.length ||
    distAbs.some((file, i) => file !== expectedDist[i])
  ) {
    throw new Error(
      `Dist group mismatch: expected ${expectedDist.length} files from DIST_DEPENDENT_TEST_FILES, got ${distAbs.length}`,
    );
  }
  assertExactPartition(
    allAbs,
    [...unitShards, distAbs],
    `Unit shards (1..${unitTotal}) + dist group`,
  );
  console.log(
    `Shard coverage OK: ${allRel.length} files = ${unitRel.length} unit files (${unitTotal} disjoint shards) + ${distRel.length} dist files.`,
  );
  for (let i = 0; i < unitTotal; i += 1) {
    console.log(`  unit shard ${i + 1}/${unitTotal}: ${unitShards[i].length} files`);
  }
  console.log(`  dist group: ${distRel.length} files`);
} else {
  const nodeRel = filterFilesByGroup(allRel, 'node', { rootDir: root });
  const browserRel = filterFilesByGroup(allRel, 'browser', { rootDir: root });
  const distRel = filterFilesByGroup(allRel, 'dist', { rootDir: root });
  const nodeWeights = resolveTestFileWeights(nodeRel);
  const browserWeights = resolveTestFileWeights(browserRel);
  const nodeShardsRel = partitionFiles(nodeRel, nodeTotal, nodeWeights);
  const browserShardsRel = partitionFiles(browserRel, browserTotal, browserWeights);
  const nodeShards = nodeShardsRel.map(toAbs);
  const browserShards = browserShardsRel.map(toAbs);
  const distAbs = toAbs(distRel);
  const expectedDist = toAbs(DIST_DEPENDENT_TEST_FILES);
  if (
    distAbs.length !== expectedDist.length ||
    distAbs.some((file, i) => file !== expectedDist[i])
  ) {
    throw new Error(
      `Dist group mismatch: expected ${expectedDist.length} files from DIST_DEPENDENT_TEST_FILES, got ${distAbs.length}`,
    );
  }
  assertExactPartition(
    allAbs,
    [...nodeShards, ...browserShards, distAbs],
    `Node shards (1..${nodeTotal}) + browser shards (1..${browserTotal}) + dist group`,
  );
  const sumWeight = (files, weights) =>
    files.reduce((sum, file) => sum + (weights.get(file) ?? 1), 0);
  console.log(
    `Shard coverage OK: ${allRel.length} files = ${nodeRel.length} node (${nodeTotal} shards) + ${browserRel.length} browser (${browserTotal} shards) + ${distRel.length} dist.`,
  );
  for (let i = 0; i < nodeTotal; i += 1) {
    console.log(
      `  node shard ${i + 1}/${nodeTotal}: ${nodeShardsRel[i].length} files (est. ${sumWeight(nodeShardsRel[i], nodeWeights)}s)`,
    );
  }
  for (let i = 0; i < browserTotal; i += 1) {
    console.log(
      `  browser shard ${i + 1}/${browserTotal}: ${browserShardsRel[i].length} files (est. ${sumWeight(browserShardsRel[i], browserWeights)}s)`,
    );
  }
  console.log(`  dist group: ${distRel.length} files`);
}

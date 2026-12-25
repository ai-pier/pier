// Assert that the CI test matrix partitions exactly the file set test.mjs
// selects: every shard/group must be pairwise disjoint and their union must
// equal the full list with zero omissions and zero duplicates.
//
// Usage:
//   node scripts/check-shard-coverage.mjs                 # Release split mode (8 unit shards + dist group)
//   node scripts/check-shard-coverage.mjs --unit-shards=8 # Explicit unit shard count + dist group
//   node scripts/check-shard-coverage.mjs 3               # Legacy full-suite N-shard mode
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIST_DEPENDENT_TEST_FILES } from './test-shards.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rawArgs = process.argv.slice(2);

let mode = 'split';
let total = 8;

if (rawArgs.length === 0) {
  if (process.env.SHARD_TOTAL && !process.env.UNIT_SHARD_TOTAL) {
    mode = 'legacy';
    total = Number(process.env.SHARD_TOTAL);
  } else {
    mode = 'split';
    total = Number(process.env.UNIT_SHARD_TOTAL ?? '8');
  }
} else if (rawArgs.length === 1 && rawArgs[0].startsWith('--unit-shards=')) {
  mode = 'split';
  total = Number(rawArgs[0].slice('--unit-shards='.length));
} else if (rawArgs.length === 1 && /^\d+$/.test(rawArgs[0])) {
  mode = 'legacy';
  total = Number(rawArgs[0]);
} else {
  throw new Error(
    `Invalid arguments "${rawArgs.join(' ')}": expected no args, --unit-shards=<N>, or <N>.`,
  );
}

if (!Number.isSafeInteger(total) || total < 1) {
  throw new Error(`Invalid shard total: ${String(total)}`);
}

function listFiles(args) {
  const result = spawnSync(process.execPath, ['scripts/test.mjs', ...args], {
    cwd: root,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`test.mjs ${args.join(' ')} exited ${result.status}\n${result.stderr}`);
  }
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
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

const all = listFiles(['--list-files']);
if (all.length === 0) throw new Error('test.mjs selected no files');

if (mode === 'legacy') {
  const shards = [];
  for (let index = 1; index <= total; index += 1) {
    shards.push(listFiles(['--list-files', `--shard=${index}/${total}`]));
  }
  assertExactPartition(all, shards, `Shards (1..${total})`);
  console.log(`Shard coverage OK: ${all.length} files partitioned into ${total} disjoint shards.`);
  for (let i = 0; i < total; i += 1) {
    console.log(`  shard ${i + 1}/${total}: ${shards[i].length} files`);
  }
} else {
  const unitShards = [];
  for (let index = 1; index <= total; index += 1) {
    unitShards.push(listFiles(['--list-files', '--group=unit', `--shard=${index}/${total}`]));
  }
  const distFiles = listFiles(['--list-files', '--group=dist']);
  const expectedDist = DIST_DEPENDENT_TEST_FILES.map((file) => resolve(root, file)).sort();
  if (
    distFiles.length !== expectedDist.length ||
    distFiles.some((file, i) => file !== expectedDist[i])
  ) {
    throw new Error(
      `Dist group mismatch: expected ${expectedDist.length} files from DIST_DEPENDENT_TEST_FILES, got ${distFiles.length}`,
    );
  }
  assertExactPartition(all, [...unitShards, distFiles], `Unit shards (1..${total}) + dist group`);
  const unitTotal = unitShards.reduce((sum, shard) => sum + shard.length, 0);
  console.log(
    `Shard coverage OK: ${all.length} files = ${unitTotal} unit files (${total} disjoint shards) + ${distFiles.length} dist files.`,
  );
  for (let i = 0; i < total; i += 1) {
    console.log(`  unit shard ${i + 1}/${total}: ${unitShards[i].length} files`);
  }
  console.log(`  dist group: ${distFiles.length} files`);
}

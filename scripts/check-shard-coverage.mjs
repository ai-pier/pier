// Assert that the --shard matrix partitions exactly the file set test.mjs
// selects: the union of every shard must equal the full list with no overlap.
// Run before the matrix fans out so a wiring mistake fails the build job
// instead of silently skipping or double-running tests.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const total = Number(process.argv[2] ?? process.env.SHARD_TOTAL ?? '3');
if (!Number.isSafeInteger(total) || total < 1) {
  throw new Error(`Invalid shard total: ${String(process.argv[2] ?? process.env.SHARD_TOTAL)}`);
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

const all = listFiles(['--list-files']);
if (all.length === 0) throw new Error('test.mjs selected no files');

const shards = [];
for (let index = 1; index <= total; index += 1) {
  shards.push(listFiles(['--list-files', `--shard=${index}/${total}`]));
}

const combined = shards.flat().sort();
const unique = new Set(combined);
if (unique.size !== combined.length) {
  const counts = new Map();
  for (const file of combined) counts.set(file, (counts.get(file) ?? 0) + 1);
  const duplicated = [...counts.entries()].filter(([, count]) => count > 1);
  throw new Error(`Shards overlap: ${duplicated.map(([f]) => f).join(', ')}`);
}

if (combined.length !== all.length || combined.some((file, i) => file !== all[i])) {
  const missing = all.filter((file) => !unique.has(file));
  const extra = combined.filter((file) => !new Set(all).has(file));
  throw new Error(
    `Shard union does not match the full selection (missing ${missing.length}, extra ${extra.length})`,
  );
}

console.log(`Shard coverage OK: ${all.length} files partitioned into ${total} disjoint shards.`);
for (let i = 0; i < total; i += 1) {
  console.log(`  shard ${i + 1}/${total}: ${shards[i].length} files`);
}

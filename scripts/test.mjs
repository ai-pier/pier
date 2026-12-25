// Resolve explicit files before starting one serial runner. Reject a misspelled
// selector rather than accidentally expanding it to the complete suite.
import { existsSync, globSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  assertDistDependentFilesExist,
  filterFilesByGroup,
  parseShardSpec,
  parseTestGroup,
  resolveTestFileWeights,
  shardFiles,
} from './test-shards.ts';

const patterns = [
  'tests/*.test.{ts,mjs}',
  'apps/*/test/*.test.{ts,mjs}',
  'packages/*/test/*.test.{ts,mjs}',
  'plugins/*/test/*.test.{ts,mjs}',
];
const available = globSync(patterns).sort();

const rawArgs = process.argv.slice(2).filter((arg) => arg !== '--');
let listFiles = false;
let shardValue;
let groupValue;
const options = [];
const requested = [];
for (const arg of rawArgs) {
  if (arg === '--list-files') {
    listFiles = true;
  } else if (arg.startsWith('--shard=')) {
    shardValue = arg.slice('--shard='.length);
  } else if (arg.startsWith('--group=')) {
    groupValue = arg.slice('--group='.length);
  } else if (arg.startsWith('--test-name-pattern=') || arg.startsWith('--test-skip-pattern=')) {
    options.push(arg);
  } else {
    requested.push(arg);
  }
}
if (shardValue === undefined && process.env.SHARD_INDEX && process.env.SHARD_TOTAL) {
  shardValue = `${process.env.SHARD_INDEX}/${process.env.SHARD_TOTAL}`;
}
if (groupValue === undefined && process.env.TEST_GROUP) {
  groupValue = process.env.TEST_GROUP;
}
// Fail closed on malformed group/shard specs before touching the file list.
const group = parseTestGroup(groupValue);
const shard = parseShardSpec(shardValue);
if (group !== 'all') {
  assertDistDependentFilesExist(available);
}

const selected = requested.length ? requested : available;
for (const file of selected) {
  if (
    !existsSync(file) ||
    !available.some((candidate) => realpathSync(candidate) === realpathSync(file))
  ) {
    throw new Error('Unknown test file selector: ' + file);
  }
}
if (!selected.length) throw new Error('No test files selected');

const grouped = filterFilesByGroup(selected, group);
const files = shard ? shardFiles(grouped, shard, resolveTestFileWeights(grouped)) : grouped;

// Print the resolved, shard-filtered list for CI completeness checks and exit
// without spawning a runner. Paths are absolute so different callers compare
// the same canonical strings.
if (listFiles) {
  for (const file of files) console.log(resolve(file));
  process.exit(0);
}

// An empty shard is a valid no-op (e.g. an explicit selector narrower than
// the matrix); never fall through to Node's default discovery, which could run
// unrelated tests.
if (!files.length) {
  const scope = shard ? `Shard ${shard.index}/${shard.total}` : 'Selection';
  console.error(`${scope} selected no test files; nothing to run.`);
  process.exit(0);
}
const args = ['--test', '--test-concurrency=1', ...options, ...files.map((file) => resolve(file))];
console.error('node', ...args);
const run = spawnSync(process.execPath, args, { stdio: 'inherit' });
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;

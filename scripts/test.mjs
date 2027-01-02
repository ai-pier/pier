// Resolve explicit files before starting the test runner. Reject a misspelled
// selector rather than accidentally expanding it to the complete suite.
// Defaults to --test-concurrency=1 for local anti-OOM safety; CI runners may
// opt into bounded parallelism (1..4) via --concurrency=<N> or
// PIER_TEST_CONCURRENCY=<N>.
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  assertDistDependentFilesExist,
  discoverTestFiles,
  filterFilesByGroup,
  parseShardSpec,
  parseTestConcurrency,
  parseTestGroup,
  resolveTestFileWeights,
  shardFiles,
} from './test-shards.ts';

const available = discoverTestFiles();

const rawArgs = process.argv.slice(2).filter((arg) => arg !== '--');
let listFiles = false;
let shardValue;
let groupValue;
let concurrencyValue;
const options = [];
const requested = [];
for (const arg of rawArgs) {
  if (arg === '--list-files') {
    listFiles = true;
  } else if (arg.startsWith('--shard=')) {
    shardValue = arg.slice('--shard='.length);
  } else if (arg.startsWith('--group=')) {
    groupValue = arg.slice('--group='.length);
  } else if (arg.startsWith('--concurrency=')) {
    concurrencyValue = arg.slice('--concurrency='.length);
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
if (concurrencyValue === undefined && process.env.PIER_TEST_CONCURRENCY) {
  concurrencyValue = process.env.PIER_TEST_CONCURRENCY;
}
// Fail closed on malformed group/shard/concurrency specs before touching the file list.
const group = parseTestGroup(groupValue);
const shard = parseShardSpec(shardValue);
const concurrency = parseTestConcurrency(concurrencyValue);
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
// the same canonical strings. Avoid `process.exit(0)` here so Node naturally
// drains stdout when the file list exceeds the 64 KiB Linux pipe buffer.
if (listFiles) {
  for (const file of files) console.log(resolve(file));
} else if (!files.length) {
  // An empty shard is a valid no-op (e.g. an explicit selector narrower than
  // the matrix); never fall through to Node's default discovery, which could run
  // unrelated tests.
  const scope = shard ? `Shard ${shard.index}/${shard.total}` : 'Selection';
  console.error(`${scope} selected no test files; nothing to run.`);
} else {
  const args = [
    '--test',
    `--test-concurrency=${concurrency}`,
    ...options,
    ...files.map((file) => resolve(file)),
  ];
  console.error('node', ...args);
  const run = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
}

// Resolve explicit files before starting one serial runner. Reject a misspelled
// selector rather than accidentally expanding it to the complete suite.
import { existsSync, globSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
const patterns = [
  'tests/*.test.{ts,mjs}',
  'packages/*/test/*.test.{ts,mjs}',
  'plugins/*/test/*.test.{ts,mjs}',
];
const available = globSync(patterns).sort();
const selected = process.argv.slice(2).filter((arg) => arg !== '--');
const files = selected.length ? selected : available;
for (const file of files) {
  if (
    !existsSync(file) ||
    !available.some((candidate) => realpathSync(candidate) === realpathSync(file))
  ) {
    throw new Error('Unknown test file selector: ' + file);
  }
}
if (!files.length) throw new Error('No test files selected');
const args = ['--test', '--test-concurrency=1', ...files.map((file) => resolve(file))];
console.error('node', ...args);
const run = spawnSync(process.execPath, args, { stdio: 'inherit' });
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;

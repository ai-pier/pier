import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bundledPluginDisplay } from '../plugins/catalog.ts';
import {
  DIST_DEPENDENT_TEST_FILES,
  discoverTestFiles,
  filterFilesByGroup,
  isBrowserTestSource,
  partitionFiles,
  resolveTestFileWeights,
} from '../scripts/test-shards.ts';

const CORE_DISTRIBUTION_PACKAGES = ['core', 'sdk', 'hub', 'react', 'vue', 'cli', 'setup'] as const;
const EXPECTED_DISTRIBUTION_TARBALL_COUNT =
  CORE_DISTRIBUTION_PACKAGES.length + Object.keys(bundledPluginDisplay).length;

const root = fileURLToPath(new URL('../', import.meta.url));

function extractYamlJobBlock(yaml: string, jobName: string): string {
  const lines = yaml.split('\n');
  const start = lines.findIndex((line) => line === `  ${jobName}:`);
  assert.ok(start >= 0, `expected job "${jobName}" in workflow`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^  [a-zA-Z0-9_-]+:\s*$/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function runTestCli(args: string[], extraEnv: Record<string, string | undefined> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PIER_TEST_CONCURRENCY;
  delete env.SHARD_INDEX;
  delete env.SHARD_TOTAL;
  delete env.TEST_GROUP;
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return spawnSync(process.execPath, ['scripts/test.mjs', ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
}

test('node, browser, and dist groups form an exact disjoint partition of all test files', () => {
  const all = discoverTestFiles(root);
  assert.ok(all.length > 0, 'expected non-empty repository test list');

  const nodeFiles = filterFilesByGroup(all, 'node', { rootDir: root });
  const browserFiles = filterFilesByGroup(all, 'browser', { rootDir: root });
  const distFiles = filterFilesByGroup(all, 'dist', { rootDir: root });
  const unitFiles = filterFilesByGroup(all, 'unit', { rootDir: root });

  assert.deepEqual(distFiles, [...DIST_DEPENDENT_TEST_FILES].sort());
  assert.deepEqual([...nodeFiles, ...browserFiles].sort(), [...unitFiles].sort());

  const combined = [...nodeFiles, ...browserFiles, ...distFiles].sort();
  assert.equal(new Set(combined).size, combined.length, 'groups must be pairwise disjoint');
  assert.deepEqual(combined, all, 'node ∪ browser ∪ dist must equal all test files');

  const nodeShards = partitionFiles(nodeFiles, 4, resolveTestFileWeights(nodeFiles));
  const browserShards = partitionFiles(browserFiles, 10, resolveTestFileWeights(browserFiles));
  const shardedUnion = [...nodeShards.flat(), ...browserShards.flat(), ...distFiles].sort();
  assert.equal(new Set(shardedUnion).size, shardedUnion.length);
  assert.deepEqual(shardedUnion, all);
});

test('fail-closed browser guard: zero Playwright/Chromium tests can ever land in node group', () => {
  const all = discoverTestFiles(root);
  const nodeFiles = filterFilesByGroup(all, 'node', { rootDir: root });
  const strictPlaywrightImport =
    /(?:from\s+['"]playwright(?:-core)?['"]|import\s*\(\s*['"]playwright(?:-core)?['"]\s*\)|require\s*\(\s*['"]playwright(?:-core)?['"]\s*\)|\bchromium\.launch\b)/;

  const leaked: string[] = [];
  for (const file of nodeFiles) {
    const source = readFileSync(join(root, file), 'utf8');
    if (isBrowserTestSource(source) || strictPlaywrightImport.test(source)) {
      leaked.push(file);
    }
  }
  assert.deepEqual(leaked, [], `browser tests leaked into node group: ${leaked.join(', ')}`);
});

test('release.yml and verify.yml match shard counts, group names, and 19-package single source of truth', () => {
  assert.equal(EXPECTED_DISTRIBUTION_TARBALL_COUNT, 19);

  for (const workflowFile of ['.github/workflows/release.yml', '.github/workflows/verify.yml']) {
    const yml = readFileSync(join(root, workflowFile), 'utf8');

    const staticChecks = extractYamlJobBlock(yml, 'static-checks');
    assert.match(
      staticChecks,
      /node scripts\/check-shard-coverage\.mjs --node-shards=4 --browser-shards=10/,
      `${workflowFile} static-checks must verify 4 node + 10 browser shards`,
    );
    assert.match(staticChecks, /pnpm format:check/, `${workflowFile} static-checks must format`);

    const nodeJob = extractYamlJobBlock(yml, 'test-node-shards');
    assert.match(nodeJob, /shard:\s*\[1, 2, 3, 4\]/, `${workflowFile} node matrix must be 1..4`);
    assert.match(
      nodeJob,
      /node scripts\/test\.mjs --group=node --shard=\$\{\{\s*matrix\.shard\s*\}\}\/4/,
    );
    assert.doesNotMatch(
      nodeJob,
      /playwright install/,
      `${workflowFile} test-node-shards must skip Playwright installation`,
    );

    const browserJob = extractYamlJobBlock(yml, 'test-browser-shards');
    assert.match(
      browserJob,
      /shard:\s*\[1, 2, 3, 4, 5, 6, 7, 8, 9, 10\]/,
      `${workflowFile} browser matrix must be 1..10`,
    );
    assert.match(
      browserJob,
      /node scripts\/test\.mjs --group=browser --shard=\$\{\{\s*matrix\.shard\s*\}\}\/10/,
    );

    const distJob = extractYamlJobBlock(yml, 'test-dist-artifacts');
    assert.match(distJob, /node scripts\/test\.mjs --group=dist/);
    assert.match(
      distJob,
      new RegExp(`test "\\$\\{count\\}" -eq ${EXPECTED_DISTRIBUTION_TARBALL_COUNT}\\b`),
      `${workflowFile} test-dist-artifacts must assert exactly ${EXPECTED_DISTRIBUTION_TARBALL_COUNT} tarballs`,
    );
  }

  const releaseYml = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
  const publishJob = extractYamlJobBlock(releaseYml, 'publish');
  assert.doesNotMatch(
    publishJob,
    /actions\/checkout/,
    'release.yml publish job should not redundantly checkout git history',
  );
  assert.match(publishJob, /PUBLISH_CONCURRENCY=6/);
  assert.match(
    publishJob,
    new RegExp(`test "\\$\\{count\\}" -eq ${EXPECTED_DISTRIBUTION_TARBALL_COUNT}\\b`),
  );
  for (const requiredNeed of [
    'static-checks',
    'build-pack',
    'test-node-shards',
    'test-browser-shards',
    'test-dist-artifacts',
  ]) {
    assert.match(
      publishJob,
      new RegExp(`\\b${requiredNeed}\\b`),
      `release.yml publish must depend on ${requiredNeed}`,
    );
  }
});

test('scripts/test.mjs defaults to --test-concurrency=1 and fails closed on invalid flags', () => {
  const defaultRun = runTestCli([
    '--test-name-pattern=^parseShardSpec accepts',
    'tests/test-shards.test.ts',
  ]);
  assert.equal(defaultRun.status, 0, defaultRun.stderr);
  assert.match(
    defaultRun.stderr,
    /--test-concurrency=1\b/,
    'local scripts/test.mjs default must remain --test-concurrency=1',
  );

  for (const badArgs of [
    ['--concurrency=0', '--list-files'],
    ['--concurrency=5', '--list-files'],
    ['--concurrency=abc', '--list-files'],
    ['--group=unknown', '--list-files'],
    ['--shard=5/4', '--list-files'],
  ]) {
    const res = runTestCli(badArgs);
    assert.notEqual(res.status, 0, `expected failure for args: ${badArgs.join(' ')}`);
  }

  const badEnv = runTestCli(['--list-files'], { PIER_TEST_CONCURRENCY: '8' });
  assert.notEqual(badEnv.status, 0, 'expected failure for invalid PIER_TEST_CONCURRENCY');
});

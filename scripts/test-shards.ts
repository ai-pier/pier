// Deterministic, fail-closed test-file sharding shared by scripts/test.mjs and
// the CI completeness check. Shards partition one ordered file list into
// disjoint subsets; every shard still runs with --test-concurrency=1, so
// parallelism happens across runners rather than inside one process.

export interface ShardSpec {
  /** 1-based shard index. */
  index: number;
  total: number;
}

export type TestGroup = 'all' | 'unit' | 'dist';

/**
 * Single source of truth for test files that read packed `dist/packages/*.tgz`
 * artifacts (directly or via `tests/helpers/packed-plugin.ts`) or invoke
 * `scripts/build-distributions.mjs` (`pack-local.test.ts`). All other test
 * files belong to the `unit` group and can run in parallel with `build-pack`.
 */
export const DIST_DEPENDENT_TEST_FILES: readonly string[] = [
  'tests/distributions.test.ts',
  'tests/pack-local.test.ts',
  'tests/plugin-preview.test.ts',
  'tests/plugin-terminal.test.ts',
  'tests/plugin-usage.test.ts',
  'tests/plugins.test.ts',
  'tests/setup.test.ts',
];

const DIST_DEPENDENT_SET = new Set<string>(DIST_DEPENDENT_TEST_FILES);

const shardPattern = /^(\d+)\/(\d+)$/;

/**
 * Parse `--group=<all|unit|dist>`. Defaults to `'all'` when omitted.
 * Throws fail-closed on any unrecognized value.
 */
export function parseTestGroup(value: string | undefined | null): TestGroup {
  if (value === undefined || value === null || value.trim() === '') return 'all';
  const normalized = value.trim();
  if (normalized === 'all' || normalized === 'unit' || normalized === 'dist') {
    return normalized;
  }
  throw new Error(`Invalid --group value "${value}": expected one of all, unit, dist.`);
}

/**
 * Verify that every file registered in `DIST_DEPENDENT_TEST_FILES` exists in
 * the discovered repository test list. Fail closed if a file was renamed or
 * deleted without updating the manifest.
 */
export function assertDistDependentFilesExist(availableFiles: readonly string[]): void {
  const availableSet = new Set(availableFiles);
  const missing = DIST_DEPENDENT_TEST_FILES.filter((file) => !availableSet.has(file));
  if (missing.length > 0) {
    throw new Error(
      `DIST_DEPENDENT_TEST_FILES contains missing test file(s): ${missing.join(', ')}`,
    );
  }
}

/** Filter a repo-relative test file list by group (`all`, `unit`, or `dist`). */
export function filterFilesByGroup(files: readonly string[], group: TestGroup): string[] {
  if (group === 'all') return [...files];
  if (group === 'dist') return files.filter((file) => DIST_DEPENDENT_SET.has(file));
  return files.filter((file) => !DIST_DEPENDENT_SET.has(file));
}

/**
 * Parse `--shard=<index>/<total>` (1-based). Returns undefined for an empty
 * value so callers can distinguish "flag absent" from an explicit shard.
 * Throws on any malformed or out-of-range value instead of silently widening
 * the selection to the full suite.
 */
export function parseShardSpec(value: string | undefined | null): ShardSpec | undefined {
  if (value === undefined || value === null || value.trim() === '') return undefined;
  const match = shardPattern.exec(value.trim());
  if (!match) {
    throw new Error(`Invalid --shard value "${value}": expected <index>/<total> (e.g. 1/3).`);
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(total) ||
    index < 1 ||
    total < 1 ||
    index > total
  ) {
    throw new Error(`Invalid --shard value "${value}": index must be between 1 and total.`);
  }
  return { index, total };
}

/**
 * Partition files into `total` deterministic shards. With optional weights
 * (seconds per file) this is greedy longest-processing-time assignment: files
 * are considered heaviest-first and each goes to the currently lightest
 * shard, breaking ties by shard index. Without weights every file has equal
 * weight, which degenerates to a stable round-robin. Within each shard files
 * are returned sorted so logs stay readable.
 */
export function partitionFiles(
  files: readonly string[],
  total: number,
  weights?: ReadonlyMap<string, number>,
): string[][] {
  if (!Number.isInteger(total) || total < 1) {
    throw new Error(`Invalid shard total: ${String(total)}`);
  }
  const shards: string[][] = Array.from({ length: total }, () => []);
  if (files.length === 0) return shards;

  const weightOf = (file: string): number => {
    const weight = weights?.get(file);
    return typeof weight === 'number' && Number.isFinite(weight) && weight > 0 ? weight : 1;
  };

  const ordered = [...files].sort((a, b) => {
    const weightDiff = weightOf(b) - weightOf(a);
    if (weightDiff !== 0) return weightDiff;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  const loads = new Array<number>(total).fill(0);
  for (const file of ordered) {
    let target = 0;
    for (let i = 1; i < total; i += 1) {
      // Strict comparison keeps the lowest index on exact ties.
      if (loads[i] < loads[target]) target = i;
    }
    shards[target]!.push(file);
    loads[target] += weightOf(file);
  }

  for (const shard of shards) shard.sort();
  return shards;
}

/**
 * Explicit serial-cost hints (approximate seconds) for files that dominate a
 * shard because they boot Chromium/PGlite or run many viewport scenarios.
 * Every unlisted file defaults to weight 1 (fast unit tests). Keys are the
 * repo-relative paths selected by `scripts/test.mjs`. This is a scheduling hint
 * only: `partitionFiles` still guarantees an exact, disjoint partition, and
 * LPT tolerates rough estimates. Wave-2 browser/storage files are registered
 * here so the greedy balancer spreads them across all three shards instead of
 * letting filename ordering cluster several Playwright runs into one shard.
 */
export const TEST_FILE_WEIGHTS: ReadonlyMap<string, number> = new Map(
  Object.entries({
    'tests/cockpit-embed-recovery-height.test.ts': 45,
    'tests/multi-tenant-runtime-access-web.test.ts': 30,
    'tests/embed-single-flight-storm.test.ts': 25,
    'tests/header-action-contrast-web.test.ts': 8,
    'tests/docs-architecture-web.test.ts': 10,
    'tests/docs-stage5-custom-plugin-web.test.ts': 16,
    'tests/plugin-isolation-guard.test.ts': 1,
    'tests/dark-mode-css-guard.test.ts': 1,
    'tests/dark-mode-white-bars-web.test.ts': 14,
    'tests/pier-sheet-web.test.ts': 9,
    'tests/custom-select-web.test.ts': 14,
    'tests/mobile-touch-and-drawer-web.test.ts': 14,
    'tests/mobile-pull-refresh-web.test.ts': 10,
    'tests/draft-recovery-persistence-web.test.ts': 12,
    'tests/wave2-u7-files-race-web.test.ts': 12,
    'tests/wave2-u11-screen-probe-web.test.ts': 10,
    'tests/wave2-u4-vue-callback-stability-web.test.ts': 9,
    'tests/wave2-security-storage.test.ts': 8,
    'tests/wave2-u4-callback-stability-web.test.ts': 7,
    'tests/wave2-frontend-unit.test.ts': 3,
    'tests/runtime-broker-event-buffer.test.ts': 1,
    'tests/runtime-broker-replacement.test.ts': 1,
    'tests/runtime-broker-reload-unblock.test.ts': 6,
    'tests/runtime-broker-reload-ux-web.test.ts': 10,
    'tests/runtime-broker-non-blocking-create.test.ts': 8,
    'tests/bound-cwd.test.ts': 4,
    'tests/bound-cwd-web.test.ts': 14,
    'tests/restart-probe-and-maintenance.test.ts': 6,
    'tests/journal-normalize-failure.test.ts': 1,
    'tests/terminal-device-acl.test.ts': 3,
    'tests/postgres-marks-maintenance.test.ts': 3,
    'tests/mobile-nav-stack.test.ts': 1,
    'tests/approval-display.test.ts': 1,
    'tests/shutdown-phases.test.ts': 1,
    'tests/response-compression.test.ts': 2,
    'tests/pwa-perf-cache-compress.test.ts': 2,
    'tests/coordinator-assist-protocol.test.ts': 8,
    'tests/ai-native-plugins-ux-web.test.ts': 18,
    'tests/stale-submission-preview-web.test.ts': 14,
    'tests/session-queue-web.test.ts': 16,
    'tests/session-queue-storage.test.ts': 6,
    'tests/session-queue-http-cli.test.ts': 5,
    'tests/external-coordinator-web.test.ts': 16,
    'tests/uplink-coordinator-inbox.test.ts': 10,
    'tests/agent-friendliness-batch2.test.ts': 4,
    'tests/proxy-effort-catalog-invalidation.test.ts': 3,
    'tests/proxy-effort-web.test.ts': 16,
    'tests/matters-global-memory-web.test.ts': 10,
    'tests/matter-group-order-collapse-web.test.ts': 14,
    'tests/succession-zero-leak-e2e.test.ts': 8,
    'tests/succession-web.test.ts': 14,
    'plugins/succession/test/strategy-and-store.test.ts': 5,
    'plugins/matters/test/external-directory.test.ts': 8,
    'plugins/world/test/world-store-and-engine.test.ts': 4,
    'plugins/world/test/world-web-e2e.test.ts': 14,
    'tests/release-confidence-journeys-web.test.ts': 35,
    'tests/release-confidence-scale.test.ts': 35,
    'tests/release-confidence-canary.test.ts': 18,
  }),
);

// Category baselines for files not listed explicitly. Browser/Playwright suites
// boot Chromium and are far costlier than pure unit tests; `.mjs` top-level
// E2E/build suites also do real work. These are scheduling hints, not budgets.
function defaultWeightFor(file: string): number {
  if (/-web\.test\.(ts|mjs)$/.test(file)) return 5;
  if (/\.test\.mjs$/.test(file)) return 4;
  return 1;
}

/**
 * Build the weight map for exactly the selected files: explicit
 * `TEST_FILE_WEIGHTS` entries win; everything else gets a category baseline.
 * Accepts the repo-relative paths `scripts/test.mjs` selects.
 */
export function resolveTestFileWeights(files: readonly string[]): Map<string, number> {
  const weights = new Map<string, number>();
  for (const file of files) {
    weights.set(file, TEST_FILE_WEIGHTS.get(file) ?? defaultWeightFor(file));
  }
  return weights;
}

/** Return one validated shard (1-based index) of the file list. */
export function shardFiles(
  files: readonly string[],
  spec: ShardSpec,
  weights?: ReadonlyMap<string, number>,
): string[] {
  return partitionFiles(files, spec.total, weights)[spec.index - 1] ?? [];
}

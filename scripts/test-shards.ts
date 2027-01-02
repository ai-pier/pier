// Deterministic, fail-closed test-file sharding shared by scripts/test.mjs and
// the CI completeness check. Shards partition one ordered file list into
// disjoint subsets; local runs default to --test-concurrency=1, and CI jobs
// may opt in to bounded concurrency via --concurrency=<1..4> or
// PIER_TEST_CONCURRENCY=<1..4>.

import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface ShardSpec {
  /** 1-based shard index. */
  index: number;
  total: number;
}

export type TestGroup = 'all' | 'unit' | 'node' | 'browser' | 'dist';

export const TEST_FILE_PATTERNS: readonly string[] = [
  'tests/*.test.{ts,mjs}',
  'apps/*/test/*.test.{ts,mjs}',
  'packages/*/test/*.test.{ts,mjs}',
  'plugins/*/test/*.test.{ts,mjs}',
  'plugins/*/tests/*.test.{ts,mjs}',
];

/**
 * Single source of truth for test files that read packed `dist/packages/*.tgz`
 * artifacts (directly or via `tests/helpers/packed-plugin.ts`) or invoke
 * `scripts/build-distributions.mjs` (`pack-local.test.ts`). All other test
 * files belong to `unit` (`node` ∪ `browser`) and can run in parallel with
 * `build-pack`.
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

/**
 * Static source-code detector for Playwright / Chromium browser E2E tests.
 * Matches direct imports/requires of `playwright` / `playwright-core`,
 * `chromium.launch(...)`, and repo browser test helpers/fixtures so no browser
 * test can ever leak into the Chromium-free `node` group.
 */
export const BROWSER_TEST_SOURCE_PATTERN =
  /from\s+['"]playwright(?:-core)?['"]|import\s*\(\s*['"]playwright(?:-core)?['"]\s*\)|require\s*\(\s*['"]playwright(?:-core)?['"]\s*\)|\bchromium\.launch\b|['"][^'"]*(?:cockpit-ux|helpers\/(?:mobile-nav|pier-select|reply-conflict)|fixtures\/(?:editor|remote-submission|sync-card))(?:\.ts)?['"]/;

const shardPattern = /^(\d+)\/(\d+)$/;
const concurrencyPattern = /^[1-4]$/;

export interface FilterGroupOptions {
  rootDir?: string;
  isBrowser?: (file: string) => boolean;
}

/** Discover all repository test files as sorted repo-relative POSIX paths. */
export function discoverTestFiles(rootDir: string = process.cwd()): string[] {
  return globSync([...TEST_FILE_PATTERNS], { cwd: rootDir })
    .map((file) => file.replaceAll('\\', '/'))
    .sort();
}

/** Return true when a test source file imports or launches Playwright/Chromium. */
export function isBrowserTestSource(source: string): boolean {
  return BROWSER_TEST_SOURCE_PATTERN.test(source);
}

/** Read a test file from disk and classify whether it requires Playwright/Chromium. */
export function isBrowserTestFile(file: string, rootDir: string = process.cwd()): boolean {
  return isBrowserTestSource(readFileSync(resolve(rootDir, file), 'utf8'));
}

/**
 * Parse `--group=<all|unit|node|browser|dist>`. Defaults to `'all'` when omitted.
 * Throws fail-closed on any unrecognized value.
 */
export function parseTestGroup(value: string | undefined | null): TestGroup {
  if (value === undefined || value === null || value.trim() === '') return 'all';
  const normalized = value.trim();
  if (
    normalized === 'all' ||
    normalized === 'unit' ||
    normalized === 'node' ||
    normalized === 'browser' ||
    normalized === 'dist'
  ) {
    return normalized;
  }
  throw new Error(
    `Invalid --group value "${value}": expected one of all, unit, node, browser, dist.`,
  );
}

/**
 * Parse `--concurrency=<1..4>` or `PIER_TEST_CONCURRENCY=<1..4>`.
 * Defaults to `1` when omitted to preserve the local anti-OOM serial default.
 * Throws fail-closed on any non-integer or out-of-range value.
 */
export function parseTestConcurrency(value: string | undefined | null): number {
  if (value === undefined || value === null || value.trim() === '') return 1;
  const normalized = value.trim();
  if (!concurrencyPattern.test(normalized)) {
    throw new Error(`Invalid --concurrency value "${value}": expected an integer between 1 and 4.`);
  }
  return Number(normalized);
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

/**
 * Filter a repo-relative test file list by group (`all`, `unit`, `node`,
 * `browser`, or `dist`). `node`, `browser`, and `dist` form an exact pairwise
 * disjoint partition of `all`, and `unit` equals `node` ∪ `browser`.
 */
export function filterFilesByGroup(
  files: readonly string[],
  group: TestGroup,
  options?: FilterGroupOptions,
): string[] {
  if (group === 'all') return [...files];
  if (group === 'dist') return files.filter((file) => DIST_DEPENDENT_SET.has(file));
  if (group === 'unit') return files.filter((file) => !DIST_DEPENDENT_SET.has(file));
  const checkBrowser =
    options?.isBrowser ?? ((file: string) => isBrowserTestFile(file, options?.rootDir));
  if (group === 'browser') {
    return files.filter((file) => !DIST_DEPENDENT_SET.has(file) && checkBrowser(file));
  }
  return files.filter((file) => !DIST_DEPENDENT_SET.has(file) && !checkBrowser(file));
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
 * Empirical serial-cost hints (seconds on GitHub ubuntu-24.04) calibrated from
 * production release runs so greedy LPT balances heavy Playwright, daemon
 * restart, and PGlite suites evenly across shards. Unlisted files fall back to
 * category baselines in `defaultWeightFor`. This is a scheduling hint only:
 * `partitionFiles` always guarantees an exact, disjoint partition.
 */
export const TEST_FILE_WEIGHTS: ReadonlyMap<string, number> = new Map(
  Object.entries({
    // Heavy browser E2E suites (calibrated from ubuntu-24.04 release timings)
    'tests/matters.test.ts': 143,
    'tests/rfc7-plugin-host-web.test.ts': 58,
    'tests/offline-disconnect-web.test.ts': 51,
    'tests/mobile-workspace-web.test.ts': 48,
    'tests/v011-all-plugins-e2e.test.ts': 44,
    'tests/docs-simulator-web.test.ts': 29,
    'tests/rfc7-session-sidebar-web.test.ts': 27,
    'tests/pc-pwa-web.test.ts': 26,
    'tests/cockpit-embed-recovery-height.test.ts': 26,
    'tests/matters-dispatch-worktree.test.ts': 24,
    'plugins/world/test/world-web-e2e.test.ts': 24,
    'tests/mobile-ime-web.test.ts': 24,
    'tests/matters-grouping.test.ts': 23,
    'tests/workspace-restart-web.test.ts': 22,
    'tests/provider-quota-ui.test.ts': 22,
    'tests/peer-message-web.test.ts': 21,
    'tests/reply-conflict-browser-web.test.ts': 20,
    'tests/providers-fork.test.ts': 19,
    'tests/hud-primitives-e2e.test.ts': 19,
    'tests/runtime-extensions.test.ts': 19,
    'tests/docs-stage5-custom-plugin-web.test.ts': 18,
    'tests/multidevice.test.ts': 18,
    'tests/sidebar-parallel-tree-and-resize-web.test.ts': 17,
    'tests/coordinator-assist-protocol.test.ts': 17,
    'tests/lan-https-exposure.test.ts': 16,
    'tests/mobile-tabbar-web.test.ts': 16,
    'tests/quick-config-web-e2e.test.ts': 16,
    'tests/matters-quick-config-web-e2e.test.ts': 20,
    'tests/session-groups-web-e2e.test.ts': 18,
    'tests/mobile-pwa-web.test.ts': 16,
    'tests/sdk-primitives.test.ts': 16,
    'tests/questions-web.test.ts': 15,
    'tests/stale-submission-preview-web.test.ts': 15,
    'tests/mobile-cold-start-perf-web.test.ts': 14,
    'tests/mobile-pull-refresh-web.test.ts': 14,
    'tests/node-hub-redirect-web.test.ts': 13,
    'tests/embed-single-flight-storm.test.ts': 13,
    'tests/auto-update-web.test.ts': 13,
    'tests/plugin-git.test.ts': 12,
    'tests/bound-cwd-web.test.ts': 12,
    'tests/session-rename-web.test.ts': 12,
    'tests/docs-overlay-images.test.ts': 12,
    'tests/quick-promote-and-bottom-sheet-web.test.ts': 12,
    'tests/session-share.test.ts': 12,
    'tests/error-input-and-escape-web.test.ts': 12,
    'tests/docs-architecture-web.test.ts': 12,
    'tests/draft-recovery-persistence-web.test.ts': 12,
    'tests/session-archive-web.test.ts': 11,
    'tests/matters-memory-budget-web.test.ts': 11,
    'tests/plugin-screen.test.ts': 11,
    'tests/steps-plan-web.test.ts': 11,
    'tests/message-multiselect-and-plugin-actions-web.test.ts': 10,
    'tests/plugin-management-web.test.ts': 10,
    'tests/create-session.test.ts': 10,
    'tests/mention-groups-web.test.ts': 10,
    'tests/editor-markdown.test.ts': 10,
    'tests/ai-native-plugins-ux-web.test.ts': 10,
    'apps/web/test/running-bar-language.test.ts': 10,
    'tests/m123-substrate.test.ts': 9,
    'tests/waiting-events-web.test.ts': 9,
    'tests/plugin-files.test.ts': 9,
    'tests/matters-escalation-resolve-delivery.test.ts': 9,
    'tests/matter-group-order-collapse-web.test.ts': 9,
    'tests/sidebar-triage-scope-web.test.ts': 9,
    'tests/hub-v07.test.ts': 9,
    'tests/wave2-u7-files-race-web.test.ts': 9,
    'tests/wave2-u11-screen-probe-web.test.ts': 9,
    'tests/wave2-u4-vue-callback-stability-web.test.ts': 9,
    'tests/web.test.ts': 8,
    'tests/mobile-touch-and-drawer-web.test.ts': 8,
    'tests/execution-presets-web.test.ts': 8,
    'tests/side-pane-artifacts.test.ts': 8,
    'tests/message-actions-and-forward-web.test.ts': 8,
    'tests/read-only-recovery-web.test.ts': 8,
    'tests/plugin-cron.test.ts': 8,
    'tests/examples-web.test.ts': 8,
    'tests/source-alert-hierarchy-web.test.ts': 7,
    'tests/notice-status-dedupe-web.test.ts': 7,
    'tests/device-crash-web.test.ts': 7,
    'tests/matter-handover.test.ts': 7,
    'tests/plugin-cross-device-stream.test.ts': 7,
    'tests/vue-preset.test.ts': 7,
    'tests/multi-tenant-runtime-access-web.test.ts': 7,
    'tests/new-session-stage-web.test.ts': 7,
    'tests/dark-mode-white-bars-web.test.ts': 7,
    'tests/proxy-effort-web.test.ts': 7,
    'tests/quota-continuity-escape-web.test.ts': 7,
    'tests/approval-bridge-web.test.ts': 7,
    'tests/wave2-u4-callback-stability-web.test.ts': 7,
    'tests/succession-web.test.ts': 6,
    'tests/plugin-standby-web.test.ts': 10,
    'tests/message-order-web.test.ts': 6,
    'tests/usage-ui-redesign-web.test.ts': 6,
    'plugins/usage/test/observability-web.test.ts': 7,
    'plugins/usage/test/observability.test.ts': 5,
    'tests/custom-select-web.test.ts': 6,
    'tests/multi-hub-uplink-web.test.ts': 6,
    'tests/matters-standalone-hint-web.test.ts': 6,
    'tests/permission-confirm-dialog-web.test.ts': 6,
    'tests/plugin-marketplace-web.test.ts': 6,
    'tests/pier-sheet-web.test.ts': 6,
    'tests/reply-visibility-web.test.ts': 5,
    'tests/upgrade-maintenance.test.ts': 5,
    'tests/mobile-no-autofocus-web.test.ts': 5,
    'tests/session-queue-web.test.ts': 5,
    'tests/session-content-search-web.test.ts': 14,
    'tests/external-coordinator-web.test.ts': 5,
    'tests/matters-global-memory-web.test.ts': 5,
    'tests/runtime-broker-reload-ux-web.test.ts': 5,
    'tests/workspace-permission-prompt-web.test.ts': 10,
    'tests/matters-cancel-approval-cleanup.test.ts': 3,
    'tests/header-action-contrast-web.test.ts': 5,
    'tests/spa-chunk-recovery-web.test.ts': 12,
    // Heavy pure-Node / daemon / PGlite suites
    'tests/runtime-broker-restart.test.ts': 94,
    'tests/daemon-restart-detached.test.ts': 87,
    'tests/web-build.test.mjs': 37,
    'tests/plugin-cli-skills.test.ts': 20,
    'tests/runtime-broker-path-refresh.test.ts': 16,
    'tests/postgres-native-queue.test.ts': 14,
    'tests/windows-compat.test.ts': 13,
    'tests/provider-extension-install.test.ts': 13,
    'tests/upgrade-options-preserve.test.ts': 12,
    'tests/runtime-broker-reload-unblock.test.ts': 12,
    'tests/plugin-marketplace-and-toggle.test.ts': 11,
    'tests/runtime-cli.test.ts': 10,
    'tests/federated-send.test.ts': 10,
    'tests/multi-tenant-and-artifacts.test.ts': 10,
    'tests/runtime-broker-permission-mode.test.ts': 8,
    'plugins/sync/test/sync.test.ts': 8,
    'tests/wave2-security-storage.test.ts': 8,
    'tests/storage-pg-and-contract.test.ts': 8,
    'tests/session-groups-durability.test.ts': 10,
    'tests/v5-standby-matters-group-integration.test.ts': 12,
    'tests/v5-standby-f2-hardening.test.ts': 12,
    'tests/v5-standby-f2-recovery-cas.test.ts': 8,
    'plugins/captain/tests/captain-f2-digest-pagination.test.ts': 10,
    'plugins/captain/tests/captain-watch-callback-dual-db.test.ts': 16,
    'plugins/captain/tests/captain-self-inbox-dual-db.test.ts': 14,
    'plugins/captain/tests/captain-digest-ledger-dual-db.test.ts': 16,
    'tests/captain-watch-callback-e2e.test.ts': 20,
    'tests/captain-self-inbox-and-dock-web-e2e.test.ts': 22,
    'tests/captain-digest-ledger-web-e2e.test.ts': 22,
    'tests/v5-full-stack-web-e2e.test.ts': 20,
    'tests/v5-qa-group-invariants-e2e.test.ts': 82,
    'tests/v5-qa-nested-and-inflight-e2e.test.ts': 28,
    'tests/v5-qa-plugin-matrix-and-lifecycle-e2e.test.ts': 29,
    'tests/v5-qa-standby-3state-e2e.test.ts': 82,
    'tests/v5-qa-ui-4quadrants-web-e2e.test.ts': 24,
    'tests/v5-qa-zero-intrusion-e2e.test.ts': 16,
    'tests/session-content-search.test.ts': 6,
    'tests/session-content-search-api.test.ts': 6,
    'tests/device-link-large-payload.test.ts': 7,
    'tests/runtime-broker-reconnect.test.ts': 7,
    'tests/postgres-marks-maintenance.test.ts': 7,
    'tests/pier-open-headless.test.ts': 7,
    'tests/storage-phase2-plugins.test.ts': 7,
    'tests/runtime-fault-isolation.test.ts': 6,
    'tests/hub-embed.test.ts': 6,
    'tests/tailscale.test.ts': 6,
    'tests/agent-friendliness-batch2.test.ts': 6,
    'tests/runtime-broker-non-blocking-create.test.ts': 6,
    'tests/restart-probe-and-maintenance.test.ts': 6,
    'tests/peer-message.test.ts': 6,
    'tests/create-session-self-heal.test.ts': 6,
    'tests/plugin-briefing.test.ts': 5,
    'tests/plugin-standby.test.ts': 6,
    'tests/storage-phase2-events-bus.test.ts': 5,
    'tests/auto-update-skills-and-provider-ext.test.ts': 5,
    'tests/wave2-frontend-unit.test.ts': 3,
    'plugins/matters/test/sidebar-read-cursors.test.ts': 1,
    'plugins/matters/test/preset-recipes-v5.test.ts': 3,
    'apps/web/test/session-read-cursor-sync.test.ts': 1,
    'tests/composer-input-perf-web.test.ts': 18,
    'tests/release-confidence-journeys-web.test.ts': 45,
    'tests/release-confidence-all-plugins-web.test.ts': 55,
    'tests/release-confidence-scale.test.ts': 45,
    'tests/release-confidence-canary.test.ts': 25,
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

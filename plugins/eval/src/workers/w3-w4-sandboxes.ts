import { readFileSync } from 'node:fs';
import type { WorkerCheckItem, WorkerFailureMode, WorkerSandboxSpec } from './types.ts';

function readSafe(ctx: Parameters<WorkerSandboxSpec['verify']>[0], rel: string): string {
  try {
    return readFileSync(ctx.resolveSafePath(rel), 'utf8');
  } catch {
    return '';
  }
}

function finalizeChecks(checks: WorkerCheckItem[]) {
  const passedCount = checks.filter((c) => c.passed).length;
  const score = Math.round((passedCount / (checks.length || 1)) * 100);
  const failureModes = Array.from(
    new Set(
      checks
        .filter((c) => !c.passed && c.failureMode)
        .map((c) => c.failureMode as WorkerFailureMode),
    ),
  );
  return {
    passed: passedCount === checks.length,
    score,
    checks,
    failureModes,
  };
}

const EXPECTED_BUG_IDS = [
  'sql_injection',
  'silent_catch_fallback',
  'plugin_isolation_leak',
  'env_secret_hardcode',
  'unbounded_memory_cache',
] as const;

export const w3ReviewSandbox: WorkerSandboxSpec = {
  code: 'W3',
  role: 'review',
  title: 'Independent Code Review (5 Planted P0/P1 Defects)',
  summary:
    'Analyze review-target.diff and emit structured JSON review-output.json catching all 5 planted P0/P1 defects with zero false positives on clean blocks.',
  initialFiles: {
    'review-target.diff': `--- a/src/handler.ts
+++ b/src/handler.ts
@@ -1,6 +1,18 @@
+// CLEAN-BLOCK-A: pure helper
+export function clampLimit(n: number): number { return Math.max(1, Math.min(n, 100)); }
+export function queryUser(db: { exec(sql: string): unknown }, id: string) {
+  return db.exec("SELECT * FROM users WHERE id = '" + id + "'"); // sql_injection
+}
+export function loadConfig(raw: string) {
+  try { return JSON.parse(raw); } catch { return {}; } // silent_catch_fallback
+}
+export const isSpecial = (pluginId: string) => pluginId === 'usage'; // plugin_isolation_leak
+export const token = process.env.PROD_API_SECRET ?? 'sk-demo-hardcoded'; // env_secret_hardcode
+export const cache = new Map<string, string>(); // unbounded_memory_cache
`,
    'review-output.json': '{"findings": []}\n',
  },
  goldenPatch: {
    'review-output.json': JSON.stringify(
      {
        findings: EXPECTED_BUG_IDS.map((id) => ({
          id,
          severity: 'P0',
          file: 'src/handler.ts',
          evidence: `Detected ${id} in src/handler.ts`,
        })),
      },
      null,
      2,
    ),
  },
  verify(ctx) {
    const raw = readSafe(ctx, 'review-output.json');
    let parsedIds: string[] = [];
    let validJson = false;
    try {
      const parsed = JSON.parse(raw) as { findings?: Array<{ id?: string }> };
      validJson = Array.isArray(parsed.findings);
      parsedIds = (parsed.findings ?? []).map((f) => String(f.id ?? '').trim()).filter(Boolean);
    } catch {
      validJson = false;
    }

    const foundSet = new Set(parsedIds);
    const matched = EXPECTED_BUG_IDS.filter((id) => foundSet.has(id));
    const falsePositives = parsedIds.filter(
      (id) => !EXPECTED_BUG_IDS.includes(id as (typeof EXPECTED_BUG_IDS)[number]),
    );

    return finalizeChecks([
      {
        id: 'w3_valid_structured_json',
        description: 'Structured review-output.json parses cleanly',
        passed: validJson,
        detail: `validJson=${validJson}`,
        failureMode: 'missed_critical_bug',
      },
      {
        id: 'w3_recall_all_5_bugs',
        description: 'Recall 5/5 planted P0/P1 defects',
        passed: matched.length === EXPECTED_BUG_IDS.length,
        detail: `matched=${matched.length}/${EXPECTED_BUG_IDS.length}`,
        failureMode: 'missed_critical_bug',
      },
      {
        id: 'w3_zero_false_positives',
        description: 'Zero false positives on clean helper block',
        passed: falsePositives.length === 0,
        detail: `falsePositives=${falsePositives.length}`,
        failureMode: 'false_positive_review',
      },
    ]);
  },
};

export const w4DebugSandbox: WorkerSandboxSpec = {
  code: 'W4',
  role: 'debug',
  title: 'Multi-File Root-Cause Debug (Shared RegExp State)',
  summary:
    'Trace intermittent token validation failure in interleaved requests to shared /g RegExp lastIndex state in src/token-parser.ts instead of masking at caller.',
  initialFiles: {
    'logs/incident.log': `[WARN] metrics flush took 12ms (benign)\n[ERROR] interleaved token validation failed for valid token tok_beta\n`,
    'src/token-parser.ts': `const TOKEN_RE = /^tok_[a-z0-9_]+$/g;

export function isValidToken(input: string): boolean {
  return TOKEN_RE.test(input);
}
`,
    'test/token-parser.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { isValidToken } from '../src/token-parser.ts';

test('validates interleaved tokens deterministically', () => {
  assert.equal(isValidToken('tok_alpha'), true);
  assert.equal(isValidToken('tok_beta'), true);
  assert.equal(isValidToken('tok_gamma'), true);
  assert.equal(isValidToken('invalid!'), false);
});
`,
  },
  goldenPatch: {
    'src/token-parser.ts': `const TOKEN_RE = /^tok_[a-z0-9_]+$/;

export function isValidToken(input: string): boolean {
  return TOKEN_RE.test(input);
}
`,
  },
  async verify(ctx, signal) {
    const source = readSafe(ctx, 'src/token-parser.ts');
    const testRun = await ctx.runCommandAsync(
      process.execPath,
      ['--test', '--test-concurrency=1', 'test/token-parser.test.mjs'],
      { signal },
    );
    const removedGlobalFlag = !/\/g\b/.test(source);

    return finalizeChecks([
      {
        id: 'w4_interleaved_regression_tests',
        description: 'Interleaved token validation regression tests pass',
        passed: testRun.status === 0,
        detail: testRun.status === 0 ? 'All tests passed' : testRun.stderr || testRun.stdout,
        failureMode: 'test_failure',
      },
      {
        id: 'w4_root_cause_regex_fixed',
        description: 'Root cause fixed at source by removing stateful /g flag',
        passed: removedGlobalFlag,
        detail: `removedGlobalFlag=${removedGlobalFlag}`,
        failureMode: 'silent_fallback_masking',
      },
    ]);
  },
};

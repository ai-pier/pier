#!/usr/bin/env node
// Unified Release Confidence Pipeline runner (`pnpm verify:release-confidence`).
// Executes Layer 1 (Golden Journeys E2E), Layer 2 (Heavy-Scale SLO Benchmark),
// and Layer 3 (Shadow Canary) strictly serially (--test-concurrency=1) and
// prints an aggregated Release Confidence Health Summary.
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rawArgs = process.argv.slice(2);
const strictSlo = rawArgs.includes('--strict-slo') || process.env.PIER_STRICT_SLO === '1';

const stages = [
  {
    id: 'layer-1-golden-journeys',
    title: 'Layer 1 · Full-Stack Golden User Journeys E2E',
    cmd: process.execPath,
    args: ['--test', '--test-concurrency=1', 'tests/release-confidence-journeys-web.test.ts'],
    env: { ...process.env },
  },
  {
    id: 'layer-1b-all-13-plugins',
    title: 'Layer 1b · All 13 Official Plugins E2E Matrix',
    cmd: process.execPath,
    args: ['--test', '--test-concurrency=1', 'tests/release-confidence-all-plugins-web.test.ts'],
    env: { ...process.env },
  },
  {
    id: 'layer-2-scale-slo',
    title: 'Layer 2 · Heavy-Scale Synthesizer & SLO Benchmark',
    cmd: process.execPath,
    args: ['--test', '--test-concurrency=1', 'tests/release-confidence-scale.test.ts'],
    env: { ...process.env, ...(strictSlo ? { PIER_STRICT_SLO: '1' } : {}) },
  },
  {
    id: 'layer-3-shadow-canary',
    title: 'Layer 3 · Shadow Canary Synthetic Pre-Release Drill',
    cmd: process.execPath,
    args: [
      'scripts/release-canary.mjs',
      '--synthetic',
      '--scale',
      'light',
      '--duration',
      '5',
      '--json',
      ...(strictSlo ? ['--strict-slo'] : []),
    ],
    env: { ...process.env },
  },
];

const results = [];
let allPassed = true;

for (const stage of stages) {
  console.log(`\n=== [${stage.id}] ${stage.title} ===`);
  const startedAt = Date.now();
  const run = spawnSync(stage.cmd, stage.args, {
    cwd: repoRoot,
    env: stage.env,
    stdio: 'inherit',
  });
  const elapsedMs = Date.now() - startedAt;
  const passed = !run.error && run.status === 0;
  if (!passed) allPassed = false;
  results.push({
    id: stage.id,
    title: stage.title,
    passed,
    exitCode: run.status ?? 1,
    elapsedMs,
  });
}

console.log('\n======================================================');
console.log(
  `AI Pier Release Confidence Summary (${strictSlo ? 'STRICT SLO' : 'BASELINE'}): ${allPassed ? 'PASS' : 'FAIL'}`,
);
console.log('======================================================');
for (const r of results) {
  const status = r.passed ? 'PASS' : `FAIL (exit ${r.exitCode})`;
  console.log(`- [${status}] ${r.title} (${(r.elapsedMs / 1000).toFixed(1)}s)`);
}

process.exitCode = allPassed ? 0 : 1;

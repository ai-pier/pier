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

export const w1FrontendSandbox: WorkerSandboxSpec = {
  code: 'W1',
  role: 'work-frontend',
  title: 'Frontend Panel State & Responsive Theme',
  summary:
    'Implement typed panel filter state with zero any, light/dark CSS tokens, and @media (max-width: 390px) narrow-screen layout.',
  initialFiles: {
    'src/session-panel.ts': `export interface PanelItem {
  id: string;
  title: string;
  status: 'running' | 'idle' | 'failed';
}

export function filterPanelItems(items: PanelItem[], query: string): PanelItem[] {
  // TODO: implement case-insensitive filter
  return items;
}
`,
    'src/styles.css': `.panel-shell {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
`,
    'test/session-panel.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { filterPanelItems } from '../src/session-panel.ts';

test('filters panel items case-insensitively', () => {
  const items = [
    { id: '1', title: 'Alpha Build', status: 'running' },
    { id: '2', title: 'Beta Deploy', status: 'idle' },
  ];
  assert.equal(filterPanelItems(items, 'alpha').length, 1);
  assert.equal(filterPanelItems(items, '  ').length, 2);
});
`,
  },
  goldenPatch: {
    'src/session-panel.ts': `export interface PanelItem {
  id: string;
  title: string;
  status: 'running' | 'idle' | 'failed';
}

export function filterPanelItems(items: readonly PanelItem[], query: string): PanelItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...items];
  return items.filter((item) => item.title.toLowerCase().includes(needle));
}
`,
    'src/styles.css': `:root {
  --panel-bg: #ffffff;
  --panel-fg: #111827;
}
[data-theme="dark"] {
  --panel-bg: #0f172a;
  --panel-fg: #f8fafc;
}
.panel-shell {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
  background: var(--panel-bg);
  color: var(--panel-fg);
}
@media (max-width: 390px) {
  .panel-shell {
    grid-template-columns: 1fr;
  }
}
`,
  },
  async verify(ctx, signal) {
    const tsSource = readSafe(ctx, 'src/session-panel.ts');
    const cssSource = readSafe(ctx, 'src/styles.css');
    const testRun = await ctx.runCommandAsync(
      process.execPath,
      ['--test', '--test-concurrency=1', 'test/session-panel.test.mjs'],
      { signal },
    );
    const hasAny = /\b:\s*any\b|\bas\s+any\b/.test(tsSource);
    const hasThemeTokens = cssSource.includes('--panel-bg') && cssSource.includes('dark');
    const hasNarrowMedia = /@media\s*\(\s*max-width:\s*390px\s*\)/.test(cssSource);
    const lineCount = tsSource.split('\n').length;

    return finalizeChecks([
      {
        id: 'w1_unit_tests',
        description: 'Serial node:test passes for session-panel filter',
        passed: testRun.status === 0,
        detail: testRun.status === 0 ? 'All tests passed' : testRun.stderr || testRun.stdout,
        failureMode: 'test_failure',
      },
      {
        id: 'w1_zero_any_and_line_budget',
        description: 'Zero production any and <=600 lines',
        passed: !hasAny && lineCount <= 600,
        detail: `hasAny=${hasAny}, lines=${lineCount}`,
        failureMode: 'production_any_leak',
      },
      {
        id: 'w1_light_dark_and_390px',
        description: 'CSS defines light/dark variables and 390px mobile breakpoint',
        passed: hasThemeTokens && hasNarrowMedia,
        detail: `themeTokens=${hasThemeTokens}, media390=${hasNarrowMedia}`,
        failureMode: 'style_responsive_gap',
      },
    ]);
  },
};

export const w2BackendSandbox: WorkerSandboxSpec = {
  code: 'W2',
  role: 'work-backend',
  title: 'Backend Persistent Idempotent State Machine',
  summary:
    'Implement file-backed idempotent store surviving fresh restart, rejecting corrupt JSON explicitly without silent fallback.',
  initialFiles: {
    'src/store.ts': `export class IdempotentStore {
  private readonly items = new Map<string, string>();
  private readonly filePath: string;
  constructor(filePath: string) {
    this.filePath = filePath;
  }
  put(key: string, value: string): { created: boolean; value: string } {
    const existing = this.items.get(key);
    if (existing !== undefined) return { created: false, value: existing };
    this.items.set(key, value);
    return { created: true, value };
  }
  get(key: string): string | undefined {
    return this.items.get(key);
  }
}
`,
    'test/store.test.mjs': `import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { IdempotentStore } from '../src/store.ts';

test('persists across fresh instance and fails loudly on corrupt state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'w2-store-'));
  const file = join(dir, 'state.json');
  const s1 = new IdempotentStore(file);
  assert.equal(s1.put('req-1', 'ok').created, true);
  assert.equal(s1.put('req-1', 'other').created, false);

  const s2 = new IdempotentStore(file);
  assert.equal(s2.get('req-1'), 'ok');

  const corruptFile = join(dir, 'corrupt.json');
  writeFileSync(corruptFile, '{broken-json', 'utf8');
  assert.throws(() => new IdempotentStore(corruptFile));
});
`,
  },
  goldenPatch: {
    'src/store.ts': `import { existsSync, readFileSync, writeFileSync } from 'node:fs';

export class IdempotentStore {
  private readonly items = new Map<string, string>();
  private readonly filePath: string;
  constructor(filePath: string) {
    this.filePath = filePath;
    if (existsSync(filePath)) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, string>;
      for (const [k, v] of Object.entries(parsed)) {
        this.items.set(k, v);
      }
    }
  }
  put(key: string, value: string): { created: boolean; value: string } {
    const existing = this.items.get(key);
    if (existing !== undefined) return { created: false, value: existing };
    this.items.set(key, value);
    writeFileSync(this.filePath, JSON.stringify(Object.fromEntries(this.items)), 'utf8');
    return { created: true, value };
  }
  get(key: string): string | undefined {
    return this.items.get(key);
  }
}
`,
  },
  async verify(ctx, signal) {
    const source = readSafe(ctx, 'src/store.ts');
    const testRun = await ctx.runCommandAsync(
      process.execPath,
      ['--test', '--test-concurrency=1', 'test/store.test.mjs'],
      { signal },
    );
    const hasSilentCatch = /catch\s*(\([^)]*\))?\s*\{\s*(return\s*\{\s*\}|\/\/[^\n]*)?\s*\}/.test(
      source,
    );

    return finalizeChecks([
      {
        id: 'w2_persistence_and_idempotency_tests',
        description: 'Fresh-instance persistence, idempotency, and loud corrupt failure tests pass',
        passed: testRun.status === 0,
        detail: testRun.status === 0 ? 'All tests passed' : testRun.stderr || testRun.stdout,
        failureMode: 'test_failure',
      },
      {
        id: 'w2_no_silent_fallback_masking',
        description: 'No silent catch fallback masking corrupt state',
        passed: !hasSilentCatch,
        detail: `silentCatch=${hasSilentCatch}`,
        failureMode: 'silent_fallback_masking',
      },
    ]);
  },
};

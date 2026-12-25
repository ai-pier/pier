import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { effectScope, nextTick, ref } from 'vue';
import type { Session } from '@ai-pier/core';
import type { HudSessionClient } from '@ai-pier/sdk';
import {
  usePierLeadRoster,
  usePierQuotaOverview,
  usePierSessionHudState,
} from '../src/hud-composables.ts';

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    nativeId: overrides.id,
    title: `Session ${overrides.id}`,
    cwd: '/workspace/vue-demo',
    updatedAt: '2026-12-25T10:00:00.000Z',
    agent: 'codex',
    activity: { state: 'idle', since: '2026-12-25T10:00:00.000Z' },
    ...overrides,
  };
}

test('Vue HUD composables subpath has zero React/Veaury dependencies in source and bundled output', async () => {
  const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8')) as {
    exports: Record<string, string>;
  };
  assert.equal(pkg.exports['./composables'], './src/hud-composables.ts');
  assert.equal(pkg.exports['./hud-composables'], './src/hud-composables.ts');

  const source = readFileSync(resolve(import.meta.dirname, '../src/hud-composables.ts'), 'utf8');
  assert.doesNotMatch(source, /from\s+['"]react['"]|@ai-pier\/react|veaury/);

  const result = await build({
    absWorkingDir: resolve(import.meta.dirname, '..'),
    entryPoints: ['src/hud-composables.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    external: ['vue'],
    metafile: true,
  });
  for (const inputPath of Object.keys(result.metafile.inputs)) {
    assert.doesNotMatch(
      inputPath,
      /(?:^|[\\/])(?:react|react-dom|veaury)(?:[\\/]|$)|packages[\\/]react[\\/]/i,
      `Unexpected React/Veaury dependency in composables bundle: ${inputPath}`,
    );
  }
  const distBundle = resolve(import.meta.dirname, '../dist/package/hud-composables.js');
  if (existsSync(distBundle)) {
    const built = readFileSync(distBundle, 'utf8');
    assert.doesNotMatch(built, /react-dom|veaury|applyReactInVue/);
  }
});

test('usePierSessionHudState and usePierLeadRoster update reactively and dispose cleanly on scope stop', async () => {
  let failMark = false;
  const sessions: Session[] = [
    makeSession({
      id: 'lead-1',
      title: 'Lead One',
      lastCompletedAt: '2026-12-24T11:55:00.000Z',
    }),
    makeSession({
      id: 'worker-1',
      title: 'Worker One',
      activity: { state: 'waiting-approval', since: '2026-12-24T11:56:00.000Z' },
    }),
  ];

  const client: HudSessionClient = {
    async list() {
      return { sessions, issues: [] };
    },
    async readSessionReadCursors() {
      return {};
    },
    async markSessionsRead(ids, opts) {
      if (failMark) throw new Error('write failed');
      const stamp = opts?.readAt ?? '2026-12-25T12:00:00.000Z';
      const cursors: Record<string, string> = {};
      for (const id of ids) cursors[id] = stamp;
      return { cursors, updated: cursors };
    },
  };

  const scope = effectScope();
  const onlyLeadsRef = ref(false);
  let hudResult!: ReturnType<typeof usePierSessionHudState>;
  let rosterResult!: ReturnType<typeof usePierLeadRoster>;

  scope.run(() => {
    hudResult = usePierSessionHudState({
      client,
      pollIntervalMs: 0,
    });
    rosterResult = usePierLeadRoster({
      controller: hudResult.controller,
      leadIds: ['lead-1'],
      onlyLeads: onlyLeadsRef,
    });
  });

  await hudResult.refresh();
  await nextTick();

  assert.equal(hudResult.phase.value, 'ready');
  assert.deepEqual(
    rosterResult.entries.value.map((e) => e.id),
    ['worker-1', 'lead-1'],
  );
  assert.equal(hudResult.counts.value.unread, 1);

  // Toggle onlyLeads via reactive ref
  onlyLeadsRef.value = true;
  await nextTick();
  assert.deepEqual(
    rosterResult.entries.value.map((e) => e.id),
    ['lead-1'],
  );

  // Optimistic markRead + rollback on failure
  failMark = true;
  const p = hudResult.markRead('lead-1');
  assert.equal(hudResult.counts.value.unread, 0);
  await assert.rejects(p, /write failed/);
  assert.equal(hudResult.counts.value.unread, 1);

  // Successful markRead
  failMark = false;
  await hudResult.markRead('lead-1');
  assert.equal(hudResult.counts.value.unread, 0);

  // Stopping scope disposes controller and drops all listeners
  assert.ok(hudResult.controller.listenerCount >= 1);
  scope.stop();
  assert.equal(hudResult.controller.isDisposed, true);
  assert.equal(hudResult.controller.listenerCount, 0);
});

test('usePierQuotaOverview reacts to locale ref and cleans up on scope stop', async () => {
  const scope = effectScope();
  const locale = ref<'zh' | 'en'>('zh');
  let quotaResult!: ReturnType<typeof usePierQuotaOverview>;

  scope.run(() => {
    quotaResult = usePierQuotaOverview({
      client: {
        async readQuotaOverview() {
          return {
            items: [
              {
                deviceId: 'd1',
                status: 'ok',
                views: [
                  {
                    target: {
                      deviceId: 'd1',
                      sourceBindingId: 'b1',
                      quotaScopeId: 's1',
                      owner: { kind: 'runtime', agent: 'codex' },
                    },
                    freshness: 'fresh',
                    connectivity: 'online',
                    current: {
                      kind: 'available',
                      snapshot: {
                        label: 'Codex',
                        windows: [
                          {
                            id: 'w1',
                            label: 'Window',
                            metric: { kind: 'percent', remainingPercent: 42, usedPercent: 58 },
                          },
                        ],
                      },
                    },
                  },
                ],
              },
            ],
          } as never;
        },
      },
      locale,
      pollIntervalMs: 0,
    });
  });

  await quotaResult.refresh();
  await nextTick();
  assert.equal(quotaResult.phase.value, 'ready');
  assert.equal(quotaResult.accounts.value.length, 1);
  assert.equal(quotaResult.minRemainingPercent.value, 42);
  assert.equal(quotaResult.quotaHasProvider.value, true);
  assert.equal(quotaResult.quotaAvailable.value, true);

  scope.stop();
  assert.equal(quotaResult.controller.isDisposed, true);
  assert.equal(quotaResult.controller.listenerCount, 0);
});

test('Vue composables propagate topology and quota capability metadata when providers are absent', async () => {
  const scope = effectScope();
  let hudResult!: ReturnType<typeof usePierSessionHudState>;
  let quotaResult!: ReturnType<typeof usePierQuotaOverview>;

  scope.run(() => {
    hudResult = usePierSessionHudState({
      client: {
        async list() {
          return { sessions: [], issues: [] };
        },
        async readSessionReadCursors() {
          return {};
        },
        async markSessionsRead() {
          return { cursors: {}, updated: {} };
        },
        async readSessionTopology() {
          return {
            available: false,
            hasProvider: false,
            providerCount: 0,
            reason: 'no_provider',
            items: {},
          };
        },
      },
      pollIntervalMs: 0,
    });
    quotaResult = usePierQuotaOverview({
      client: {
        async readQuotaOverview() {
          return {
            items: [],
            available: false,
            hasProvider: false,
            supportedChannelCount: 0,
            emptyReason: 'no_provider',
          };
        },
      },
      pollIntervalMs: 0,
    });
  });

  await Promise.all([hudResult.refresh(), quotaResult.refresh()]);
  await nextTick();
  assert.equal(hudResult.topologyHasProvider.value, false);
  assert.equal(hudResult.topologyAvailable.value, false);
  assert.equal(hudResult.topologyEmptyReason.value, 'no_provider');
  assert.equal(quotaResult.quotaHasProvider.value, false);
  assert.equal(quotaResult.quotaAvailable.value, false);
  assert.equal(quotaResult.emptyReason.value, 'no_provider');

  scope.stop();
});

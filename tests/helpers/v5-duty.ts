import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { QuotaMetric, QuotaOverviewItem } from '../../packages/core/src/index.ts';
import type { PierPlugin } from '../../packages/core/src/plugin.ts';
import { createMattersPlugin } from '../../plugins/matters/src/index.ts';
import { createStandbyPlugin } from '../../plugins/standby/src/index.ts';
import { until, type Lab, type Hub } from './v5-lab.ts';

export function quotaSource(clock: () => number) {
  const metrics: Record<string, QuotaMetric> = {};
  let reads = 0;
  function overview(): QuotaOverviewItem[] {
    const now = new Date(clock()).toISOString();
    return [
      {
        deviceId: 'local',
        status: 'ready',
        views: Object.entries(metrics).map(([providerId, metric]) => {
          const target = {
            deviceId: 'local',
            sourceBindingId: providerId,
            owner: { kind: 'provider' as const, providerId },
            quotaScopeId: providerId,
            accountGeneration: '1',
          };
          return {
            target,
            capabilities: { active: 'supported' as const, passive: false },
            freshness: 'fresh' as const,
            connectivity: 'online' as const,
            fetchedAt: now,
            current: {
              kind: 'available' as const,
              snapshot: {
                version: 1 as const,
                target,
                label: providerId,
                observedAt: now,
                completeness: 'complete' as const,
                windows: [
                  {
                    id: 'budget',
                    label: '额度',
                    metric,
                    modelMatch: { kind: 'all' as const },
                    source: 'active' as const,
                    observedAt: now,
                    windowSeconds: 3600,
                  },
                ],
              },
            },
          };
        }),
      },
    ];
  }
  const plugin: PierPlugin = {
    id: 'quota-channel',
    protocolVersion: 1,
    name: 'Quota Channel',
    server(host) {
      host.registerQuotaOverviewProvider!(async () => {
        reads++;
        return overview();
      });
    },
  };
  return { plugin, metrics, overview, reads: () => reads };
}

export async function configureChannel(h: Hub, l: Lab, id: string, trustDomain = 'internal') {
  await h.client.requestJson('/api/providers/' + id, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      label: id,
      trustDomain,
      baseUrl: l.modelUrl,
      wireApi: 'openai-responses',
    }),
  });
}

export async function duty(l: Lab, shared = false, loaded?: PierPlugin[]) {
  let now = Date.now();
  const clock = () => now;
  const source = quotaSource(clock);
  const timers = new Set<unknown>();
  const scheduler = {
    setTimeout(fn: () => void, delay: number) {
      const handle = setTimeout(() => {
        timers.delete(handle);
        fn();
      }, delay);
      timers.add(handle);
      return handle;
    },
    clearTimeout(handle: unknown) {
      timers.delete(handle);
      clearTimeout(handle as NodeJS.Timeout);
    },
  };
  const plugins = () => [
    createMattersPlugin({ coalesceMs: 30 }),
    createStandbyPlugin({ clock, scheduler }),
    source.plugin,
  ];
  const slot = (provider: string, model: string) => ({
    agent: 'codex',
    provider,
    model,
    trustDomain: 'internal' as const,
  });
  const primaryLead = slot('lead-a', 'lead-model');
  const primaryWorker = slot(shared ? 'lead-a' : 'work-a', 'work-model');
  const standbyWorker = slot('work-b', 'work-backup');
  const standbyLead = loaded?.some((p) => p.id === 'channel')
    ? standbyWorker
    : slot('lead-b', 'lead-backup');
  const linkedRecipe = {
    primaryRecipeId: 'plan-a',
    standbyRecipeId: 'plan-b',
    primaryLead,
    primaryWorker,
    standbyLead,
    standbyWorker,
  };
  const a = await l.seed('主控甲', primaryLead.provider, primaryLead.model);
  const b = await l.seed('主控乙', standbyLead.provider, standbyLead.model);
  const observed = (entries: PierPlugin[]) =>
    entries.map((plugin) =>
      plugin.id === 'standby' ? createStandbyPlugin({ clock, scheduler }) : plugin,
    );
  const h = await l.boot(loaded ? [...observed(loaded), source.plugin] : plugins(), clock);
  const provider = (id: string, trustDomain?: string) => configureChannel(h, l, id, trustDomain);
  for (const id of ['lead-a', 'lead-b', 'work-a', 'work-b'])
    if (id !== 'work-b' || !loaded?.some((p) => p.id === 'channel')) await provider(id);
  const id = await h.ids();
  const A = id(a),
    B = id(b);
  const matter = await h.lead('三态切换', A);
  const group = (
    await h.client.createSessionGroup({ mode: 'link', sourceSessionId: A, targetSessionId: B })
  ).group;
  const profile = ({ agent, model, provider }: typeof primaryLead) => ({ agent, model, provider });
  await h.matters.updateSettings({
    dispatchProfiles: {
      coordinator: profile(primaryLead),
      work: profile(primaryWorker),
      debug: profile(primaryWorker),
    },
  });
  await h.standby.updatePolicy({
    enabled: true,
    hysteresisMinutes: 30,
    recoveryMinRemainPct: 20,
    returnMode: 'confirm',
    strictTrustDomain: true,
    expectedRevision: (await h.standby.getPolicy()).policy.revision,
    linkedRecipe,
  });
  function exhaust(which: 'lead' | 'work' | 'pool') {
    const target = which === 'work' ? primaryWorker : primaryLead;
    h.quota.record({
      agent: 'codex',
      providerId: target.provider,
      modelGroup: which === 'pool' ? undefined : target.model,
      code: 'quota_exhausted',
      resetsAt: new Date(now + 3600000).toISOString(),
      nowMs: now,
    });
  }
  async function scope(expected: string, initialHistory = group.handoffHistory) {
    await until(
      async () => (await h.standby.getStatus()).effectiveRoleScope === expected,
      expected,
    );
    const current = await h.standby.getStatus();
    const isWorker = expected === 'worker_only';
    assert.equal(current.activeDuties.length, isWorker ? 0 : 1);
    if (!isWorker) assert.equal(current.activeDuties[0]!.standbySessionId, B);
    const row = await h.client.getSessionGroup(group.groupId);
    assert.equal(row.activeSessionId, isWorker ? A : B);
    if (isWorker) assert.deepEqual(row.handoffHistory, initialHistory);
  }
  async function dispatch(
    hub: Hub,
    supervisorSessionId: string,
    expected: typeof primaryWorker,
    text = '检查 ' + randomUUID(),
  ) {
    const result = await hub.matters.dispatchMatterSession({
      matterId: matter,
      supervisorSessionId,
      mode: 'work',
      goal: '验证工作档',
      text,
      delegate: true,
      worktree: 'none',
    });
    const thread = await l.adapter.read(result.receipt.nativeId);
    assert.equal(thread.provider, expected.provider);
    assert.equal(thread.replySelection?.model, expected.model);
    return result.receipt.nativeId;
  }
  return {
    h,
    observed,
    plugins,
    clock,
    timers,
    source,
    provider,
    exhaust,
    scope,
    dispatch,
    group: group.groupId,
    A,
    B,
    a,
    b,
    matter,
    ...linkedRecipe,
    advance: (ms: number) => {
      now += ms;
    },
    recover(which: 'lead' | 'work', evidence?: number | QuotaMetric) {
      const target = which === 'work' ? primaryWorker : primaryLead;
      if (evidence === undefined) delete source.metrics[target.provider];
      else
        source.metrics[target.provider] =
          typeof evidence === 'number'
            ? { kind: 'percent', usedPercent: 100 - evidence, remainingPercent: evidence }
            : evidence;
      h.quota.clear('codex', target.provider, 'turn_succeeded', now);
    },
  };
}

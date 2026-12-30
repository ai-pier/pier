// Dimension A (Part 2: screen, cron, notify, sync, succession, world)
// and Dimension C (read-only Share Guest 403 security boundary matrix).
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import {
  fetchPluginJson,
  type AllPluginsProbeContext,
  type OfficialPluginId,
} from './all-plugins-probes.ts';
import { waitForCondition } from './process-harness.ts';

export async function probeScreen(ctx: AllPluginsProbeContext): Promise<string> {
  const res = await fetchPluginJson<{
    deviceId: string;
    pluginAvailable: boolean;
    targets: unknown[];
    scannedPorts: unknown[];
  }>(
    ctx.baseUrl,
    ctx.token,
    `/api/plugins/screen/targets?sessionId=${encodeURIComponent(ctx.leadSessionId)}`,
  );
  assert.equal(res.status, 200);
  assert.ok(typeof res.data.deviceId === 'string' && res.data.deviceId.length > 0);
  assert.equal(typeof res.data.pluginAvailable, 'boolean');
  assert.ok(Array.isArray(res.data.targets));
  assert.ok(Array.isArray(res.data.scannedPorts));

  return `pluginAvailable=${res.data.pluginAvailable}, targets=${res.data.targets.length}, scannedPorts=${res.data.scannedPorts.length}`;
}

export async function probeCron(ctx: AllPluginsProbeContext): Promise<string> {
  const created = await fetchPluginJson<{ job: { id: string; name: string; enabled: boolean } }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/cron/jobs',
    {
      method: 'POST',
      body: JSON.stringify({
        name: 'RC All-13 Cron Probe',
        enabled: true,
        kind: 'cron',
        cron: '0 9 * * *',
        targetMode: 'existing-session',
        sessionId: ctx.leadSessionId,
        prompt: 'Check status',
      }),
    },
  );
  assert.equal(created.status, 201, `cron create failed: ${JSON.stringify(created.data)}`);
  const jobId = created.data.job.id;

  const listed = await fetchPluginJson<{ jobs: Array<{ id: string }> }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/cron/jobs',
  );
  assert.equal(listed.status, 200);
  assert.ok(listed.data.jobs.some((j) => j.id === jobId));

  const updated = await fetchPluginJson<{ job: { id: string; enabled: boolean; name: string } }>(
    ctx.baseUrl,
    ctx.token,
    `/api/plugins/cron/jobs/${encodeURIComponent(jobId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false, name: 'RC All-13 Cron Probe Paused' }),
    },
  );
  assert.equal(updated.status, 200);
  assert.equal(updated.data.job.enabled, false);
  assert.equal(updated.data.job.name, 'RC All-13 Cron Probe Paused');

  const deleted = await fetchPluginJson<{ deleted: boolean }>(
    ctx.baseUrl,
    ctx.token,
    `/api/plugins/cron/jobs/${encodeURIComponent(jobId)}`,
    { method: 'DELETE' },
  );
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.deleted, true);

  const after = await fetchPluginJson<{ jobs: Array<{ id: string }> }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/cron/jobs',
  );
  assert.equal(
    after.data.jobs.some((j) => j.id === jobId),
    false,
    'deleted cron job must disappear from list',
  );

  return `crud=${jobId}(create->list->pause->delete)`;
}

export async function probeNotify(ctx: AllPluginsProbeContext): Promise<string> {
  const status = await fetchPluginJson<Record<string, unknown>>(
    ctx.baseUrl,
    ctx.token,
    '/api/notify/status',
  );
  assert.equal(status.status, 200);

  const initial = await fetchPluginJson<{
    preferences: { enabled: boolean; categories?: { turn_terminal?: boolean } };
  }>(ctx.baseUrl, ctx.token, '/api/notify/preferences');
  assert.equal(initial.status, 200);
  const origTurnTerminal = Boolean(initial.data.preferences.categories?.turn_terminal);

  const patched = await fetchPluginJson<{
    preferences: { categories?: { turn_terminal?: boolean } };
  }>(ctx.baseUrl, ctx.token, '/api/notify/preferences', {
    method: 'PATCH',
    body: JSON.stringify({ categories: { turn_terminal: !origTurnTerminal } }),
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.preferences.categories?.turn_terminal, !origTurnTerminal);

  const reread = await fetchPluginJson<{
    preferences: { categories?: { turn_terminal?: boolean } };
  }>(ctx.baseUrl, ctx.token, '/api/notify/preferences');
  assert.equal(reread.data.preferences.categories?.turn_terminal, !origTurnTerminal);

  await fetchPluginJson(ctx.baseUrl, ctx.token, '/api/notify/preferences', {
    method: 'PATCH',
    body: JSON.stringify({ categories: { turn_terminal: origTurnTerminal } }),
  });

  return `status=200, preferences roundtrip(turn_terminal=${String(!origTurnTerminal)}->restored)`;
}

export async function probeSync(ctx: AllPluginsProbeContext): Promise<string> {
  const status = await fetchPluginJson<{
    active: boolean;
    assetsCount: number;
    devices: unknown[];
  }>(ctx.baseUrl, ctx.token, '/api/sync/status');
  assert.equal(status.status, 200);
  assert.equal(typeof status.data.active, 'boolean');
  assert.ok(Array.isArray(status.data.devices));

  const plans = await fetchPluginJson<{ plans: unknown[] }>(
    ctx.baseUrl,
    ctx.token,
    '/api/sync/plans',
  );
  assert.equal(plans.status, 200);
  assert.ok(Array.isArray(plans.data.plans));

  // Dry-run plan generation only (never calls /apply, zero writes to ~/.codex or ~/.claude).
  const dryRun = await fetchPluginJson<{ plan: { id: string; status: string } }>(
    ctx.baseUrl,
    ctx.token,
    '/api/sync/plans',
    { method: 'POST', body: JSON.stringify({}) },
  );
  assert.equal(dryRun.status, 200, `sync dry-run plan failed: ${JSON.stringify(dryRun.data)}`);
  assert.ok(typeof dryRun.data.plan?.id === 'string' && dryRun.data.plan.id.length > 0);

  return `status(active=${status.data.active}), dryRunPlan=${dryRun.data.plan.id}`;
}

export async function probeSuccession(ctx: AllPluginsProbeContext): Promise<string> {
  const initial = await fetchPluginJson<{
    policy: { graceMinutes: number; autoEnabled: boolean };
    canEdit: boolean;
  }>(ctx.baseUrl, ctx.token, '/api/plugins/succession/policy');
  assert.equal(initial.status, 200);
  assert.equal(initial.data.canEdit, true);
  const origGrace = initial.data.policy.graceMinutes;
  const nextGrace = origGrace === 45 ? 35 : 45;

  const proposals = await fetchPluginJson<{ proposals: unknown[] }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/succession/proposals',
  );
  assert.equal(proposals.status, 200);
  assert.ok(Array.isArray(proposals.data.proposals));

  const patched = await fetchPluginJson<{ policy: { graceMinutes: number } }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/succession/policy',
    {
      method: 'PATCH',
      body: JSON.stringify({ graceMinutes: nextGrace }),
    },
  );
  assert.equal(patched.status, 200);
  assert.equal(patched.data.policy.graceMinutes, nextGrace);

  const reread = await fetchPluginJson<{ policy: { graceMinutes: number } }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/succession/policy',
  );
  assert.equal(reread.data.policy.graceMinutes, nextGrace);

  await fetchPluginJson(ctx.baseUrl, ctx.token, '/api/plugins/succession/policy', {
    method: 'PATCH',
    body: JSON.stringify({ graceMinutes: origGrace }),
  });

  return `proposals=${proposals.data.proposals.length}, policy roundtrip(graceMinutes=${origGrace}->${nextGrace}->restored)`;
}

export async function probeWorld(ctx: AllPluginsProbeContext): Promise<string> {
  const initial = await fetchPluginJson<{
    snapshot: {
      profile: { skin: string };
      buildings: Array<{ groupKey: string; gridX: number; gridY: number; customPlaced: boolean }>;
    };
  }>(ctx.baseUrl, ctx.token, '/api/plugins/world/snapshot');
  assert.equal(initial.status, 200);
  assert.ok(initial.data.snapshot.profile);

  for (const skin of ['cyber', 'farm', 'raft'] as const) {
    const updated = await fetchPluginJson<{ profile: { skin: string } }>(
      ctx.baseUrl,
      ctx.token,
      '/api/plugins/world/preferences',
      { method: 'PATCH', body: JSON.stringify({ skin }) },
    );
    assert.equal(updated.status, 200);
    assert.equal(updated.data.profile.skin, skin);

    const snap = await fetchPluginJson<{ snapshot: { profile: { skin: string } } }>(
      ctx.baseUrl,
      ctx.token,
      '/api/plugins/world/snapshot',
    );
    assert.equal(snap.status, 200);
    assert.equal(snap.data.snapshot.profile.skin, skin, `world skin ${skin} must persist`);
  }

  assert.ok(
    initial.data.snapshot.buildings.length > 0,
    'world snapshot must contain at least one building to verify persisted layout',
  );
  const targetGroupKey = initial.data.snapshot.buildings[0]!.groupKey;
  const layoutPut = await fetchPluginJson<{
    layout: { groupKey: string; gridX: number; gridY: number };
  }>(ctx.baseUrl, ctx.token, '/api/plugins/world/layout', {
    method: 'PUT',
    body: JSON.stringify({ groupKey: targetGroupKey, gridX: 4, gridY: 5 }),
  });
  assert.equal(layoutPut.status, 200);
  assert.equal(layoutPut.data.layout.gridX, 4);
  assert.equal(layoutPut.data.layout.gridY, 5);

  // Wait past WorldEngine snapshot cache TTL so readback verifies persisted layout.
  await delay(1_300);
  const layoutSnap = await fetchPluginJson<{
    snapshot: {
      buildings: Array<{ groupKey: string; gridX: number; gridY: number; customPlaced: boolean }>;
    };
  }>(ctx.baseUrl, ctx.token, '/api/plugins/world/snapshot');
  assert.equal(layoutSnap.status, 200);
  const matchedBuilding = layoutSnap.data.snapshot.buildings.find(
    (b) => b.groupKey === targetGroupKey,
  );
  assert.ok(
    matchedBuilding,
    `world snapshot readback must include placed building "${targetGroupKey}"`,
  );
  assert.equal(matchedBuilding.gridX, 4);
  assert.equal(matchedBuilding.gridY, 5);
  assert.equal(matchedBuilding.customPlaced, true);

  const readRes = await fetchPluginJson<{ ok: boolean }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/world/sessions/read',
    {
      method: 'POST',
      body: JSON.stringify({ sessionIds: [ctx.leadSessionId] }),
    },
  );
  assert.equal(readRes.status, 200);
  assert.equal(readRes.data.ok, true);

  return `skins(cyber->farm->raft)=ok, layout(${targetGroupKey}@4,5)=ok, readCursor=ok`;
}

export async function probeBriefing(ctx: AllPluginsProbeContext): Promise<string> {
  const initial = await fetchPluginJson<{ overviewEnabled: boolean; counts: { open: number } }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/briefing/status',
  );
  assert.equal(initial.status, 200);
  assert.equal(typeof initial.data.overviewEnabled, 'boolean');

  const activated = await fetchPluginJson<{ overviewEnabled: boolean }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/briefing/onboarding/activate',
    { method: 'POST', body: JSON.stringify({}) },
  );
  assert.equal(activated.status, 200);
  assert.equal(activated.data.overviewEnabled, true, 'briefing overview must activate cleanly');

  const upserted = await fetchPluginJson<{ item: { id: string; status: string } }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/briefing/items/upsert',
    {
      method: 'POST',
      body: JSON.stringify({
        dedupeKey: 'rc-all13-briefing-probe',
        sessionId: ctx.leadSessionId,
        priority: 'review',
        reason: 'coordinator_digest',
        title: 'Release Confidence Briefing Probe',
        summary: 'Verify briefing item lifecycle and memory roundtrip.',
      }),
    },
  );
  assert.equal(upserted.status, 200, `briefing upsert failed: ${JSON.stringify(upserted.data)}`);
  const itemId = upserted.data.item.id;

  const listed = await fetchPluginJson<{ items: Array<{ id: string }> }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/briefing/items',
  );
  assert.equal(listed.status, 200);
  assert.ok(
    listed.data.items.some((i) => i.id === itemId),
    'briefing items list must contain upserted item',
  );

  const resolved = await fetchPluginJson<{ item: { id: string; status: string } }>(
    ctx.baseUrl,
    ctx.token,
    `/api/plugins/briefing/items/${encodeURIComponent(itemId)}/resolve`,
    { method: 'POST', body: JSON.stringify({ note: 'Resolved by E2E probe' }) },
  );
  assert.equal(resolved.status, 200);
  assert.equal(resolved.data.item.status, 'resolved');

  const memKey = 'rc_briefing_probe_mem';
  const memPut = await fetchPluginJson<{ memory: { key: string; content: string } }>(
    ctx.baseUrl,
    ctx.token,
    `/api/plugins/briefing/memories/${encodeURIComponent(memKey)}`,
    {
      method: 'PUT',
      body: JSON.stringify({
        title: 'RC Briefing Memory',
        content: 'PIER_BRIEFING_E2E_OK',
      }),
    },
  );
  assert.equal(memPut.status, 200);
  assert.equal(memPut.data.memory.key, memKey);

  const memList = await fetchPluginJson<{ memories: Array<{ key: string; content: string }> }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/briefing/memories',
  );
  assert.equal(memList.status, 200);
  assert.ok(
    memList.data.memories.some((m) => m.key === memKey && m.content === 'PIER_BRIEFING_E2E_OK'),
    'briefing memory roundtrip must persist',
  );

  const memDel = await fetchPluginJson<Record<string, unknown>>(
    ctx.baseUrl,
    ctx.token,
    `/api/plugins/briefing/memories/${encodeURIComponent(memKey)}`,
    { method: 'DELETE' },
  );
  assert.equal(memDel.status, 200);

  return `activated=true, item=${itemId}(upsert->list->resolve), memory=${memKey}(put->list->delete)`;
}

export async function probeCaptain(ctx: AllPluginsProbeContext): Promise<string> {
  const status = await fetchPluginJson<{
    enabled?: boolean;
    mattersDependency?: string;
    captainsCount?: number;
    pendingCount?: number;
  }>(ctx.baseUrl, ctx.token, '/api/plugins/captain/status');
  assert.equal(status.status, 200);
  assert.equal(
    typeof status.data.captainsCount,
    'number',
    'captain status must return captainsCount',
  );
  assert.equal(status.data.mattersDependency, 'ready', 'captain status must see matters ready');

  const projection = await fetchPluginJson<{
    captains?: unknown[];
    pendingItems?: unknown[];
    recentRoutes?: unknown[];
  }>(ctx.baseUrl, ctx.token, '/api/plugins/captain/projection');
  assert.equal(projection.status, 200);
  assert.ok(Array.isArray(projection.data.captains));
  assert.ok(Array.isArray(projection.data.pendingItems));
  return `status=200(captains=${status.data.captainsCount}), projection=200, matters=${status.data.mattersDependency}`;
}

export async function probeEval(ctx: AllPluginsProbeContext): Promise<string> {
  const presets = await fetchPluginJson<{
    presets: unknown[];
    coordinatorScenarios: unknown[];
    workerTracks: unknown[];
  }>(ctx.baseUrl, ctx.token, '/api/plugins/eval/presets');
  assert.equal(presets.status, 200);
  assert.equal(presets.data.presets.length, 3);
  assert.equal(presets.data.coordinatorScenarios.length, 15);
  assert.equal(presets.data.workerTracks.length, 4);

  const providers = await fetchPluginJson<{ providers: unknown[] }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/eval/providers',
  );
  assert.equal(providers.status, 200);
  assert.ok(Array.isArray(providers.data.providers));

  const started = await fetchPluginJson<{ run: { id: string } }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/eval/runs',
    {
      method: 'POST',
      body: JSON.stringify({
        preset: 'quick',
        mode: 'dry-run',
        subjects: [
          {
            id: 'rc-codex-smoke',
            label: 'codex / rc-smoke',
            providerId: 'local',
            harness: 'codex',
            model: 'rc-smoke',
          },
        ],
      }),
    },
  );
  assert.equal(started.status, 201);
  const runId = started.data.run.id;
  await waitForCondition(
    async () => {
      const detail = await fetchPluginJson<{ run: { status: string } }>(
        ctx.baseUrl,
        ctx.token,
        `/api/plugins/eval/runs/${encodeURIComponent(runId)}`,
      );
      return detail.status === 200 && detail.data.run.status === 'completed';
    },
    'eval dry-run completion',
    15_000,
  );
  const report = await fetchPluginJson<{ report: { isSyntheticDryRun: boolean } }>(
    ctx.baseUrl,
    ctx.token,
    `/api/plugins/eval/runs/${encodeURIComponent(runId)}/report`,
  );
  assert.equal(report.status, 200);
  assert.equal(report.data.report.isSyntheticDryRun, true);
  return `presets=3, scenarios=15, dryRun=${runId}(completed)`;
}

export interface Share403Check {
  readonly pluginId: OfficialPluginId;
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly body?: Record<string, unknown>;
}

export function buildAllPluginsShare403Checks(leadSessionId: string): Share403Check[] {
  return [
    {
      pluginId: 'matters',
      method: 'POST',
      path: '/api/matters',
      body: { title: 'Unauthorized Guest Matter' },
    },
    {
      pluginId: 'files',
      method: 'PUT',
      path: '/api/plugins/files/write',
      body: { sessionId: leadSessionId, path: 'guest-blocked.txt', content: 'nope' },
    },
    {
      pluginId: 'git',
      method: 'GET',
      path: `/api/plugins/git/status?sessionId=${encodeURIComponent(leadSessionId)}`,
    },
    {
      pluginId: 'terminal',
      method: 'POST',
      path: '/api/plugins/terminal/sessions',
      body: { sessionId: leadSessionId, shell: '/bin/sh' },
    },
    {
      pluginId: 'preview',
      method: 'GET',
      path: '/api/plugins/preview/targets',
    },
    {
      pluginId: 'usage',
      method: 'GET',
      path: '/api/plugins/usage/summary',
    },
    {
      pluginId: 'screen',
      method: 'GET',
      path: `/api/plugins/screen/targets?sessionId=${encodeURIComponent(leadSessionId)}`,
    },
    {
      pluginId: 'cron',
      method: 'POST',
      path: '/api/plugins/cron/jobs',
      body: {
        name: 'Unauthorized Cron',
        kind: 'cron',
        cron: '0 9 * * *',
        targetMode: 'existing-session',
        sessionId: leadSessionId,
        prompt: 'blocked',
      },
    },
    {
      pluginId: 'notify',
      method: 'PATCH',
      path: '/api/notify/preferences',
      body: { enabled: false },
    },
    {
      pluginId: 'sync',
      method: 'GET',
      path: '/api/sync/status',
    },
    {
      pluginId: 'succession',
      method: 'PATCH',
      path: '/api/plugins/succession/policy',
      body: { graceMinutes: 60 },
    },
    {
      pluginId: 'world',
      method: 'PATCH',
      path: '/api/plugins/world/preferences',
      body: { skin: 'cyber' },
    },
    {
      pluginId: 'eval',
      method: 'GET',
      path: '/api/plugins/eval/presets',
    },
    {
      pluginId: 'briefing',
      method: 'GET',
      path: '/api/plugins/briefing/status',
    },
    {
      pluginId: 'captain',
      method: 'GET',
      path: '/api/plugins/captain/status',
    },
  ];
}

export async function runAllPluginsShare403Matrix(
  baseUrl: string,
  guestToken: string,
  leadSessionId: string,
): Promise<OfficialPluginId[]> {
  const checks = buildAllPluginsShare403Checks(leadSessionId);
  const verified: OfficialPluginId[] = [];
  for (const check of checks) {
    const res = await fetch(`${baseUrl}${check.path}`, {
      method: check.method,
      headers: {
        authorization: `Bearer ${guestToken}`,
        ...(check.body ? { 'content-type': 'application/json' } : {}),
      },
      ...(check.body ? { body: JSON.stringify(check.body) } : {}),
    });
    await res.arrayBuffer();
    assert.equal(
      res.status,
      403,
      `Read-only share guest must receive 403 for [${check.pluginId}] ${check.method} ${check.path}, got ${res.status}`,
    );
    verified.push(check.pluginId);
  }
  return verified;
}

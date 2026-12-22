import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Command } from 'commander';
import type { Adapter } from '@ai-pier/core';
import { createPierHub, createPierNode } from '../../../packages/hub/src/index.ts';
import {
  createSyncPlugin,
  localOverlayPath,
  writeLocalOverlay,
  type SyncAsset,
  type SyncConflict,
  type SyncPlan,
  type SyncSnapshot,
} from '../src/index.ts';
import { registerCli } from '../src/cli.ts';
import { computeDeviceMergePlan } from '../src/merge.ts';
import { scanAssetForSecrets } from '../src/security.ts';
import { resolveRuntimeTargets } from '../src/writers/index.ts';
import { fromNativeTomlMcp, renderTomlMcpServerBlock } from '../src/writers/toml.ts';
import { mcpFormStateToPayload, mcpPayloadToFormState } from '../src/web/mcp-form.ts';
import { sanitizeGitBackupConfig, validateGitRemoteUrl } from '../src/git.ts';
import { registerSyncServer } from '../src/server.ts';
import Fastify from 'fastify';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';

const execFileAsync = promisify(execFile);

function fakeAdapter(agent: string): Adapter {
  return {
    agent,
    async list() {
      return [];
    },
    async lookup() {
      throw new Error('not used');
    },
    async read() {
      throw new Error('not used');
    },
    async send() {
      throw new Error('not used');
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function createIsolatedDeviceEnv(root: string, name: string) {
  const base = join(root, name);
  const homeDir = join(base, 'home');
  const stateDir = join(base, 'state');
  const codexHome = join(homeDir, '.codex');
  const claudeHome = join(homeDir, '.claude');
  const agyCliHome = join(homeDir, '.gemini', 'antigravity-cli');
  const agyAppHome = join(homeDir, '.gemini', 'antigravity');
  await mkdir(codexHome, { recursive: true });
  await mkdir(claudeHome, { recursive: true });
  await mkdir(agyCliHome, { recursive: true });
  await mkdir(agyAppHome, { recursive: true });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  return { base, homeDir, stateDir, codexHome, claudeHome, agyCliHome, agyAppHome };
}

test('dual devices bidirectional 3-way sync, concurrent conflict copy, delete-vs-modify conflict, and plan_stale enforcement', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-sync-dual-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const hubDir = join(root, 'hub-state');
  const hubHome = join(root, 'hub-home');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(hubHome, { recursive: true });

  const devA = await createIsolatedDeviceEnv(root, 'device-a');
  const devB = await createIsolatedDeviceEnv(root, 'device-b');

  const hub = await createPierHub({
    stateDir: hubDir,
    plugins: [createSyncPlugin({ homeDir: hubHome, os: 'linux' })],
  });
  t.after(() => hub.close());
  const origin = await hub.listen();
  const auth = { authorization: 'Bearer ' + hub.masterToken };

  const nodeA = createPierNode({
    stateDir: devA.stateDir,
    name: 'DevA-Linux',
    bindings: [
      { adapter: fakeAdapter('codex'), source: devA.codexHome },
      { adapter: fakeAdapter('claude'), source: devA.claudeHome },
    ],
    plugins: [createSyncPlugin({ homeDir: devA.homeDir, os: 'linux', deviceTags: ['devbox'] })],
  });
  t.after(() => nodeA.close());

  const nodeB = createPierNode({
    stateDir: devB.stateDir,
    name: 'DevB-Mac',
    bindings: [
      { adapter: fakeAdapter('codex'), source: devB.codexHome },
      { adapter: fakeAdapter('claude'), source: devB.claudeHome },
    ],
    plugins: [createSyncPlugin({ homeDir: devB.homeDir, os: 'darwin', deviceTags: ['laptop'] })],
  });
  t.after(() => nodeB.close());

  await nodeA.pairWithCode({ origin, code: (await hub.issuePairCode({ origin })).code });
  await nodeB.pairWithCode({ origin, code: (await hub.issuePairCode({ origin })).code });
  await waitFor(() => hub.hub.online(nodeA.deviceId) && hub.hub.online(nodeB.deviceId));

  // 1. Seed canonical assets on Hub (rule + memory + skill + stdio MCP with $HOME & ${ENV_VAR})
  const upsert = async (body: object) => {
    const res = await hub.app.inject({
      method: 'POST',
      url: '/api/sync/assets',
      headers: auth,
      payload: body,
    });
    assert.equal(res.statusCode, 200, res.body);
    return (res.json() as { asset: SyncAsset }).asset;
  };

  await upsert({
    kind: 'rule',
    key: 'strict-types',
    title: 'Strict Types',
    payload: { title: 'Strict Types', content: 'Always enable strict TypeScript checks.' },
  });
  await upsert({
    kind: 'memory',
    key: 'team-prefs',
    title: 'Team Prefs',
    payload: { title: 'Team Prefs', content: 'Use pnpm and Node 24.' },
  });
  await upsert({
    kind: 'skill',
    key: 'code-review',
    title: 'Code Review',
    payload: {
      description: 'Structured code review workflow',
      files: [
        { path: 'SKILL.md', content: '# Code Review\nCheck invariants first.\n' },
        { path: 'guides/checklist.md', content: '- Verify tests\n' },
      ],
    },
  });
  await upsert({
    kind: 'mcp',
    key: 'github-mcp',
    title: 'GitHub MCP',
    payload: {
      transport: 'stdio',
      command: '$HOME/.local/bin/github-mcp',
      args: ['--root', '$HOME/repos'],
      env: { GITHUB_TOKEN: '${GITHUB_TOKEN}', LOG_LEVEL: 'info' },
    },
  });

  // 2. Dry-run plan for both devices (read-only — no files written yet!)
  const plan1Res = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: auth,
    payload: { deviceIds: [nodeA.deviceId, nodeB.deviceId] },
  });
  assert.equal(plan1Res.statusCode, 200, plan1Res.body);
  const plan1 = (plan1Res.json() as { plan: SyncPlan }).plan;
  assert.equal(plan1.summary.conflicts, 0);
  assert.equal(plan1.summary.errors, 0);
  assert.ok(plan1.summary.pushToDevice >= 8);
  assert.equal(existsSync(join(devA.codexHome, 'AGENTS.md')), false);
  assert.equal(existsSync(join(devB.claudeHome, 'CLAUDE.md')), false);

  // 3. Apply plan1 -> verify $HOME dynamically expanded per device
  const apply1Res = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${plan1.id}/apply`,
    headers: auth,
  });
  assert.equal(apply1Res.statusCode, 200, apply1Res.body);

  const devACodexToml = await readFile(join(devA.codexHome, 'config.toml'), 'utf8');
  const devBClaudeJson = await readFile(join(devB.homeDir, '.claude.json'), 'utf8');
  assert.ok(devACodexToml.includes(join(devA.homeDir, '.local/bin/github-mcp')));
  assert.ok(devACodexToml.includes('env_vars = ["GITHUB_TOKEN"]'));
  assert.ok(devBClaudeJson.includes(join(devB.homeDir, '.local/bin/github-mcp')));
  assert.ok(devBClaudeJson.includes('"${GITHUB_TOKEN}"'));

  // 4. Re-plan immediately -> 0 writes (full convergence)
  const noopPlanRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: auth,
    payload: { deviceIds: [nodeA.deviceId, nodeB.deviceId] },
  });
  const noopPlan = (noopPlanRes.json() as { plan: SyncPlan }).plan;
  assert.equal(noopPlan.summary.pushToDevice, 0);
  assert.equal(noopPlan.summary.pullToHub, 0);
  assert.equal(noopPlan.summary.conflicts, 0);

  // 5. Bidirectional sync: edit managed rule on deviceA -> pull_to_hub -> push_to_device on deviceB
  const devAAgentsPath = join(devA.codexHome, 'AGENTS.md');
  const devAAgentsBefore = await readFile(devAAgentsPath, 'utf8');
  await writeFile(
    devAAgentsPath,
    devAAgentsBefore.replace(
      'Always enable strict TypeScript checks.',
      'Always enable strict TypeScript checks and noImplicitAny.',
    ),
    'utf8',
  );

  const pullPlanRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: auth,
    payload: { deviceIds: [nodeA.deviceId] },
  });
  const pullPlan = (pullPlanRes.json() as { plan: SyncPlan }).plan;
  assert.ok(
    pullPlan.items.some((i) => i.key === 'strict-types' && i.action === 'pull_to_hub'),
    JSON.stringify(pullPlan.items),
  );
  const pullApplyRes = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${pullPlan.id}/apply`,
    headers: auth,
  });
  assert.equal(pullApplyRes.statusCode, 200, pullApplyRes.body);

  // Now sync deviceB -> should receive updated rule from Hub!
  const pushBPlanRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: auth,
    payload: { deviceIds: [nodeB.deviceId] },
  });
  const pushBPlan = (pushBPlanRes.json() as { plan: SyncPlan }).plan;
  assert.ok(pushBPlan.items.some((i) => i.key === 'strict-types' && i.action === 'push_to_device'));
  const pushBApply = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${pushBPlan.id}/apply`,
    headers: auth,
  });
  assert.equal(pushBApply.statusCode, 200, pushBApply.body);
  const devBAgents = await readFile(join(devB.codexHome, 'AGENTS.md'), 'utf8');
  assert.ok(devBAgents.includes('noImplicitAny'));

  // 6. Concurrent divergent edit -> preserves Hub version + writes conflict copy on deviceA without overwriting!
  await upsert({
    kind: 'rule',
    key: 'strict-types',
    title: 'Strict Types',
    payload: { title: 'Strict Types', content: 'Hub version wins after review.' },
  });
  const devAAgentsCur = await readFile(devAAgentsPath, 'utf8');
  await writeFile(
    devAAgentsPath,
    devAAgentsCur.replace(
      'Always enable strict TypeScript checks and noImplicitAny.',
      'DeviceA divergent local edit.',
    ),
    'utf8',
  );

  const conflictPlanRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: auth,
    payload: { deviceIds: [nodeA.deviceId] },
  });
  const conflictPlan = (conflictPlanRes.json() as { plan: SyncPlan }).plan;
  assert.ok(
    conflictPlan.items.some(
      (i) =>
        i.key === 'strict-types' && i.action === 'conflict' && i.conflictReason === 'both_modified',
    ),
  );
  const conflictApplyRes = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${conflictPlan.id}/apply`,
    headers: auth,
  });
  assert.equal(conflictApplyRes.statusCode, 200, conflictApplyRes.body);
  const { conflicts: openedConflicts } = conflictApplyRes.json() as { conflicts: SyncConflict[] };
  const bothModConflict = openedConflicts.find((c) => c.key === 'strict-types');
  assert.ok(bothModConflict);
  assert.ok(bothModConflict.conflictCopyPath && existsSync(bothModConflict.conflictCopyPath));
  // DeviceA's config file was NOT violently overwritten
  const devAAfterConflict = await readFile(devAAgentsPath, 'utf8');
  assert.ok(devAAfterConflict.includes('DeviceA divergent local edit.'));
  // Hub version was preserved
  const hubAssetRes = await hub.app.inject({
    method: 'GET',
    url: '/api/sync/assets/rule/strict-types',
    headers: auth,
  });
  assert.equal(
    (hubAssetRes.json() as { asset: SyncAsset }).asset.payload &&
      ((hubAssetRes.json() as { asset: SyncAsset }).asset.payload as { content: string }).content,
    'Hub version wins after review.',
  );
  // Attention feed surfaces open sync conflict
  const attentionRes = await hub.app.inject({
    method: 'GET',
    url: '/api/attention',
    headers: auth,
  });
  assert.equal(attentionRes.statusCode, 200);
  const attItems = (attentionRes.json() as { items: Array<{ source: string; reason: string }> })
    .items;
  assert.ok(attItems.some((item) => item.source === 'sync' && item.reason === 'sync-conflict'));

  // Resolve conflict with keep_hub -> next plan pushes Hub version cleanly
  const resolveRes = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/conflicts/${bothModConflict.id}/resolve`,
    headers: auth,
    payload: { resolution: 'keep_hub' },
  });
  assert.equal(resolveRes.statusCode, 200, resolveRes.body);

  // 7. Delete-vs-modify conflict: Hub deletes memory/team-prefs while deviceB edits it locally
  const delRes = await hub.app.inject({
    method: 'DELETE',
    url: '/api/sync/assets/memory/team-prefs',
    headers: auth,
  });
  assert.equal(delRes.statusCode, 200);
  const devBClaudeMd = join(devB.claudeHome, 'CLAUDE.md');
  const devBClaudeCur = await readFile(devBClaudeMd, 'utf8');
  await writeFile(
    devBClaudeMd,
    devBClaudeCur.replace('Use pnpm and Node 24.', 'Use pnpm and Node 24 with strict lockfile.'),
    'utf8',
  );
  const delModPlanRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: auth,
    payload: { deviceIds: [nodeB.deviceId] },
  });
  const delModPlan = (delModPlanRes.json() as { plan: SyncPlan }).plan;
  assert.ok(
    delModPlan.items.some(
      (i) =>
        i.key === 'team-prefs' &&
        i.action === 'conflict' &&
        i.conflictReason === 'hub_deleted_local_modified',
    ),
  );

  // 8. plan_stale: Hub revision changes after plan -> 409 plan_stale
  const staleHubPlanRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: auth,
    payload: { deviceIds: [nodeA.deviceId] },
  });
  const staleHubPlan = (staleHubPlanRes.json() as { plan: SyncPlan }).plan;
  await upsert({
    kind: 'rule',
    key: 'extra-rule',
    payload: { content: 'Trigger hub revision drift.' },
  });
  const staleHubApply = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${staleHubPlan.id}/apply`,
    headers: auth,
  });
  assert.equal(staleHubApply.statusCode, 409);
  assert.equal(staleHubApply.json().error.code, 'plan_stale');

  // 9. plan_stale: Device file mutates on disk after plan -> 409 plan_stale BEFORE writing
  const staleDevPlanRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: auth,
    payload: { deviceIds: [nodeA.deviceId] },
  });
  const staleDevPlan = (staleDevPlanRes.json() as { plan: SyncPlan }).plan;
  await writeFile(
    devAAgentsPath,
    (await readFile(devAAgentsPath, 'utf8')) + '\n# Manual edit\n',
    'utf8',
  );
  const staleDevApply = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${staleDevPlan.id}/apply`,
    headers: auth,
  });
  assert.equal(staleDevApply.statusCode, 409);
  assert.equal(staleDevApply.json().error.code, 'plan_stale');
});

test('zero-pollution JSON/TOML/Markdown/Skills writes, Agy physical-path dedup, AGENTS.override.md detection, OS/local.json skip, and lossless post-edit rollback', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-sync-writers-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dev = await createIsolatedDeviceEnv(root, 'workstation');
  const hubDir = join(root, 'hub-state');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });

  // Pre-seed unmanaged hand-written content across all 4 formats!
  const overridePath = join(dev.codexHome, 'AGENTS.override.md');
  const regularAgentsPath = join(dev.codexHome, 'AGENTS.md');
  await writeFile(regularAgentsPath, '# Regular AGENTS (should stay untouched)\n', 'utf8');
  await writeFile(overridePath, '# Hand-written Codex Override Header\nKeep me intact.\n', 'utf8');

  const codexTomlPath = join(dev.codexHome, 'config.toml');
  await writeFile(
    codexTomlPath,
    [
      '# Top-level user comment',
      'model = "o3"',
      'multiline_note = """',
      '[mcp_servers.fake_inside_string]',
      'not a real header',
      '"""',
      '',
      '[profiles.fast]',
      'model = "o4-mini"',
      '',
      '[mcp_servers.local_only]',
      'command = "/usr/local/bin/local-tool"',
      '',
    ].join('\n'),
    'utf8',
  );

  const claudeJsonPath = join(dev.homeDir, '.claude.json');
  await writeFile(
    claudeJsonPath,
    [
      '{',
      '  // Preserve this JSONC comment!',
      '  "theme": "dark",',
      '  "mcpServers": {',
      '    "local-only-server": {',
      '      "command": "/usr/local/bin/local-only"',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  const agyRulesDir = join(dev.homeDir, '.gemini', 'config', 'rules');
  await mkdir(agyRulesDir, { recursive: true });
  const unmanagedAgyRule = join(agyRulesDir, 'my-handwritten-rule.md');
  await writeFile(unmanagedAgyRule, '# Personal Agy rule\nDo not touch.\n', 'utf8');

  const claudeSkillsDir = join(dev.claudeHome, 'skills');
  await mkdir(join(claudeSkillsDir, 'unmanaged-skill'), { recursive: true });
  await writeFile(join(claudeSkillsDir, 'unmanaged-skill', 'SKILL.md'), '# Unmanaged\n', 'utf8');

  // Local-only overlay (mode 0600, never synced to Hub)
  writeLocalOverlay(dev.stateDir, {
    disabledAssets: ['rule:locally-muted'],
    deviceTags: ['gpu-box'],
    envOverrides: { SECRET_LOCAL_OVERLAY: 'never_upload_this_overlay_value' },
  });
  const overlayStat = await stat(localOverlayPath(dev.stateDir));
  assert.equal(overlayStat.mode & 0o777, 0o600);

  const hub = await createPierHub({
    stateDir: hubDir,
    plugins: [createSyncPlugin({ homeDir: dev.homeDir, os: 'linux' })],
  });
  t.after(() => hub.close());
  const origin = await hub.listen();
  const auth = { authorization: 'Bearer ' + hub.masterToken };

  const node = createPierNode({
    stateDir: dev.stateDir,
    name: 'Workstation',
    bindings: [
      { adapter: fakeAdapter('codex'), source: dev.codexHome },
      { adapter: fakeAdapter('claude'), source: dev.claudeHome },
      { adapter: fakeAdapter('agy'), source: dev.agyCliHome },
      { adapter: fakeAdapter('agy-app'), source: dev.agyAppHome },
      { adapter: fakeAdapter('acp-custom'), source: join(dev.homeDir, '.acp-custom') },
    ],
    plugins: [createSyncPlugin({ homeDir: dev.homeDir, os: 'linux' })],
  });
  t.after(() => node.close());
  await node.pairWithCode({ origin, code: (await hub.issuePairCode({ origin })).code });
  await waitFor(() => hub.hub.online(node.deviceId));

  const postAsset = async (body: object) => {
    const res = await hub.app.inject({
      method: 'POST',
      url: '/api/sync/assets',
      headers: auth,
      payload: body,
    });
    assert.equal(res.statusCode, 200, res.body);
  };

  await postAsset({
    kind: 'rule',
    key: 'shared-rule',
    payload: { title: 'Shared Rule', content: 'Prefer immutable data structures.' },
  });
  await postAsset({
    kind: 'rule',
    key: 'mac-only-rule',
    payload: { content: 'Use brew on macOS.' },
    scope: { os: ['darwin'] },
  });
  await postAsset({
    kind: 'rule',
    key: 'locally-muted',
    payload: { content: 'Disabled by local.json.' },
  });
  await postAsset({
    kind: 'skill',
    key: 'tdd-flow',
    payload: {
      description: 'TDD workflow',
      files: [{ path: 'SKILL.md', content: '# TDD\nRed -> Green -> Refactor\n' }],
    },
  });
  await postAsset({
    kind: 'mcp',
    key: 'linear-http',
    payload: {
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
      bearerTokenEnvVar: 'LINEAR_API_KEY',
      headers: { 'X-Org-Secret': '${LINEAR_ORG_SECRET}', 'X-Team': 'core' },
    },
  });

  // Preview plan
  const planRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: auth,
    payload: { deviceIds: [node.deviceId] },
  });
  assert.equal(planRes.statusCode, 200, planRes.body);
  const plan = (planRes.json() as { plan: SyncPlan }).plan;

  // Verify ACP reported as unsupported (read-only skipped)
  assert.ok(
    plan.devices[0].unsupportedSources?.some(
      (s) => s.agent === 'acp-custom' && s.reason === 'unsupported_runtime_mapping',
    ),
  );
  // Verify Codex AGENTS.override.md effective file note is shown
  const codexRuleItem = plan.items.find(
    (i) => i.key === 'shared-rule' && i.runtimeIds.includes('codex'),
  );
  assert.ok(codexRuleItem);
  assert.equal(codexRuleItem.filePath, overridePath);
  assert.ok(codexRuleItem.effectiveFileNote?.includes('AGENTS.override.md'));
  // Verify Agy CLI + Agy App deduplicated to a single physical target!
  const agyMcpItems = plan.items.filter(
    (i) => i.key === 'linear-http' && i.runtimeIds.includes('agy'),
  );
  assert.equal(agyMcpItems.length, 1);
  assert.deepEqual([...agyMcpItems[0].runtimeIds].sort(), ['agy', 'agy-app']);
  // Verify OS mismatch & local.json disabled items are skipped (not deleted!)
  assert.ok(
    plan.items.every(
      (i) =>
        (i.key !== 'mac-only-rule' || (i.action === 'skip' && i.reason === 'os_mismatch:linux')) &&
        (i.key !== 'locally-muted' || (i.action === 'skip' && i.reason === 'locally_disabled')),
    ),
  );
  // Verify local.json envOverrides NEVER leaked into plan payload
  assert.equal(JSON.stringify(plan).includes('never_upload_this_overlay_value'), false);

  // Apply plan
  const applyRes = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${plan.id}/apply`,
    headers: auth,
  });
  assert.equal(applyRes.statusCode, 200, applyRes.body);
  const { snapshots } = applyRes.json() as { snapshots: SyncSnapshot[] };

  // Verify zero-pollution writes across Markdown, TOML, JSON, and Skills
  assert.equal(
    await readFile(regularAgentsPath, 'utf8'),
    '# Regular AGENTS (should stay untouched)\n',
  );
  const overrideAfter = await readFile(overridePath, 'utf8');
  assert.ok(overrideAfter.startsWith('# Hand-written Codex Override Header\nKeep me intact.\n'));
  assert.ok(overrideAfter.includes('Prefer immutable data structures.'));

  const tomlAfter = await readFile(codexTomlPath, 'utf8');
  assert.ok(tomlAfter.includes('# Top-level user comment'));
  assert.ok(tomlAfter.includes('[mcp_servers.fake_inside_string]'));
  assert.ok(tomlAfter.includes('[profiles.fast]'));
  assert.ok(tomlAfter.includes('[mcp_servers.local_only]'));
  assert.ok(tomlAfter.includes('[mcp_servers.linear-http]'));
  assert.ok(tomlAfter.includes('bearer_token_env_var = "LINEAR_API_KEY"'));
  assert.ok(tomlAfter.includes('X-Org-Secret = "LINEAR_ORG_SECRET"'));

  const jsonAfter = await readFile(claudeJsonPath, 'utf8');
  assert.ok(jsonAfter.includes('// Preserve this JSONC comment!'));
  assert.ok(jsonAfter.includes('"theme": "dark"'));
  assert.ok(jsonAfter.includes('"local-only-server"'));
  assert.ok(jsonAfter.includes('"linear-http"'));
  assert.ok(jsonAfter.includes('"Bearer ${LINEAR_API_KEY}"'));

  assert.equal(await readFile(unmanagedAgyRule, 'utf8'), '# Personal Agy rule\nDo not touch.\n');
  assert.equal(
    await readFile(join(claudeSkillsDir, 'unmanaged-skill', 'SKILL.md'), 'utf8'),
    '# Unmanaged\n',
  );

  // === POST-APPLY UNMANAGED USER EDITS + LOSSLESS ROLLBACK ===
  // 1. User adds unmanaged paragraph above block in AGENTS.override.md
  await writeFile(
    overridePath,
    'User post-apply unmanaged note!\n' + (await readFile(overridePath, 'utf8')),
    'utf8',
  );
  // 2. User adds unmanaged section in config.toml
  await writeFile(
    codexTomlPath,
    (await readFile(codexTomlPath, 'utf8')) +
      '\n# Post-apply comment\n[profiles.post_apply]\nmodel = "gpt-5"\n',
    'utf8',
  );
  // 3. User adds unmanaged field in .claude.json
  await writeFile(
    claudeJsonPath,
    (await readFile(claudeJsonPath, 'utf8')).replace(
      '"theme": "dark",',
      '"theme": "dark",\n  "postApplyCustom": true,',
    ),
    'utf8',
  );
  // 4. User adds unmanaged notes.txt inside managed Claude skill dir
  const unmanagedSkillNote = join(claudeSkillsDir, 'tdd-flow', 'user-notes.txt');
  await writeFile(unmanagedSkillNote, 'My local notes inside skill dir.\n', 'utf8');

  // Rollback Markdown, TOML, JSON, and Skill snapshots -> ALL succeed and preserve EVERY post-apply unmanaged edit!
  const mdSnap = snapshots.find((s) => s.filePath === overridePath)!;
  const tomlSnap = snapshots.find((s) => s.filePath === codexTomlPath)!;
  const jsonSnap = snapshots.find((s) => s.filePath === claudeJsonPath)!;
  const skillSnap = snapshots.find(
    (s) => s.filePath === join(claudeSkillsDir, 'tdd-flow', 'SKILL.md'),
  )!;

  for (const snap of [mdSnap, tomlSnap, jsonSnap, skillSnap]) {
    assert.ok(snap);
    const rbRes = await hub.app.inject({
      method: 'POST',
      url: `/api/sync/snapshots/${snap.id}/rollback`,
      headers: auth,
    });
    assert.equal(rbRes.statusCode, 200, rbRes.body);
  }

  const overrideRolledBack = await readFile(overridePath, 'utf8');
  assert.ok(overrideRolledBack.includes('User post-apply unmanaged note!'));
  assert.ok(overrideRolledBack.includes('Keep me intact.'));
  assert.equal(overrideRolledBack.includes('pier-sync:begin'), false);

  const tomlRolledBack = await readFile(codexTomlPath, 'utf8');
  assert.ok(tomlRolledBack.includes('[profiles.post_apply]'));
  assert.ok(tomlRolledBack.includes('# Post-apply comment'));
  assert.ok(tomlRolledBack.includes('[mcp_servers.local_only]'));
  assert.equal(tomlRolledBack.includes('[mcp_servers.linear-http]'), false);

  const jsonRolledBack = await readFile(claudeJsonPath, 'utf8');
  assert.ok(jsonRolledBack.includes('// Preserve this JSONC comment!'));
  assert.ok(jsonRolledBack.includes('"postApplyCustom": true'));
  assert.ok(jsonRolledBack.includes('"local-only-server"'));
  assert.equal(jsonRolledBack.includes('"linear-http"'), false);

  assert.equal(existsSync(join(claudeSkillsDir, 'tdd-flow', 'SKILL.md')), false);
  assert.equal(await readFile(unmanagedSkillNote, 'utf8'), 'My local notes inside skill dir.\n');

  // === POST-APPLY MANAGED EDIT -> ROLLBACK MUST RETURN 409 rollback_conflict ===
  const plan2Res = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: auth,
    payload: { deviceIds: [node.deviceId] },
  });
  const plan2 = (plan2Res.json() as { plan: SyncPlan }).plan;
  const apply2Res = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${plan2.id}/apply`,
    headers: auth,
  });
  assert.equal(apply2Res.statusCode, 200, apply2Res.body);
  const snaps2 = (apply2Res.json() as { snapshots: SyncSnapshot[] }).snapshots;
  const mdSnap2 = snaps2.find((s) => s.filePath === overridePath)!;
  // User manually edits INSIDE the managed block
  await writeFile(
    overridePath,
    (await readFile(overridePath, 'utf8')).replace(
      'Prefer immutable data structures.',
      'User manually edited managed block!',
    ),
    'utf8',
  );
  const conflictRb = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/snapshots/${mdSnap2.id}/rollback`,
    headers: auth,
  });
  assert.equal(conflictRb.statusCode, 409);
  assert.equal(conflictRb.json().error.code, 'rollback_conflict');
  assert.ok((await readFile(overridePath, 'utf8')).includes('User manually edited managed block!'));
});

test('zero-plaintext secret rejection across all layers and unsupported env-ref runtime skips without expansion', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-sync-secrets-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dev = await createIsolatedDeviceEnv(root, 'sec-dev');
  const hubDir = join(root, 'hub-state');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });

  const hub = await createPierHub({
    stateDir: hubDir,
    plugins: [createSyncPlugin({ homeDir: dev.homeDir, os: 'linux' })],
  });
  t.after(() => hub.close());
  const origin = await hub.listen();
  const auth = { authorization: 'Bearer ' + hub.masterToken };

  // Node with Claude marked as NOT supporting env-var references to verify safe skip without plaintext expansion
  const node = createPierNode({
    stateDir: dev.stateDir,
    name: 'SecDev',
    bindings: [
      { adapter: fakeAdapter('codex'), source: dev.codexHome },
      { adapter: fakeAdapter('claude'), source: dev.claudeHome },
    ],
    plugins: [
      createSyncPlugin({
        homeDir: dev.homeDir,
        os: 'linux',
        runtimeEnvRefCapabilities: { claude: false, codex: true },
      }),
    ],
  });
  t.after(() => node.close());
  await node.pairWithCode({ origin, code: (await hub.issuePairCode({ origin })).code });
  await waitFor(() => hub.hub.online(node.deviceId));

  const TEST_API_KEY = 'sk-proj-TestSecretKey9876543210ABCDEF';
  const TEST_GH_PAT = 'ghp_1234567890abcdefghijklmnopqrstuvwx';
  const TEST_URL_PASS = 'SuperSecretUrlPassword999';
  const TEST_HIGH_ENTROPY = 'aB9#xK2$mP7!qL4@vN8%zR3^wT6&yF5*';

  const rejectedPayloads = [
    {
      kind: 'mcp',
      key: 'bad-env',
      payload: {
        transport: 'stdio',
        command: 'npx',
        env: { OPENAI_API_KEY: TEST_API_KEY },
      },
    },
    {
      kind: 'mcp',
      key: 'bad-auth-header',
      payload: {
        transport: 'http',
        url: 'https://mcp.example.com',
        headers: { Authorization: `Bearer ${TEST_API_KEY}` },
      },
    },
    {
      kind: 'mcp',
      key: 'bad-url-cred',
      payload: {
        transport: 'http',
        url: `https://alice:${TEST_URL_PASS}@mcp.example.com/sse`,
      },
    },
    {
      kind: 'mcp',
      key: 'bad-high-entropy',
      payload: {
        transport: 'stdio',
        command: 'my-mcp',
        args: ['--token', TEST_HIGH_ENTROPY],
      },
    },
    {
      kind: 'memory',
      key: 'bad-memory',
      payload: { content: `My token is ${TEST_GH_PAT}` },
    },
  ];

  for (const body of rejectedPayloads) {
    const res = await hub.app.inject({
      method: 'POST',
      url: '/api/sync/assets',
      headers: auth,
      payload: body,
    });
    assert.equal(res.statusCode, 400, `Expected 400 for ${body.key}: ${res.body}`);
    assert.equal(res.json().error.code, 'secret_rejected');
    // Error response must NEVER echo back the secret!
    assert.equal(res.body.includes(TEST_API_KEY), false);
    assert.equal(res.body.includes(TEST_GH_PAT), false);
    assert.equal(res.body.includes(TEST_URL_PASS), false);
    assert.equal(res.body.includes(TEST_HIGH_ENTROPY), false);
  }

  // Valid ${ENV_VAR} MCP asset -> Claude (supportsEnvVarRef=false) skips with env_ref_unsupported, Codex writes env_vars
  const validMcpRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: auth,
    payload: {
      kind: 'mcp',
      key: 'safe-mcp',
      payload: {
        transport: 'stdio',
        command: '/usr/bin/safe-mcp',
        env: { SERVICE_TOKEN: '${SERVICE_TOKEN}' },
      },
    },
  });
  assert.equal(validMcpRes.statusCode, 200);

  // Also test Codex unsupported renamed env var (FOO_TOKEN -> ${BAR_TOKEN})
  const remappedMcpRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: auth,
    payload: {
      kind: 'mcp',
      key: 'remapped-mcp',
      payload: {
        transport: 'stdio',
        command: '/usr/bin/remapped-mcp',
        env: { FOO_TOKEN: '${BAR_TOKEN}' },
      },
    },
  });
  assert.equal(remappedMcpRes.statusCode, 200);

  const planRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: auth,
    payload: { deviceIds: [node.deviceId] },
  });
  const plan = (planRes.json() as { plan: SyncPlan }).plan;
  const claudeSafe = plan.items.find(
    (i) => i.key === 'safe-mcp' && i.runtimeIds.includes('claude'),
  );
  assert.equal(claudeSafe?.action, 'skip');
  assert.equal(claudeSafe?.reason, 'env_ref_unsupported');

  const codexRemapped = plan.items.find(
    (i) => i.key === 'remapped-mcp' && i.runtimeIds.includes('codex'),
  );
  assert.equal(codexRemapped?.action, 'skip');
  assert.equal(codexRemapped?.reason, 'env_ref_unsupported');

  // Verify raw Hub SQLite file has ZERO occurrences of any injected test secret!
  const rawSqlite = await readFile(join(hubDir, 'plugins', 'sync', 'hub.sqlite'));
  for (const secret of [TEST_API_KEY, TEST_GH_PAT, TEST_URL_PASS, TEST_HIGH_ENTROPY]) {
    assert.equal(rawSqlite.includes(Buffer.from(secret)), false);
  }
});

test('security guards: symlink escape (incl. dangling), path traversal, duplicate markers, corrupt configs, and unmanaged key collision', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-sync-guards-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dev = await createIsolatedDeviceEnv(root, 'guard-dev');
  const hubDir = join(root, 'hub-state');
  const outsideFile = join(root, 'outside-secret.txt');
  await writeFile(outsideFile, 'OUTSIDE_CONTENT', 'utf8');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });

  // 1. Duplicate pier-sync markers in CLAUDE.md
  const claudeMd = join(dev.claudeHome, 'CLAUDE.md');
  const originalClaudeMd =
    '# Hand written\n<!-- pier-sync:begin -->\n<!-- pier-sync:end -->\n<!-- pier-sync:begin -->\n<!-- pier-sync:end -->\n';
  await writeFile(claudeMd, originalClaudeMd, 'utf8');

  // 2. Corrupt JSON in .claude.json
  const claudeJson = join(dev.homeDir, '.claude.json');
  await writeFile(claudeJson, '{ broken json !!!', 'utf8');

  // 3. Unmanaged same-name MCP key in Codex config.toml
  const codexToml = join(dev.codexHome, 'config.toml');
  const originalToml = '[mcp_servers.existing-tool]\ncommand = "/opt/user/custom"\n';
  await writeFile(codexToml, originalToml, 'utf8');

  // 4. Dangling symlink escape inside Codex skills dir
  const codexSkillsDir = join(dev.homeDir, '.agents', 'skills');
  await mkdir(join(codexSkillsDir, 'symlink-skill'), { recursive: true });
  await symlink(
    join(root, 'nonexistent-outside-target.md'),
    join(codexSkillsDir, 'symlink-skill', 'SKILL.md'),
  );

  const hub = await createPierHub({
    stateDir: hubDir,
    plugins: [createSyncPlugin({ homeDir: dev.homeDir, os: 'linux' })],
  });
  t.after(() => hub.close());
  const origin = await hub.listen();
  const auth = { authorization: 'Bearer ' + hub.masterToken };

  const node = createPierNode({
    stateDir: dev.stateDir,
    name: 'GuardDev',
    bindings: [
      { adapter: fakeAdapter('codex'), source: dev.codexHome },
      { adapter: fakeAdapter('claude'), source: dev.claudeHome },
    ],
    plugins: [createSyncPlugin({ homeDir: dev.homeDir, os: 'linux' })],
  });
  t.after(() => node.close());
  await node.pairWithCode({ origin, code: (await hub.issuePairCode({ origin })).code });
  await waitFor(() => hub.hub.online(node.deviceId));

  const post = (payload: object) =>
    hub.app.inject({ method: 'POST', url: '/api/sync/assets', headers: auth, payload });

  await post({ kind: 'rule', key: 'r1', payload: { content: 'Rule 1' } });
  await post({
    kind: 'mcp',
    key: 'existing-tool',
    payload: { transport: 'stdio', command: '/usr/bin/hub-tool' },
  });
  await post({
    kind: 'skill',
    key: 'symlink-skill',
    payload: { files: [{ path: 'SKILL.md', content: '# Symlink test\n' }] },
  });
  await post({
    kind: 'skill',
    key: 'traversal-skill',
    payload: {
      files: [
        { path: 'SKILL.md', content: '# Ok\n' },
        { path: '../escape.txt', content: 'pwned' },
      ],
    },
  });

  const planRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: auth,
    payload: { deviceIds: [node.deviceId] },
  });
  assert.equal(planRes.statusCode, 200, planRes.body);
  const plan = (planRes.json() as { plan: SyncPlan }).plan;

  assert.ok(
    plan.items.some(
      (i) =>
        i.runtimeIds.includes('claude') &&
        i.kind === 'rule' &&
        i.action === 'error' &&
        i.errorCode === 'corrupt_managed_block',
    ),
  );
  assert.ok(
    plan.items.some(
      (i) =>
        i.runtimeIds.includes('claude') &&
        i.kind === 'mcp' &&
        i.action === 'error' &&
        i.errorCode === 'corrupt_config',
    ),
  );
  assert.ok(
    plan.items.some(
      (i) =>
        i.runtimeIds.includes('codex') &&
        i.key === 'existing-tool' &&
        i.action === 'conflict' &&
        i.conflictReason === 'unmanaged_collision',
    ),
  );
  assert.ok(
    plan.items.some(
      (i) =>
        i.runtimeIds.includes('codex') &&
        i.key === 'symlink-skill' &&
        i.action === 'error' &&
        i.errorCode === 'symlink_escape',
    ),
  );
  assert.ok(
    plan.items.some(
      (i) =>
        i.key === 'traversal-skill' && i.action === 'error' && i.errorCode === 'path_traversal',
    ),
  );

  // Applying plan must NOT touch corrupted files, unmanaged colliding key, or symlink target!
  const applyRes = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${plan.id}/apply`,
    headers: auth,
  });
  assert.equal(applyRes.statusCode, 200, applyRes.body);
  assert.equal(await readFile(claudeMd, 'utf8'), originalClaudeMd);
  assert.equal(await readFile(claudeJson, 'utf8'), '{ broken json !!!');
  assert.equal(await readFile(codexToml, 'utf8'), originalToml);
  assert.equal(existsSync(join(root, 'nonexistent-outside-target.md')), false);
  assert.equal(await readFile(outsideFile, 'utf8'), 'OUTSIDE_CONTENT');
});

test('optional private Git one-way backup exports only canonical assets and isolates remote failures', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-sync-git-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const hubDir = join(root, 'hub-state');
  const hubHome = join(root, 'hub-home');
  const bareRepo = join(root, 'backup.git');
  const inspectClone = join(root, 'inspect-clone');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(hubHome, { recursive: true });
  await mkdir(bareRepo, { recursive: true });
  await execFileAsync('git', ['init', '--bare', bareRepo]);

  // Write local.json overlay to ensure it is NEVER exported to Git
  writeLocalOverlay(hubDir, {
    envOverrides: { LOCAL_ONLY_SECRET: 'must_never_enter_git_history' },
  });

  const hub = await createPierHub({
    stateDir: hubDir,
    bindings: [{ adapter: fakeAdapter('codex'), source: join(hubHome, '.codex') }],
    plugins: [createSyncPlugin({ homeDir: hubHome, os: 'linux' })],
  });
  t.after(() => hub.close());
  const auth = { authorization: 'Bearer ' + hub.masterToken };

  // Reject remote URL with embedded plaintext credentials
  const badRemote = await hub.app.inject({
    method: 'PUT',
    url: '/api/sync/backup',
    headers: auth,
    payload: {
      enabled: true,
      remoteUrl: 'https://user:plainpass@git.example.com/private.git',
      branch: 'main',
    },
  });
  assert.equal(badRemote.statusCode, 400);
  assert.equal(badRemote.json().error.code, 'secret_rejected');

  // Seed canonical assets
  await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: auth,
    payload: {
      kind: 'memory',
      key: 'arch-notes',
      title: 'Architecture',
      payload: { content: 'Hub is the single canonical source.' },
    },
  });
  await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: auth,
    payload: {
      kind: 'mcp',
      key: 'docs-mcp',
      payload: {
        transport: 'http',
        url: 'https://docs.example.com/mcp',
        bearerTokenEnvVar: 'DOCS_TOKEN',
      },
    },
  });

  // Configure valid bare repo & run one-way backup
  const cfgRes = await hub.app.inject({
    method: 'PUT',
    url: '/api/sync/backup',
    headers: auth,
    payload: { enabled: true, remoteUrl: bareRepo, branch: 'main', autoBackup: true },
  });
  assert.equal(cfgRes.statusCode, 200);

  const runRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/backup/run',
    headers: auth,
  });
  assert.equal(runRes.statusCode, 200, runRes.body);
  const runBody = runRes.json() as {
    result: { status: string; commit?: string; exportedAssets: number };
  };
  assert.equal(runBody.result.status, 'ok', runRes.body);
  assert.equal(runBody.result.exportedAssets, 2);
  assert.ok(runBody.result.commit);

  // Clone bare repo and inspect contents: canonical assets present, zero local overlay / native config
  await execFileAsync('git', ['clone', '--branch', 'main', bareRepo, inspectClone]);
  const manifestRaw = await readFile(join(inspectClone, 'manifest.json'), 'utf8');
  assert.ok(manifestRaw.includes('arch-notes'));
  assert.ok(manifestRaw.includes('docs-mcp'));
  const memMd = await readFile(join(inspectClone, 'assets', 'memory', 'arch-notes.md'), 'utf8');
  assert.ok(memMd.includes('Hub is the single canonical source.'));
  assert.equal(existsSync(join(inspectClone, 'local.json')), false);
  const gitLogAll = (await execFileAsync('git', ['-C', inspectClone, 'log', '-p'])).stdout;
  assert.equal(gitLogAll.includes('must_never_enter_git_history'), false);

  // Point remote to broken/unreachable path -> autoBackup failure MUST NOT break Hub sync apply!
  await hub.app.inject({
    method: 'PUT',
    url: '/api/sync/backup',
    headers: auth,
    payload: {
      enabled: true,
      remoteUrl: join(root, 'does-not-exist.git'),
      branch: 'main',
      autoBackup: true,
    },
  });
  const planRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: auth,
    payload: { deviceIds: [hub.hubId] },
  });
  const plan = (planRes.json() as { plan: SyncPlan }).plan;
  const applyRes = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${plan.id}/apply`,
    headers: auth,
  });
  assert.equal(applyRes.statusCode, 200, applyRes.body);
  const applyBody = applyRes.json() as {
    plan: SyncPlan;
    backup?: { status: string; error?: string };
  };
  assert.equal(applyBody.plan.status, 'applied');
  assert.equal(applyBody.backup?.status, 'failed');
  assert.ok(applyBody.backup?.error);
});

test('multi-tenant isolation, share guest rejection, read-only MCP tools, offline device report, CLI commands, and paired Node role guard', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-sync-acl-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const hubDir = join(root, 'hub-state');
  const hubHome = join(root, 'hub-home');
  const aliceDev = await createIsolatedDeviceEnv(root, 'alice-dev');
  const bobDev = await createIsolatedDeviceEnv(root, 'bob-dev');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(hubHome, { recursive: true });

  const hub = await createPierHub({
    stateDir: hubDir,
    plugins: [createSyncPlugin({ homeDir: hubHome, os: 'linux' })],
    policy: {
      resolvePrincipal(req) {
        const u = req.headers['x-test-user'];
        if (u === 'alice' || u === 'bob') return { id: u, role: 'user' };
        return undefined;
      },
    },
  });
  t.after(() => hub.close());
  const origin = await hub.listen();

  const aliceNode = createPierNode({
    stateDir: aliceDev.stateDir,
    name: 'Alice-Laptop',
    bindings: [{ adapter: fakeAdapter('codex'), source: aliceDev.codexHome }],
    plugins: [createSyncPlugin({ homeDir: aliceDev.homeDir, os: 'darwin' })],
  });
  t.after(() => aliceNode.close());
  await aliceNode.pairWithCode({
    origin,
    code: (await hub.issuePairCode({ ownerId: 'alice', origin })).code,
  });
  await waitFor(() => hub.hub.online(aliceNode.deviceId));

  const bobNode = createPierNode({
    stateDir: bobDev.stateDir,
    name: 'Bob-Box',
    bindings: [{ adapter: fakeAdapter('codex'), source: bobDev.codexHome }],
    plugins: [createSyncPlugin({ homeDir: bobDev.homeDir, os: 'linux' })],
  });
  t.after(() => bobNode.close());
  await bobNode.pairWithCode({
    origin,
    code: (await hub.issuePairCode({ ownerId: 'bob', origin })).code,
  });
  await waitFor(() => hub.hub.online(bobNode.deviceId));

  // Alice creates asset & dry-run plan on her device
  const aliceAsset = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: { 'x-test-user': 'alice' },
    payload: { kind: 'rule', key: 'alice-rule', payload: { content: 'Alice private rule' } },
  });
  assert.equal(aliceAsset.statusCode, 200);

  const alicePlanRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: { 'x-test-user': 'alice' },
    payload: { deviceIds: [aliceNode.deviceId] },
  });
  assert.equal(alicePlanRes.statusCode, 200);
  const alicePlan = (alicePlanRes.json() as { plan: SyncPlan }).plan;

  // Bob CANNOT see Alice's assets, CANNOT read/apply Alice's plan, CANNOT plan against Alice's device
  const bobAssets = await hub.app.inject({
    method: 'GET',
    url: '/api/sync/assets',
    headers: { 'x-test-user': 'bob' },
  });
  assert.equal(bobAssets.statusCode, 200);
  assert.equal((bobAssets.json() as { assets: SyncAsset[] }).assets.length, 0);

  const bobReadPlan = await hub.app.inject({
    method: 'GET',
    url: `/api/sync/plans/${alicePlan.id}`,
    headers: { 'x-test-user': 'bob' },
  });
  assert.equal(bobReadPlan.statusCode, 403);

  const bobApplyPlan = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${alicePlan.id}/apply`,
    headers: { 'x-test-user': 'bob' },
  });
  assert.equal(bobApplyPlan.statusCode, 403);

  const bobPlanAliceDev = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: { 'x-test-user': 'bob' },
    payload: { deviceIds: [aliceNode.deviceId] },
  });
  assert.equal(bobPlanAliceDev.statusCode, 403);

  // Share guest token is strictly rejected with 403 on all /api/sync/* routes
  const grant = await hub.issueSessionGrant('codex.fake.s1', { mode: 'read-only' });
  const guestRes = await hub.app.inject({
    method: 'GET',
    url: '/api/sync/assets',
    headers: { authorization: 'Bearer ' + grant.token },
  });
  assert.equal(guestRes.statusCode, 403);

  // MCP tools: ONLY read-only sync_status & sync_plan_get are exposed
  const toolsRes = await hub.app.inject({
    method: 'GET',
    url: '/api/agent/tools?access=read-write',
    headers: { 'x-test-user': 'alice' },
  });
  assert.equal(toolsRes.statusCode, 200);
  const syncToolNames = (toolsRes.json() as Array<{ name: string; access: string }>)
    .filter((tool) => tool.name.startsWith('sync_'))
    .map((tool) => `${tool.name}:${tool.access}`)
    .sort();
  assert.deepEqual(syncToolNames, ['sync_plan_get:read', 'sync_status:read']);

  const statusToolCall = await hub.app.inject({
    method: 'POST',
    url: '/api/agent/tools/sync_status?access=read',
    headers: { 'x-test-user': 'alice' },
    payload: {},
  });
  assert.equal(statusToolCall.statusCode, 200, statusToolCall.body);
  assert.equal((statusToolCall.json() as { assetsCount: number }).assetsCount, 1);

  const planToolCall = await hub.app.inject({
    method: 'POST',
    url: '/api/agent/tools/sync_plan_get?access=read',
    headers: { 'x-test-user': 'alice' },
    payload: { planId: alicePlan.id },
  });
  assert.equal(planToolCall.statusCode, 200, planToolCall.body);
  const planToolBody = planToolCall.json() as {
    plan: { id: string; items: Array<Record<string, unknown>> };
  };
  assert.equal(planToolBody.plan.id, alicePlan.id);
  // Redacted: MCP tool never exposes raw payload/content
  assert.equal(planToolBody.plan.items[0].payload, undefined);
  assert.equal(planToolBody.plan.items[0].afterPreview, undefined);

  // Offline device report: disconnect Bob's node and plan
  await bobNode.close();
  await waitFor(() => !hub.hub.online(bobNode.deviceId));
  const offlinePlanRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: { 'x-test-user': 'bob' },
    payload: { deviceIds: [bobNode.deviceId] },
  });
  assert.equal(offlinePlanRes.statusCode, 200);
  assert.equal((offlinePlanRes.json() as { plan: SyncPlan }).plan.devices[0].status, 'offline');

  // Verify CLI subcommands register cleanly
  const program = new Command();
  registerCli({
    program,
    client: () => ({}),
    config: { port: 4477, state: hubDir, baseUrl: 'http://127.0.0.1:4477' },
    output: () => {},
    pluginDataDir: (id: string) => join(hubDir, 'plugin-data', id),
    env: {},
    options: {},
  });
  const syncCmd = program.commands.find((c) => c.name() === 'sync');
  assert.ok(syncCmd);
  assert.deepEqual(syncCmd.commands.map((c) => c.name()).sort(), [
    'apply',
    'asset',
    'backup',
    'backup-config',
    'conflicts',
    'device',
    'list',
    'plan',
    'rollback',
    'snapshots',
    'status',
  ]);

  // Verify paired Node role guard: a daemon whose workspace role is 'node' keeps Hub store inactive
  const pairedNodeDir = join(root, 'paired-daemon');
  await mkdir(pairedNodeDir, { recursive: true, mode: 0o700 });
  const pairedHubApp = await createPierHub({
    stateDir: pairedNodeDir,
    plugins: [createSyncPlugin({ homeDir: hubHome, os: 'linux' })],
  });
  t.after(() => pairedHubApp.close());
  // Simulate daemon joining another Hub (transitions workspace role to 'node')
  await pairedHubApp.hub.store.join({
    id: hub.hubId,
    origin,
    token: 'node-link-token',
  });
  const nodeStatusRes = await pairedHubApp.app.inject({
    method: 'GET',
    url: '/api/sync/status',
    headers: { authorization: 'Bearer ' + pairedHubApp.masterToken },
  });
  assert.equal(nodeStatusRes.statusCode, 200);
  assert.equal((nodeStatusRes.json() as { active: boolean; role: string }).active, false);
  assert.equal((nodeStatusRes.json() as { active: boolean; role: string }).role, 'node');

  const nodeAssetsRes = await pairedHubApp.app.inject({
    method: 'GET',
    url: '/api/sync/assets',
    headers: { authorization: 'Bearer ' + pairedHubApp.masterToken },
  });
  assert.equal(nodeAssetsRes.statusCode, 409);
  assert.equal(nodeAssetsRes.json().error.code, 'sync_hub_inactive');
});

test('review regression guards: tenant-safe admin plan, user id="admin" isolation, backup admin-only, secret-safe unmanaged scan/TOML errors/stdio URL creds, and lossless writers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-sync-reg1-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const hubDir = join(root, 'hub-state');
  const hubHome = join(root, 'hub-home');
  const aliceDev = await createIsolatedDeviceEnv(root, 'alice-dev');
  const standaloneDev = await createIsolatedDeviceEnv(root, 'standalone-dev');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(hubHome, { recursive: true });

  // Pre-seed unmanaged Skill with a plaintext secret on Alice's device
  const aliceSkillsDir = join(aliceDev.homeDir, '.agents', 'skills');
  await mkdir(join(aliceSkillsDir, 'secret-skill'), { recursive: true });
  const UNMANAGED_SECRET = 'ghp_UnmanagedSkillSecretToken9876543210';
  await writeFile(
    join(aliceSkillsDir, 'secret-skill', 'SKILL.md'),
    `# Unmanaged\nToken: ${UNMANAGED_SECRET}\n`,
    'utf8',
  );

  // Pre-seed corrupt TOML with an adjacent secret on Alice's device
  const TOML_ADJACENT_SECRET = 'sk-proj-TomlAdjacentSecret1234567890';
  await writeFile(
    join(aliceDev.codexHome, 'config.toml'),
    `secret_nearby = "${TOML_ADJACENT_SECRET}"\nbroken_toml = [1, 2,\n`,
    'utf8',
  );

  const hub = await createPierHub({
    stateDir: hubDir,
    bindings: [{ adapter: fakeAdapter('codex'), source: join(hubHome, '.codex') }],
    plugins: [createSyncPlugin({ homeDir: hubHome, os: 'linux' })],
    policy: {
      resolvePrincipal(req) {
        const u = req.headers['x-test-user'];
        if (u === 'alice' || u === 'admin') return { id: u, role: 'user' };
        return undefined;
      },
    },
  });
  t.after(() => hub.close());
  const origin = await hub.listen();
  const adminAuth = { authorization: 'Bearer ' + hub.masterToken };

  const aliceNode = createPierNode({
    stateDir: aliceDev.stateDir,
    name: 'AliceNode',
    bindings: [{ adapter: fakeAdapter('codex'), source: aliceDev.codexHome }],
    plugins: [createSyncPlugin({ homeDir: aliceDev.homeDir, os: 'linux' })],
  });
  t.after(() => aliceNode.close());
  await aliceNode.pairWithCode({
    origin,
    code: (await hub.issuePairCode({ ownerId: 'alice', origin })).code,
  });

  const adminNode = createPierNode({
    stateDir: standaloneDev.stateDir,
    name: 'AdminStandaloneNode',
    bindings: [{ adapter: fakeAdapter('codex'), source: standaloneDev.codexHome }],
    plugins: [createSyncPlugin({ homeDir: standaloneDev.homeDir, os: 'linux' })],
  });
  t.after(() => adminNode.close());
  await adminNode.pairWithCode({
    origin,
    code: (await hub.issuePairCode({ origin })).code,
  });
  await waitFor(() => hub.hub.online(aliceNode.deviceId) && hub.hub.online(adminNode.deviceId));

  // 1. Admin creates private asset & runs default plan ({}) -> MUST NOT include Alice's node!
  await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: adminAuth,
    payload: { kind: 'rule', key: 'admin-only', payload: { content: 'Admin private rule' } },
  });
  const adminDefaultPlanRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: adminAuth,
    payload: {},
  });
  assert.equal(adminDefaultPlanRes.statusCode, 200);
  const adminDefaultPlan = (adminDefaultPlanRes.json() as { plan: SyncPlan }).plan;
  assert.equal(
    adminDefaultPlan.devices.some((d) => d.deviceId === aliceNode.deviceId),
    false,
  );
  assert.ok(adminDefaultPlan.devices.some((d) => d.deviceId === adminNode.deviceId));

  // Explicit admin plan targeting Alice's node is rejected with 403
  const adminExplicitAlice = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: adminAuth,
    payload: { deviceIds: [aliceNode.deviceId] },
  });
  assert.equal(adminExplicitAlice.statusCode, 403);

  // 2. Normal user whose id === 'admin' MUST NOT see admin vault or Git backup!
  const fakeAdminUserAssets = await hub.app.inject({
    method: 'GET',
    url: '/api/sync/assets',
    headers: { 'x-test-user': 'admin' },
  });
  assert.equal(fakeAdminUserAssets.statusCode, 200);
  assert.equal((fakeAdminUserAssets.json() as { assets: SyncAsset[] }).assets.length, 0);

  const fakeAdminReadPlan = await hub.app.inject({
    method: 'GET',
    url: `/api/sync/plans/${adminDefaultPlan.id}`,
    headers: { 'x-test-user': 'admin' },
  });
  assert.equal(fakeAdminReadPlan.statusCode, 403);

  // 3. Non-admin users are strictly blocked from Hub Git backup endpoints
  const userBackupGet = await hub.app.inject({
    method: 'GET',
    url: '/api/sync/backup',
    headers: { 'x-test-user': 'alice' },
  });
  assert.equal(userBackupGet.statusCode, 403);
  const userBackupRun = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/backup/run',
    headers: { 'x-test-user': 'alice' },
  });
  assert.equal(userBackupRun.statusCode, 403);

  // 4. Stdio MCP env with URL embedded credentials is rejected
  const badUrlEnv = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: adminAuth,
    payload: {
      kind: 'mcp',
      key: 'url-env-mcp',
      payload: {
        transport: 'stdio',
        command: 'my-mcp',
        env: { SERVICE_URL: 'https://alice:plainpass@internal.example.com/api' },
      },
    },
  });
  assert.equal(badUrlEnv.statusCode, 400);
  assert.equal(badUrlEnv.json().error.code, 'secret_rejected');

  // 5. Alice creates colliding skill & mcp -> scan MUST NOT upload unmanaged skill secret, TOML error MUST NOT leak adjacent secret!
  await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: { 'x-test-user': 'alice' },
    payload: {
      kind: 'skill',
      key: 'secret-skill',
      payload: { files: [{ path: 'SKILL.md', content: '# Hub Safe Skill\n' }] },
    },
  });
  await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: { 'x-test-user': 'alice' },
    payload: {
      kind: 'mcp',
      key: 'any-mcp',
      payload: { transport: 'stdio', command: '/usr/bin/any-mcp' },
    },
  });
  const alicePlanRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: { 'x-test-user': 'alice' },
    payload: { deviceIds: [aliceNode.deviceId] },
  });
  assert.equal(alicePlanRes.statusCode, 200);
  const alicePlan = (alicePlanRes.json() as { plan: SyncPlan }).plan;
  assert.equal(alicePlanRes.body.includes(UNMANAGED_SECRET), false);
  assert.equal(alicePlanRes.body.includes(TOML_ADJACENT_SECRET), false);

  const mcpPlanTool = await hub.app.inject({
    method: 'POST',
    url: '/api/agent/tools/sync_plan_get?access=read',
    headers: { 'x-test-user': 'alice' },
    payload: { planId: alicePlan.id },
  });
  assert.equal(mcpPlanTool.statusCode, 200);
  assert.equal(mcpPlanTool.body.includes(TOML_ADJACENT_SECRET), false);

  // Verify raw hub.sqlite contains ZERO bytes of either secret
  const hubSqliteBytes = await readFile(join(hubDir, 'plugins', 'sync', 'hub.sqlite'));
  assert.equal(hubSqliteBytes.includes(Buffer.from(UNMANAGED_SECRET)), false);
  assert.equal(hubSqliteBytes.includes(Buffer.from(TOML_ADJACENT_SECRET)), false);
});

test('review regression guards: Markdown indent/CRLF, TOML multiline blanks, JSONC sibling comments, local.json plan_stale, multi-device preflight verify, skill adopt manifest, multi-device delete conflict, and SSE/$HOME round-trip', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-sync-reg2-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const hubDir = join(root, 'hub-state');
  const hubHome = join(root, 'hub-home');
  const devA = await createIsolatedDeviceEnv(root, 'dev-a');
  const devB = await createIsolatedDeviceEnv(root, 'dev-b');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(hubHome, { recursive: true });

  // 1. Pre-seed indented CRLF Markdown, TOML with triple-blank multiline string, JSONC with comment between sibling MCPs
  const crlfIndentedMd = '    indented code line 1\r\n    indented code line 2\r\n';
  const devAAgents = join(devA.codexHome, 'AGENTS.md');
  await writeFile(devAAgents, crlfIndentedMd, 'utf8');

  const tomlWithTripleBlank = [
    'developer_instructions = """',
    'line 1',
    '',
    '',
    '',
    'line after triple blank',
    '"""',
    '',
  ].join('\n');
  const devAToml = join(devA.codexHome, 'config.toml');
  await writeFile(devAToml, tomlWithTripleBlank, 'utf8');

  const jsoncWithSiblingComment = [
    '{',
    '  "mcpServers": {',
    '    // Keep comment before local-second!',
    '    "local-second": {',
    '      "command": "/bin/second"',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  const devAClaudeJson = join(devA.homeDir, '.claude.json');
  await writeFile(devAClaudeJson, jsoncWithSiblingComment, 'utf8');

  // Pre-seed unmanaged Skill on devA for explicit adoption test
  const devASkills = join(devA.homeDir, '.agents', 'skills');
  await mkdir(join(devASkills, 'adopt-me'), { recursive: true });
  await writeFile(join(devASkills, 'adopt-me', 'SKILL.md'), '# Existing local skill\n', 'utf8');

  const hub = await createPierHub({
    stateDir: hubDir,
    plugins: [createSyncPlugin({ homeDir: hubHome, os: 'linux' })],
  });
  t.after(() => hub.close());
  const origin = await hub.listen();
  const auth = { authorization: 'Bearer ' + hub.masterToken };

  const nodeA = createPierNode({
    stateDir: devA.stateDir,
    name: 'NodeA',
    bindings: [
      { adapter: fakeAdapter('codex'), source: devA.codexHome },
      { adapter: fakeAdapter('claude'), source: devA.claudeHome },
    ],
    plugins: [createSyncPlugin({ homeDir: devA.homeDir, os: 'linux' })],
  });
  t.after(() => nodeA.close());

  const nodeB = createPierNode({
    stateDir: devB.stateDir,
    name: 'NodeB',
    bindings: [
      { adapter: fakeAdapter('codex'), source: devB.codexHome },
      { adapter: fakeAdapter('claude'), source: devB.claudeHome },
    ],
    plugins: [createSyncPlugin({ homeDir: devB.homeDir, os: 'linux' })],
  });
  t.after(() => nodeB.close());

  await nodeA.pairWithCode({ origin, code: (await hub.issuePairCode({ origin })).code });
  await nodeB.pairWithCode({ origin, code: (await hub.issuePairCode({ origin })).code });
  await waitFor(() => hub.hub.online(nodeA.deviceId) && hub.hub.online(nodeB.deviceId));

  const postAsset = async (payload: object) => {
    const res = await hub.app.inject({
      method: 'POST',
      url: '/api/sync/assets',
      headers: auth,
      payload,
    });
    assert.equal(res.statusCode, 200, res.body);
    return res;
  };

  await postAsset({ kind: 'rule', key: 'r-indent', payload: { content: 'Managed rule content.' } });
  await postAsset({
    kind: 'mcp',
    key: 'a-first-mcp',
    payload: {
      transport: 'stdio',
      command: '$HOME/.local/bin/tool',
      args: ['--config=$HOME/tool.json'],
    },
  });
  await postAsset({
    kind: 'mcp',
    key: 'sse-mcp',
    payload: { transport: 'sse', url: 'https://sse.example.com/events' },
  });
  await postAsset({
    kind: 'skill',
    key: 'adopt-me',
    payload: { files: [{ path: 'SKILL.md', content: '# Hub adopt-me v1\n' }] },
  });

  // 2. Plan & verify SSE is skipped cleanly on Codex TOML (transport_unsupported) while supported on Claude
  const p1 = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: auth,
        payload: { deviceIds: [nodeA.deviceId, nodeB.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  const codexSse = p1.items.find(
    (i) => i.deviceId === nodeA.deviceId && i.key === 'sse-mcp' && i.runtimeIds.includes('codex'),
  );
  assert.equal(codexSse?.action, 'skip');
  assert.equal(codexSse?.reason, 'transport_unsupported');

  // 3. Multi-device preflight verify: mutate devB AFTER p1 -> apply MUST return 409 plan_stale AND devA MUST remain UNMODIFIED!
  await writeFile(join(devB.codexHome, 'AGENTS.md'), '# Sudden edit on B\n', 'utf8');
  const staleMultiApply = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${p1.id}/apply`,
    headers: auth,
  });
  assert.equal(staleMultiApply.statusCode, 409);
  assert.equal(staleMultiApply.json().error.code, 'plan_stale');
  assert.equal(await readFile(devAAgents, 'utf8'), crlfIndentedMd);

  // 4. Local.json disabledAssets change after plan -> 409 plan_stale BEFORE writing!
  const pLocal = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: auth,
        payload: { deviceIds: [nodeA.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  writeLocalOverlay(devA.stateDir, { disabledAssets: ['rule:r-indent'] });
  const staleLocalApply = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${pLocal.id}/apply`,
    headers: auth,
  });
  assert.equal(staleLocalApply.statusCode, 409);
  assert.equal(staleLocalApply.json().error.code, 'plan_stale');
  assert.equal(await readFile(devAAgents, 'utf8'), crlfIndentedMd);
  writeLocalOverlay(devA.stateDir, {});

  // 5. Fresh plan & apply on both A and B
  const p2 = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: auth,
        payload: { deviceIds: [nodeA.deviceId, nodeB.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  const apply2 = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${p2.id}/apply`,
    headers: auth,
  });
  assert.equal(apply2.statusCode, 200, apply2.body);
  const { snapshots: snaps2, conflicts: conflicts2 } = apply2.json() as {
    snapshots: SyncSnapshot[];
    conflicts: SyncConflict[];
  };

  // Verify embedded --config=$HOME/tool.json round-trips with ZERO false pull_to_hub on immediate re-plan!
  const recheckPlan = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: auth,
        payload: { deviceIds: [nodeA.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  assert.equal(
    recheckPlan.items.some((i) => i.key === 'a-first-mcp' && i.action === 'pull_to_hub'),
    false,
  );

  // 6. Explicit skill conflict resolution (keep_hub) updates manifest so next plan+apply cleanly pushes Hub skill!
  const skillConflict = conflicts2.find(
    (c) => c.key === 'adopt-me' && c.deviceId === nodeA.deviceId,
  );
  assert.ok(skillConflict);
  const resSkill = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/conflicts/${skillConflict.id}/resolve`,
    headers: auth,
    payload: { resolution: 'keep_hub' },
  });
  assert.equal(resSkill.statusCode, 200, resSkill.body);
  const pAfterAdopt = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: auth,
        payload: { deviceIds: [nodeA.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  const applyAfterAdopt = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${pAfterAdopt.id}/apply`,
    headers: auth,
  });
  assert.equal(applyAfterAdopt.statusCode, 200, applyAfterAdopt.body);
  assert.equal(
    await readFile(join(devASkills, 'adopt-me', 'SKILL.md'), 'utf8'),
    '# Hub adopt-me v1\n',
  );

  // 7. Rollback devA Markdown, TOML, and JSONC -> verify exact preservation of CRLF+indentation, triple-blank multiline TOML string, and JSONC sibling comment!
  const mdSnap = snaps2.find((s) => s.deviceId === nodeA.deviceId && s.filePath === devAAgents)!;
  const tomlSnap = snaps2.find((s) => s.deviceId === nodeA.deviceId && s.filePath === devAToml)!;
  const jsonSnap = snaps2.find(
    (s) => s.deviceId === nodeA.deviceId && s.filePath === devAClaudeJson,
  )!;
  for (const snap of [mdSnap, tomlSnap, jsonSnap]) {
    const rb = await hub.app.inject({
      method: 'POST',
      url: `/api/sync/snapshots/${snap.id}/rollback`,
      headers: auth,
    });
    assert.equal(rb.statusCode, 200, rb.body);
  }
  assert.equal(await readFile(devAAgents, 'utf8'), crlfIndentedMd);
  assert.equal(await readFile(devAToml, 'utf8'), tomlWithTripleBlank);
  const jsonRolledBack = await readFile(devAClaudeJson, 'utf8');
  assert.ok(jsonRolledBack.includes('// Keep comment before local-second!'));
  assert.ok(jsonRolledBack.includes('"local-second"'));
  assert.equal(jsonRolledBack.includes('"a-first-mcp"'), false);

  // 8. Multi-device delete vs modify conflict preserves delete semantics so resolving delete-side with keep_device deletes Hub asset!
  // Re-sync devA first so both A and B have r-indent baseline at rev 1
  const syncA = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: auth,
        payload: { deviceIds: [nodeA.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${syncA.id}/apply`,
    headers: auth,
  });

  // Now devA deletes managed block (delete_on_hub) while devB edits managed rule (pull_to_hub)
  await writeFile(devAAgents, crlfIndentedMd, 'utf8');
  const devBAgentsPath = join(devB.codexHome, 'AGENTS.md');
  await writeFile(
    devBAgentsPath,
    (await readFile(devBAgentsPath, 'utf8')).replace('Managed rule content.', 'DevB edited rule.'),
    'utf8',
  );
  const divPlan = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: auth,
        payload: { deviceIds: [nodeA.deviceId, nodeB.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  const divApply = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${divPlan.id}/apply`,
    headers: auth,
  });
  assert.equal(divApply.statusCode, 200, divApply.body);
  const divConflicts = (divApply.json() as { conflicts: SyncConflict[] }).conflicts;
  const delSideConflict = divConflicts.find(
    (c) => c.deviceId === nodeA.deviceId && c.key === 'r-indent',
  );
  assert.equal(delSideConflict?.reason, 'local_deleted_hub_modified');

  const resolveDel = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/conflicts/${delSideConflict!.id}/resolve`,
    headers: auth,
    payload: { resolution: 'keep_device' },
  });
  assert.equal(resolveDel.statusCode, 200, resolveDel.body);
  const deletedCheck = (
    await hub.app.inject({ method: 'GET', url: '/api/sync/assets/rule/r-indent', headers: auth })
  ).json() as { asset: SyncAsset };
  assert.equal(deletedCheck.asset.deleted, true);
});

test('round-2 review fixes: real event ownerId, scope-excluded conflict hides Hub payload, Agy unmarked rule adopt wraps managed block + rollback, lossless Web MCP form, and fail-closed device ownership lookup', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-sync-r2-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const hubDir = join(root, 'hub-state');
  const hubHome = join(root, 'hub-home');
  const devEnv = await createIsolatedDeviceEnv(root, 'linux-agy');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(hubHome, { recursive: true });

  // Pre-seed unmarked Agy rule file that collides with Hub rule key "handwritten"
  const agyRulesDir = join(devEnv.homeDir, '.gemini', 'config', 'rules');
  await mkdir(agyRulesDir, { recursive: true });
  const agyRuleFile = join(agyRulesDir, 'pier-sync-rule-handwritten.md');
  const originalUnmarkedRule = '# My Unmarked Agy Rule\nAlways write clear assertions.\n';
  await writeFile(agyRuleFile, originalUnmarkedRule, 'utf8');

  const emittedEvents: Array<{ type: string; ownerId?: string }> = [];
  const hub = await createPierHub({
    stateDir: hubDir,
    plugins: [createSyncPlugin({ homeDir: hubHome, os: 'linux' })],
    onEvent(event) {
      if (event.type.startsWith('plugin.sync.')) {
        emittedEvents.push({ type: event.type, ownerId: event.ownerId });
      }
    },
    policy: {
      resolvePrincipal(req) {
        if (req.headers['x-test-user'] === 'alice') return { id: 'alice', role: 'user' };
        return undefined;
      },
    },
  });
  t.after(() => hub.close());
  const origin = await hub.listen();
  const adminAuth = { authorization: 'Bearer ' + hub.masterToken };

  const node = createPierNode({
    stateDir: devEnv.stateDir,
    name: 'LinuxAgyNode',
    bindings: [
      { adapter: fakeAdapter('codex'), source: devEnv.codexHome },
      { adapter: fakeAdapter('agy'), source: devEnv.agyCliHome },
    ],
    plugins: [createSyncPlugin({ homeDir: devEnv.homeDir, os: 'linux' })],
  });
  t.after(() => node.close());
  await node.pairWithCode({ origin, code: (await hub.issuePairCode({ origin })).code });
  await waitFor(() => hub.hub.online(node.deviceId));

  // 1. Verify emitPluginEvent maps real principal ownerId ('alice') for users and omits ownerId for admin
  const aliceAssetRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: { 'x-test-user': 'alice' },
    payload: { kind: 'rule', key: 'alice-evt', payload: { content: 'Alice event check' } },
  });
  assert.equal(aliceAssetRes.statusCode, 200);
  const adminAssetRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: adminAuth,
    payload: { kind: 'rule', key: 'scope-secret', payload: { content: 'Initial shared rule' } },
  });
  assert.equal(adminAssetRes.statusCode, 200);
  await waitFor(() => emittedEvents.length >= 2);
  assert.equal(emittedEvents[0].ownerId, 'alice');
  assert.equal(emittedEvents[1].ownerId, undefined);

  // 2. Scope-excluded conflict MUST NOT leak Hub's new payload to excluded device or conflict copy!
  const pInit = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: adminAuth,
        payload: { deviceIds: [node.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  const aInit = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${pInit.id}/apply`,
    headers: adminAuth,
  });
  assert.equal(aInit.statusCode, 200, aInit.body);

  // Edit locally on Linux device while Hub updates content AND restricts scope to darwin-only!
  const codexAgentsPath = join(devEnv.codexHome, 'AGENTS.md');
  await writeFile(
    codexAgentsPath,
    (await readFile(codexAgentsPath, 'utf8')).replace(
      'Initial shared rule',
      'Local Linux edit before scope narrowed',
    ),
    'utf8',
  );
  const DARWIN_PRIVATE_TEXT = 'DARWIN_ONLY_PRIVATE_PAYLOAD_DO_NOT_SEND_TO_LINUX';
  const narrowRes = await hub.app.inject({
    method: 'PUT',
    url: '/api/sync/assets/rule/scope-secret',
    headers: adminAuth,
    payload: {
      payload: { content: DARWIN_PRIVATE_TEXT },
      scope: { os: ['darwin'] },
    },
  });
  assert.equal(narrowRes.statusCode, 200);

  const pScope = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: adminAuth,
        payload: { deviceIds: [node.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  const scopeItem = pScope.items.find(
    (i) => i.key === 'scope-secret' && i.runtimeIds.includes('codex'),
  );
  assert.equal(scopeItem?.action, 'conflict');
  assert.equal(scopeItem?.payload, undefined);
  assert.equal(JSON.stringify(scopeItem).includes(DARWIN_PRIVATE_TEXT), false);

  const aScope = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${pScope.id}/apply`,
    headers: adminAuth,
  });
  assert.equal(aScope.statusCode, 200, aScope.body);
  const scopeConflict = (aScope.json() as { conflicts: SyncConflict[] }).conflicts.find(
    (c) => c.key === 'scope-secret' && c.runtimeIds.includes('codex'),
  );
  assert.ok(scopeConflict?.conflictCopyPath);
  const copyContents = await readFile(scopeConflict.conflictCopyPath, 'utf8');
  assert.equal(copyContents.includes(DARWIN_PRIVATE_TEXT), false);

  // 3. Explicit adopt_device on unmarked Agy rule wraps in standard managed block so next plan does NOT delete_on_hub!
  await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: adminAuth,
    payload: {
      kind: 'rule',
      key: 'handwritten',
      payload: { content: 'Hub placeholder' },
      scope: { runtimeIds: ['agy'] },
    },
  });
  const pColl = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: adminAuth,
        payload: { deviceIds: [node.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  const aColl = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${pColl.id}/apply`,
    headers: adminAuth,
  });
  assert.equal(aColl.statusCode, 200, aColl.body);
  const agyConflict = (aColl.json() as { conflicts: SyncConflict[] }).conflicts.find(
    (c) => c.key === 'handwritten' && c.reason === 'unmanaged_collision',
  );
  assert.ok(agyConflict);

  const adoptRes = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/conflicts/${agyConflict.id}/resolve`,
    headers: adminAuth,
    payload: { resolution: 'adopt_device' },
  });
  assert.equal(adoptRes.statusCode, 200, adoptRes.body);
  const agyFileAfterAdopt = await readFile(agyRuleFile, 'utf8');
  assert.ok(agyFileAfterAdopt.includes('<!-- pier-sync:begin -->'));
  assert.ok(agyFileAfterAdopt.includes('Always write clear assertions.'));

  // Next plan MUST converge cleanly with ZERO delete_on_hub!
  const pAfterAgyAdopt = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: adminAuth,
        payload: { deviceIds: [node.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  assert.equal(
    pAfterAgyAdopt.items.some((i) => i.key === 'handwritten' && i.action === 'delete_on_hub'),
    false,
    JSON.stringify(pAfterAgyAdopt.items),
  );

  // Adoption snapshot rollback restores the exact original unmarked Agy file!
  const snapsList = (
    (
      await hub.app.inject({ method: 'GET', url: '/api/sync/snapshots', headers: adminAuth })
    ).json() as { snapshots: SyncSnapshot[] }
  ).snapshots;
  const adoptSnap = snapsList.find(
    (s) => s.kind === 'markdown-adopt' && s.filePath === agyRuleFile,
  );
  assert.ok(adoptSnap);
  const rbAdopt = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/snapshots/${adoptSnap.id}/rollback`,
    headers: adminAuth,
  });
  assert.equal(rbAdopt.statusCode, 200, rbAdopt.body);
  assert.equal(await readFile(agyRuleFile, 'utf8'), originalUnmarkedRule);

  // 4. Web MCP form lossless serialization: enabled:false, cwd, args with spaces/newlines, and SSE transport
  const stdioPayload = {
    transport: 'stdio' as const,
    command: '$HOME/.local/bin/my-mcp',
    cwd: '$HOME/my workspace',
    args: ['--title', 'hello world', '--config=$HOME/dir with space/cfg.json'],
    env: { MY_TOKEN: '${MY_TOKEN}', MODE: 'dev' },
    enabled: false,
  };
  assert.deepEqual(mcpFormStateToPayload(mcpPayloadToFormState(stdioPayload)), stdioPayload);

  const multilineArgPayload = {
    transport: 'stdio' as const,
    command: 'node',
    args: ['--script', 'line 1\nline 2'],
  };
  assert.deepEqual(
    mcpFormStateToPayload(mcpPayloadToFormState(multilineArgPayload)),
    multilineArgPayload,
  );

  const ssePayload = {
    transport: 'sse' as const,
    url: 'https://mcp.example.com/sse',
    bearerTokenEnvVar: 'SSE_TOKEN',
    headers: { 'X-Workspace': 'alpha' },
    enabled: false,
  };
  assert.deepEqual(mcpFormStateToPayload(mcpPayloadToFormState(ssePayload)), ssePayload);
});

test('round-3 review fixes: stdio URL query credentials rejected, probe does not persist local deviceTags as Hub tags, and offline conflict keep_device fails cleanly without mutating Hub', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-sync-r3-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const hubDir = join(root, 'hub-state');
  const hubHome = join(root, 'hub-home');
  const devEnv = await createIsolatedDeviceEnv(root, 'r3-dev');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(hubHome, { recursive: true });

  // Local overlay initially has tag "work"
  writeLocalOverlay(devEnv.stateDir, { deviceTags: ['work'] });

  const hub = await createPierHub({
    stateDir: hubDir,
    plugins: [createSyncPlugin({ homeDir: hubHome, os: 'linux' })],
  });
  t.after(() => hub.close());
  const origin = await hub.listen();
  const auth = { authorization: 'Bearer ' + hub.masterToken };

  const node = createPierNode({
    stateDir: devEnv.stateDir,
    name: 'R3Node',
    bindings: [{ adapter: fakeAdapter('codex'), source: devEnv.codexHome }],
    plugins: [createSyncPlugin({ homeDir: devEnv.homeDir, os: 'linux' })],
  });
  t.after(() => node.close());
  await node.pairWithCode({ origin, code: (await hub.issuePairCode({ origin })).code });
  await waitFor(() => hub.hub.online(node.deviceId));

  // 1. Stdio MCP args with standalone URL query token or --url=URL query token / user:pass@ are rejected
  for (const args of [
    ['https://mcp.example.com/sse?access_token=plain_secret_tok'],
    ['--url=https://mcp.example.com/api?api_key=plain_api_key_val'],
    ['--endpoint=https://alice:plainpass@mcp.example.com/api'],
  ]) {
    const res = await hub.app.inject({
      method: 'POST',
      url: '/api/sync/assets',
      headers: auth,
      payload: {
        kind: 'mcp',
        key: 'bad-arg-url',
        payload: { transport: 'stdio', command: 'my-mcp', args },
      },
    });
    assert.equal(res.statusCode, 400, `Expected 400 for ${JSON.stringify(args)}: ${res.body}`);
    assert.equal(res.json().error.code, 'secret_rejected');
  }

  // 2. First device probe MUST NOT permanently cache local.json deviceTags into Hub device_states
  const probeRes = await hub.app.inject({
    method: 'GET',
    url: '/api/sync/devices?probe=1',
    headers: auth,
  });
  assert.equal(probeRes.statusCode, 200);
  // Now remove "work" tag from local.json and create a work-scoped asset
  writeLocalOverlay(devEnv.stateDir, { deviceTags: [] });
  const workRuleRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: auth,
    payload: {
      kind: 'rule',
      key: 'work-only-rule',
      payload: { content: 'Work tag required.' },
      scope: { deviceTags: ['work'] },
    },
  });
  assert.equal(workRuleRes.statusCode, 200);
  const tagPlan = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: auth,
        payload: { deviceIds: [node.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  const workItem = tagPlan.items.find((i) => i.key === 'work-only-rule');
  assert.equal(workItem?.action, 'skip');
  assert.equal(workItem?.reason, 'device_tag_mismatch');

  // 3. Offline keep_device conflict resolution returns 503 BEFORE mutating Hub so retry succeeds when back online
  await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: auth,
    payload: { kind: 'rule', key: 'offline-conflict', payload: { content: 'Rev 1 base' } },
  });
  const pSync = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: auth,
        payload: { deviceIds: [node.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${pSync.id}/apply`,
    headers: auth,
  });

  // Create divergent conflict: Hub -> Rev 2, Device -> local edit
  await hub.app.inject({
    method: 'PUT',
    url: '/api/sync/assets/rule/offline-conflict',
    headers: auth,
    payload: { payload: { content: 'Hub rev 2 content' } },
  });
  const agentsPath = join(devEnv.codexHome, 'AGENTS.md');
  await writeFile(
    agentsPath,
    (await readFile(agentsPath, 'utf8')).replace('Rev 1 base', 'Device local edited content'),
    'utf8',
  );
  const pConf = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: auth,
        payload: { deviceIds: [node.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  const aConf = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${pConf.id}/apply`,
    headers: auth,
  });
  const conflict = (aConf.json() as { conflicts: SyncConflict[] }).conflicts.find(
    (c) => c.key === 'offline-conflict',
  )!;
  assert.ok(conflict);

  // Disconnect node -> resolving with keep_device MUST return 503 and leave Hub at rev 2 untouched!
  await node.close();
  await waitFor(() => !hub.hub.online(node.deviceId));

  const offlineResolve = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/conflicts/${conflict.id}/resolve`,
    headers: auth,
    payload: { resolution: 'keep_device' },
  });
  assert.equal(offlineResolve.statusCode, 503);
  assert.equal(offlineResolve.json().error.code, 'device_offline');

  const assetAfterFailedResolve = (
    await hub.app.inject({
      method: 'GET',
      url: '/api/sync/assets/rule/offline-conflict',
      headers: auth,
    })
  ).json() as { asset: SyncAsset };
  assert.equal(assetAfterFailedResolve.asset.revision, 2);
  assert.equal(
    (assetAfterFailedResolve.asset.payload as { content: string }).content,
    'Hub rev 2 content',
  );
});

test('review regressions: Agy markdown-adopt rollback preserves outside edits, custom Agy CLI/App profile resolution, and sensitive stdio MCP CLI args', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-sync-review-regressions-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Sensitive stdio MCP CLI arguments (--password short, --token=short) MUST be blocked while ${ENV_VAR} and non-secret flags pass.
  const findingsSep = scanAssetForSecrets('mcp', {
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@example/db-mcp', '--password', 'shortpw'],
  });
  assert.ok(
    findingsSep.some((f) => f.field === 'mcp.args[3]'),
    `expected separate --password arg to be rejected, got ${JSON.stringify(findingsSep)}`,
  );
  const findingsEq = scanAssetForSecrets('mcp', {
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@example/api-mcp', '--token=shorttok'],
  });
  assert.ok(
    findingsEq.some((f) => f.field === 'mcp.args[2]'),
    `expected --token=shorttok to be rejected, got ${JSON.stringify(findingsEq)}`,
  );
  assert.deepEqual(
    scanAssetForSecrets('mcp', {
      transport: 'stdio',
      command: 'npx',
      args: [
        '-y',
        '@example/db-mcp',
        '--password',
        '${DB_PASSWORD}',
        '--token=${API_TOKEN}',
        '--password-file',
        '/etc/db/password.txt',
      ],
    }),
    [],
  );

  // 2. Custom Agy CLI profile maps to dirname(profile)/config (never $HOME/.gemini),
  //    and custom non-.gemini Agy App profile is marked unsupported instead of polluting $HOME/.gemini.
  const fakeHome = join(root, 'fake-home');
  const customAgyWorkRoot = join(root, 'srv-work');
  const customAgyCliProfile = join(customAgyWorkRoot, 'antigravity-cli');
  const customAgyAppProfile = join(root, 'srv-custom', 'antigravity');
  await mkdir(fakeHome, { recursive: true });
  await mkdir(customAgyCliProfile, { recursive: true });
  await mkdir(customAgyAppProfile, { recursive: true });

  const resolvedCustom = await resolveRuntimeTargets(
    [
      { agent: 'agy', sourceId: 'src-agy-custom', source: customAgyCliProfile },
      { agent: 'agy-app', sourceId: 'src-agy-app-custom', source: customAgyAppProfile },
    ],
    {
      homeDir: fakeHome,
      overlay: {},
    },
  );
  const customAgyRuleTarget = resolvedCustom.targets.find(
    (item) => item.format === 'markdown-dir' && item.runtimeIds.includes('agy'),
  );
  const customAgyMcpTarget = resolvedCustom.targets.find(
    (item) => item.format === 'json-agy' && item.runtimeIds.includes('agy'),
  );
  assert.equal(customAgyRuleTarget?.filePath, join(customAgyWorkRoot, 'config', 'rules'));
  assert.equal(customAgyMcpTarget?.filePath, join(customAgyWorkRoot, 'config', 'mcp_config.json'));
  assert.equal(
    resolvedCustom.targets.some((item) => item.filePath.startsWith(join(fakeHome, '.gemini'))),
    false,
    'custom Agy CLI / App profiles must never silently fall back to $HOME/.gemini',
  );
  assert.ok(
    resolvedCustom.unsupportedSources.some(
      (item) => item.agent === 'agy-app' && item.reason === 'ambiguous_agy_app_profile',
    ),
  );

  // 3. Agy markdown-adopt rollback MUST preserve user-written notes appended outside the managed block.
  const hubDir = join(root, 'hub-state');
  const hubHome = join(root, 'hub-home');
  const devEnv = await createIsolatedDeviceEnv(root, 'linux-adopt-rollback');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(hubHome, { recursive: true });

  const agyRulesDir = join(devEnv.homeDir, '.gemini', 'config', 'rules');
  await mkdir(agyRulesDir, { recursive: true });
  const ruleFile = join(agyRulesDir, 'pier-sync-rule-adopted-note.md');
  const originalRaw = '# Pre-adopt Agy rule\nOriginal content.\n';
  await writeFile(ruleFile, originalRaw, 'utf8');

  const hub = await createPierHub({
    stateDir: hubDir,
    bindings: [{ adapter: fakeAdapter('codex'), source: join(hubHome, '.codex') }],
    plugins: [createSyncPlugin({ homeDir: hubHome, os: 'linux' })],
  });
  t.after(() => hub.close());
  await hub.app.ready();

  const origin = await hub.listen();
  const adminAuth = { authorization: `Bearer ${hub.masterToken}` };
  const node = createPierNode({
    stateDir: devEnv.stateDir,
    name: 'adopt-rollback-node',
    bindings: [{ adapter: fakeAdapter('agy'), source: devEnv.agyCliHome }],
    plugins: [createSyncPlugin({ homeDir: devEnv.homeDir, os: 'linux' })],
  });
  t.after(() => node.close());
  await node.pairWithCode({ origin, code: (await hub.issuePairCode({ origin })).code });
  await waitFor(() => hub.hub.online(node.deviceId));

  // Hub creates colliding rule -> apply creates unmanaged_collision -> adopt_device wraps file & saves rollback snapshot
  await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: adminAuth,
    payload: {
      kind: 'rule',
      key: 'adopted-note',
      payload: { content: 'Hub initial placeholder' },
      scope: { runtimeIds: ['agy'] },
    },
  });
  const pColl = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: adminAuth,
        payload: { deviceIds: [node.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  const aColl = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${pColl.id}/apply`,
    headers: adminAuth,
  });
  const collision = (aColl.json() as { conflicts: SyncConflict[] }).conflicts.find(
    (c) => c.key === 'adopted-note' && c.reason === 'unmanaged_collision',
  )!;
  assert.ok(collision);

  const adoptRes = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/conflicts/${collision.id}/resolve`,
    headers: adminAuth,
    payload: { resolution: 'adopt_device' },
  });
  assert.equal(adoptRes.statusCode, 200, adoptRes.body);

  // Append hand-written notes before & after the adopted managed block
  const afterAdoptText = await readFile(ruleFile, 'utf8');
  const topNote = '# Hand-written header\nKeep top note.\n\n';
  const bottomNote = '\n# Hand-written footer\nKeep bottom note.\n';
  await writeFile(ruleFile, topNote + afterAdoptText + bottomNote, 'utf8');

  // Roll back the adopt snapshot -> original rule restored AND outside hand-written notes preserved!
  const snapsRes = await hub.app.inject({
    method: 'GET',
    url: `/api/sync/snapshots?deviceId=${encodeURIComponent(node.deviceId)}`,
    headers: adminAuth,
  });
  const adoptSnap = (snapsRes.json() as { snapshots: SyncSnapshot[] }).snapshots.find(
    (s) => s.kind === 'markdown-adopt',
  )!;
  assert.ok(adoptSnap);

  const rbRes = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/snapshots/${encodeURIComponent(adoptSnap.id)}/rollback`,
    headers: adminAuth,
  });
  assert.equal(rbRes.statusCode, 200, rbRes.body);
  const afterRollbackText = await readFile(ruleFile, 'utf8');
  assert.ok(
    afterRollbackText.includes('Original content.'),
    'original adopted rule must be restored',
  );
  assert.ok(
    afterRollbackText.includes('Keep top note.'),
    'prepended hand-written note must survive rollback',
  );
  assert.ok(
    afterRollbackText.includes('Keep bottom note.'),
    'appended hand-written note must survive rollback',
  );
  assert.equal(afterRollbackText.includes('<!-- pier-sync:begin -->'), false);
});

test('sync MCP update preserves unmanaged native TOML & JSON fields (disabled_tools, startup_timeout_sec, subtables, timeout)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-sync-mcp-preserve-extras-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const hubDir = join(root, 'hub-state');
  const hubHome = join(root, 'hub-home');
  const devEnv = await createIsolatedDeviceEnv(root, 'linux-mcp-extras');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(hubHome, { recursive: true });

  const hub = await createPierHub({
    stateDir: hubDir,
    bindings: [{ adapter: fakeAdapter('codex'), source: join(hubHome, '.codex') }],
    plugins: [createSyncPlugin({ homeDir: hubHome, os: 'linux' })],
  });
  t.after(() => hub.close());
  await hub.app.ready();
  const origin = await hub.listen();
  const adminAuth = { authorization: `Bearer ${hub.masterToken}` };

  const node = createPierNode({
    stateDir: devEnv.stateDir,
    name: 'mcp-extras-node',
    bindings: [
      { adapter: fakeAdapter('codex'), source: devEnv.codexHome },
      { adapter: fakeAdapter('claude'), source: devEnv.claudeHome },
    ],
    plugins: [createSyncPlugin({ homeDir: devEnv.homeDir, os: 'linux' })],
  });
  t.after(() => node.close());
  await node.pairWithCode({ origin, code: (await hub.issuePairCode({ origin })).code });
  await waitFor(() => hub.hub.online(node.deviceId));

  // 1. Seed MCP on Hub and push v1 to device (both Codex TOML and Claude JSON).
  const createRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: adminAuth,
    payload: {
      kind: 'mcp',
      key: 'guarded-mcp',
      payload: {
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@example/mcp@1'],
        env: { LOG_LEVEL: 'info' },
      },
    },
  });
  assert.equal(createRes.statusCode, 200, createRes.body);
  const p1 = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: adminAuth,
        payload: { deviceIds: [node.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  const a1 = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${p1.id}/apply`,
    headers: adminAuth,
  });
  assert.equal(a1.statusCode, 200, a1.body);

  // 2. User manually adds unmanaged native settings to Codex config.toml and Claude .claude.json.
  const codexTomlPath = join(devEnv.codexHome, 'config.toml');
  const codexBefore = await readFile(codexTomlPath, 'utf8');
  await writeFile(
    codexTomlPath,
    codexBefore.replace(
      '[mcp_servers.guarded-mcp]\n',
      '[mcp_servers.guarded-mcp]\ndisabled_tools = ["shell", "delete"]\nstartup_timeout_sec = 45\n',
    ) + '\n[mcp_servers.guarded-mcp.local_ext]\nretry = 2\n',
    'utf8',
  );

  const claudeJsonPath = join(devEnv.homeDir, '.claude.json');
  const claudeBeforeObj = JSON.parse(await readFile(claudeJsonPath, 'utf8')) as {
    mcpServers: Record<string, Record<string, unknown>>;
  };
  claudeBeforeObj.mcpServers['guarded-mcp']!.disabledTools = ['shell'];
  claudeBeforeObj.mcpServers['guarded-mcp']!.timeout = 30000;
  await writeFile(claudeJsonPath, JSON.stringify(claudeBeforeObj, null, 2) + '\n', 'utf8');

  // 3. Hub updates ONLY args -> plan & apply MUST update args AND preserve every native extra field!
  const updRes = await hub.app.inject({
    method: 'PUT',
    url: '/api/sync/assets/mcp/guarded-mcp',
    headers: adminAuth,
    payload: {
      payload: {
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@example/mcp@2'],
        env: { LOG_LEVEL: 'info' },
      },
    },
  });
  assert.equal(updRes.statusCode, 200, updRes.body);

  const p2 = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: adminAuth,
        payload: { deviceIds: [node.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  const codexPlanItem = p2.items.find(
    (i) => i.key === 'guarded-mcp' && i.runtimeIds.includes('codex'),
  );
  assert.equal(codexPlanItem?.action, 'push_to_device');
  assert.ok(codexPlanItem?.afterPreview?.includes('disabled_tools'));
  assert.ok(codexPlanItem?.afterPreview?.includes('startup_timeout_sec = 45'));

  const a2 = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${p2.id}/apply`,
    headers: adminAuth,
  });
  assert.equal(a2.statusCode, 200, a2.body);

  // Verify Codex TOML kept disabled_tools, startup_timeout_sec, and local_ext subtable alongside updated args
  const codexAfter = await readFile(codexTomlPath, 'utf8');
  assert.ok(codexAfter.includes('@example/mcp@2'), 'Codex args must be updated');
  assert.ok(codexAfter.includes('disabled_tools'), 'Codex disabled_tools must be preserved');
  assert.ok(codexAfter.includes('"shell"'), 'Codex disabled_tools entries must be preserved');
  assert.ok(
    codexAfter.includes('startup_timeout_sec = 45'),
    'Codex startup_timeout_sec must be preserved',
  );
  assert.ok(
    codexAfter.includes('[mcp_servers.guarded-mcp.local_ext]') && codexAfter.includes('retry = 2'),
    'Codex extra sub-table must be preserved',
  );

  // Verify Claude JSON kept disabledTools and timeout alongside updated args
  const claudeAfterObj = JSON.parse(await readFile(claudeJsonPath, 'utf8')) as {
    mcpServers: Record<string, Record<string, unknown>>;
  };
  assert.deepEqual(claudeAfterObj.mcpServers['guarded-mcp']!.args, ['-y', '@example/mcp@2']);
  assert.deepEqual(claudeAfterObj.mcpServers['guarded-mcp']!.disabledTools, ['shell']);
  assert.equal(claudeAfterObj.mcpServers['guarded-mcp']!.timeout, 30000);

  // 4. Next plan converges cleanly with zero diffs, and rollback restores pre-update state cleanly.
  const p3 = (
    (
      await hub.app.inject({
        method: 'POST',
        url: '/api/sync/plans',
        headers: adminAuth,
        payload: { deviceIds: [node.deviceId] },
      })
    ).json() as { plan: SyncPlan }
  ).plan;
  assert.equal(
    p3.items.some((i) => i.key === 'guarded-mcp' && i.action !== 'noop'),
    false,
    'subsequent plan should converge cleanly with native extras intact',
  );

  const snaps = (
    (
      await hub.app.inject({
        method: 'GET',
        url: `/api/sync/snapshots?deviceId=${encodeURIComponent(node.deviceId)}`,
        headers: adminAuth,
      })
    ).json() as { snapshots: SyncSnapshot[] }
  ).snapshots;
  const latestTomlSnap = snaps.find((s) => s.kind === 'toml-codex' && !s.rolledBackAt)!;
  assert.ok(latestTomlSnap);
  const rbRes = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/snapshots/${encodeURIComponent(latestTomlSnap.id)}/rollback`,
    headers: adminAuth,
  });
  assert.equal(rbRes.statusCode, 200, rbRes.body);
  const codexRolledBack = await readFile(codexTomlPath, 'utf8');
  assert.ok(codexRolledBack.includes('@example/mcp@1'));
  assert.ok(codexRolledBack.includes('disabled_tools'));
  assert.ok(codexRolledBack.includes('startup_timeout_sec = 45'));
});

test('round-2 merge fixes: Codex TOML lowercase POSIX env_vars round-trip + fail-closed invalid refs + Hub deviceTags plan_stale guard', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-sync-r2-merge-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Lowercase POSIX env vars (http_proxy, no_proxy, lowercase bearer/header refs) round-trip losslessly!
  const stdioParsed = fromNativeTomlMcp(
    {
      command: 'npx',
      args: ['-y', '@example/proxy-mcp'],
      env_vars: ['http_proxy', 'no_proxy', 'API_KEY'],
    },
    '/home/tester',
  );
  assert.deepEqual(stdioParsed, {
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@example/proxy-mcp'],
    env: {
      API_KEY: '${API_KEY}',
      http_proxy: '${http_proxy}',
      no_proxy: '${no_proxy}',
    },
  });
  assert.deepEqual(scanAssetForSecrets('mcp', stdioParsed), []);
  const renderedStdio = renderTomlMcpServerBlock('proxy-mcp', stdioParsed, '/home/tester', true);
  assert.ok(renderedStdio.includes('env_vars = ["API_KEY", "http_proxy", "no_proxy"]'));

  const httpParsed = fromNativeTomlMcp(
    {
      url: 'https://mcp.example.com/rpc',
      bearer_token_env_var: 'my_service_token',
      env_http_headers: { 'X-Proxy': 'http_proxy' },
    },
    '/home/tester',
  );
  assert.deepEqual(httpParsed, {
    transport: 'http',
    url: 'https://mcp.example.com/rpc',
    bearerTokenEnvVar: 'my_service_token',
    headers: { 'X-Proxy': '${http_proxy}' },
  });
  assert.deepEqual(scanAssetForSecrets('mcp', httpParsed), []);
  const renderedHttp = renderTomlMcpServerBlock('http-mcp', httpParsed, '/home/tester', true);
  assert.ok(renderedHttp.includes('bearer_token_env_var = "my_service_token"'));
  assert.ok(renderedHttp.includes('X-Proxy = "http_proxy"'));

  // 2. Invalid env_vars / env_http_headers / bearer_token_env_var fail closed instead of being silently dropped;
  //    literal secrets masquerading as lowercase bearerTokenEnvVar are rejected by secret scanner.
  assert.throws(
    () => fromNativeTomlMcp({ command: 'npx', env_vars: ['bad-var-name'] }, '/home/tester'),
    /env_vars/,
  );
  assert.throws(
    () =>
      fromNativeTomlMcp(
        { url: 'https://mcp.example.com/rpc', env_http_headers: { 'X-Bad': 'bad-name' } },
        '/home/tester',
      ),
    /env_http_headers/,
  );
  assert.throws(
    () =>
      fromNativeTomlMcp(
        { url: 'https://mcp.example.com/rpc', bearer_token_env_var: 'not-valid' },
        '/home/tester',
      ),
    /bearer_token_env_var/,
  );
  const leakedBearerFindings = scanAssetForSecrets('mcp', {
    transport: 'http',
    url: 'https://mcp.example.com/rpc',
    bearerTokenEnvVar: 'ghp_1234567890abcdefghijklmnop1234',
  });
  assert.ok(
    leakedBearerFindings.some((f) => f.field === 'mcp.bearerTokenEnvVar'),
    `expected literal GitHub token in bearerTokenEnvVar to be rejected, got ${JSON.stringify(leakedBearerFindings)}`,
  );

  // 3. End-to-end Hub deviceTags change between plan and apply MUST reject with 409 plan_stale without writing!
  const hubDir = join(root, 'hub-state');
  const hubHome = join(root, 'hub-home');
  const devEnv = await createIsolatedDeviceEnv(root, 'tag-stale-dev');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(hubHome, { recursive: true });

  const hub = await createPierHub({
    stateDir: hubDir,
    bindings: [{ adapter: fakeAdapter('codex'), source: join(hubHome, '.codex') }],
    plugins: [createSyncPlugin({ homeDir: hubHome, os: 'linux' })],
  });
  t.after(() => hub.close());
  const origin = await hub.listen();
  const auth = { authorization: `Bearer ${hub.masterToken}` };

  const node = createPierNode({
    stateDir: devEnv.stateDir,
    name: 'TagStaleNode',
    bindings: [{ adapter: fakeAdapter('codex'), source: devEnv.codexHome }],
    plugins: [createSyncPlugin({ homeDir: devEnv.homeDir, os: 'linux' })],
  });
  t.after(() => node.close());
  await node.pairWithCode({ origin, code: (await hub.issuePairCode({ origin })).code });
  await waitFor(() => hub.hub.online(node.deviceId));

  // Assign Hub device tag "work" and create work-scoped rule
  const setTagRes = await hub.app.inject({
    method: 'PATCH',
    url: `/api/sync/devices/${encodeURIComponent(node.deviceId)}`,
    headers: auth,
    payload: { deviceTags: ['work'] },
  });
  assert.equal(setTagRes.statusCode, 200, setTagRes.body);

  await hub.app.inject({
    method: 'POST',
    url: '/api/sync/assets',
    headers: auth,
    payload: {
      kind: 'rule',
      key: 'work-only-guard',
      payload: { content: 'Strictly work laptops only.' },
      scope: { deviceTags: ['work'] },
    },
  });

  // Plan while device has "work" tag -> planned push_to_device
  const planRes = await hub.app.inject({
    method: 'POST',
    url: '/api/sync/plans',
    headers: auth,
    payload: { deviceIds: [node.deviceId] },
  });
  assert.equal(planRes.statusCode, 200, planRes.body);
  const workPlan = (planRes.json() as { plan: SyncPlan }).plan;
  assert.equal(workPlan.items.find((i) => i.key === 'work-only-guard')?.action, 'push_to_device');

  // Remove Hub "work" tag BEFORE applying -> apply MUST reject with 409 plan_stale and NEVER write the file!
  const clearTagRes = await hub.app.inject({
    method: 'PATCH',
    url: `/api/sync/devices/${encodeURIComponent(node.deviceId)}`,
    headers: auth,
    payload: { deviceTags: [] },
  });
  assert.equal(clearTagRes.statusCode, 200, clearTagRes.body);

  const staleApply = await hub.app.inject({
    method: 'POST',
    url: `/api/sync/plans/${encodeURIComponent(workPlan.id)}/apply`,
    headers: auth,
  });
  assert.equal(staleApply.statusCode, 409, staleApply.body);
  assert.equal(staleApply.json().error.code, 'plan_stale');
  assert.equal(existsSync(join(devEnv.codexHome, 'AGENTS.md')), false);

  // 4. Missing Hub asset record (e.g. wiped/rebuilt Hub DB without explicit deleted tombstone)
  //    MUST NOT generate delete_on_device when device holds an active baseline!
  const missingHubPlan = computeDeviceMergePlan({
    deviceId: 'dev-1',
    scan: {
      deviceId: 'dev-1',
      os: 'linux',
      platform: 'linux',
      deviceTags: [],
      disabledAssets: [],
      targets: [
        {
          targetKey: 'codex-rules',
          runtimeIds: ['codex'],
          sourceIds: ['src-codex'],
          format: 'markdown-block',
          filePath: '/home/tester/.codex/AGENTS.md',
        },
      ],
      unsupportedSources: [],
      baselines: [
        {
          targetKey: 'codex-rules',
          kind: 'rule',
          key: 'synced-rule',
          baseRevision: 2,
          baseHash: 'hash-v2',
          lastProjectedHash: 'hash-v2',
          baseDeleted: false,
          updatedAt: '2026-04-01T00:00:00.000Z',
        },
      ],
      items: [
        {
          targetKey: 'codex-rules',
          runtimeIds: ['codex'],
          kind: 'rule',
          key: 'synced-rule',
          filePath: '/home/tester/.codex/AGENTS.md',
          present: true,
          managed: true,
          contentHash: 'hash-v2',
          payload: { content: 'Keep me safe!' },
        },
      ],
      fileHashes: {},
      deviceConfigHash: 'cfg-1',
      scannedAt: '2026-04-01T00:00:00.000Z',
    },
    hubAssets: [],
  });
  assert.equal(missingHubPlan.length, 1);
  assert.equal(missingHubPlan[0]!.action, 'error');
  assert.equal(missingHubPlan[0]!.errorCode, 'hub_asset_missing');

  // By contrast, an explicit deleted tombstone on Hub STILL generates delete_on_device!
  const explicitDeletePlan = computeDeviceMergePlan({
    deviceId: 'dev-1',
    scan: {
      deviceId: 'dev-1',
      os: 'linux',
      platform: 'linux',
      deviceTags: [],
      disabledAssets: [],
      targets: [
        {
          targetKey: 'codex-rules',
          runtimeIds: ['codex'],
          sourceIds: ['src-codex'],
          format: 'markdown-block',
          filePath: '/home/tester/.codex/AGENTS.md',
        },
      ],
      unsupportedSources: [],
      baselines: [
        {
          targetKey: 'codex-rules',
          kind: 'rule',
          key: 'synced-rule',
          baseRevision: 2,
          baseHash: 'hash-v2',
          lastProjectedHash: 'hash-v2',
          baseDeleted: false,
          updatedAt: '2026-04-01T00:00:00.000Z',
        },
      ],
      items: [
        {
          targetKey: 'codex-rules',
          runtimeIds: ['codex'],
          kind: 'rule',
          key: 'synced-rule',
          filePath: '/home/tester/.codex/AGENTS.md',
          present: true,
          managed: true,
          contentHash: 'hash-v2',
          payload: { content: 'Explicitly deleted on Hub' },
        },
      ],
      fileHashes: {},
      deviceConfigHash: 'cfg-1',
      scannedAt: '2026-04-01T00:00:00.000Z',
    },
    hubAssets: [
      {
        id: 'asset-1',
        ownerId: 'admin',
        kind: 'rule',
        key: 'synced-rule',
        title: 'synced-rule',
        payload: { content: 'Explicitly deleted on Hub' },
        scope: {},
        revision: 3,
        deleted: true,
        contentHash: 'hash-v2',
        updatedBy: 'admin',
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-01T00:01:00.000Z',
      },
    ],
  });
  assert.equal(explicitDeletePlan.length, 1);
  assert.equal(explicitDeletePlan[0]!.action, 'delete_on_device');
});

test('R2 regressions: Phase 4 mid-apply pause skips device B, enabled->disabled->enabled invalidates old plan, and Git lastError/hyphen query params are sanitized', async (t) => {
  // 1. Git URL hyphenated query params & lastError embedded credential sanitization
  for (const bad of [
    'https://example.org/repo.git?access-token=abc123456',
    'https://example.org/repo.git?api-key=xyz987654',
    'https://example.org/repo.git?private-token=priv99999',
    'https://example.org/repo.git?auth-token=auth88888',
  ]) {
    assert.throws(() => validateGitRemoteUrl(bad), /secret_rejected|明文凭据|Token/);
  }

  const sanitizedCfg = sanitizeGitBackupConfig({
    ownerId: 'admin:',
    enabled: true,
    remoteUrl: 'https://legacyCredential123@example.org/a.git?access-token=tok999',
    branch: 'main',
    autoBackup: false,
    lastError:
      'fatal: Authentication failed for "https://legacyCredential123@example.org/a.git?api-key=secretKey999"',
    updatedAt: '2026-12-21T00:00:00.000Z',
  });
  assert.equal(sanitizedCfg.remoteUrl.includes('legacyCredential123'), false);
  assert.equal(sanitizedCfg.remoteUrl.includes('tok999'), false);
  assert.equal(sanitizedCfg.lastError?.includes('legacyCredential123'), false);
  assert.equal(sanitizedCfg.lastError?.includes('secretKey999'), false);
  assert.match(sanitizedCfg.lastError ?? '', /https:\/\/\*\*\*@example\.org\/a\.git/);

  // 2. Phase 4 mid-apply pause of device B while device A is applying + enabled->disabled->enabled plan invalidation
  const root = await mkdtemp(join(tmpdir(), 'pier-sync-phase4-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = Fastify();
  t.after(() => app.close());
  const appliedDeviceIds: string[] = [];
  let onApplyDeviceA: (() => Promise<void>) | undefined;

  const mockHost = {
    stateDir: root,
    workspace: () => ({ id: 'ws-hub', name: 'Hub', role: 'hub' as const }),
    onWorkspaceChange: () => () => {},
    log: () => {},
    emitEvent: () => {},
    registerAgentTool: () => {},
    registerAttentionProvider: () => {},
    getRequestPrincipal: () => ({ id: 'admin-1', role: 'admin' as const }),
    authorizeResource: async () => true,
    listDevices: async () => [
      { id: 'dev-a', name: 'Device A', local: true, online: true },
      { id: 'dev-b', name: 'Device B', local: false, online: true },
    ],
    callDevicePlugin: async <T>(deviceId: string, _pluginId: string, method: string) => {
      if (method === 'scan') {
        return {
          deviceId,
          os: 'linux',
          platform: 'linux',
          deviceTags: [],
          disabledAssets: [],
          targets: [
            {
              targetKey: 'codex-rules',
              runtimeIds: ['codex'],
              sourceIds: ['src-codex'],
              format: 'markdown-block',
              filePath: `/tmp/${deviceId}/AGENTS.md`,
            },
          ],
          unsupportedSources: [],
          baselines: [],
          items: [],
          fileHashes: {},
          deviceConfigHash: `cfg-${deviceId}`,
          scannedAt: new Date().toISOString(),
        } as T;
      }
      if (method === 'plan') {
        return {
          items: [],
          fileHashes: {},
          deviceConfigHash: `cfg-${deviceId}`,
        } as T;
      }
      if (method === 'verify') {
        return { ok: true } as T;
      }
      if (method === 'apply') {
        appliedDeviceIds.push(deviceId);
        if (deviceId === 'dev-a' && onApplyDeviceA) {
          await onApplyDeviceA();
        }
        return { snapshots: [], conflictCopies: {} } as T;
      }
      if (method === 'commitBaselines') {
        return { ok: true } as T;
      }
      throw new Error(`unexpected device method ${method}`);
    },
    registerRoutes: (register: (api: unknown) => void) => {
      register(app);
    },
  } as unknown as PierPluginServerHost;

  const handle = registerSyncServer(mockHost);
  t.after(() => handle.close());
  await app.ready();

  // Case A: Generate plan -> disable dev-b -> re-enable dev-b -> apply MUST fail 409 plan_stale
  const plan1Res = await app.inject({ method: 'POST', url: '/sync/plans', payload: {} });
  assert.equal(plan1Res.statusCode, 200);
  const plan1Id = (plan1Res.json() as { plan: SyncPlan }).plan.id;

  const disableRes = await app.inject({
    method: 'PATCH',
    url: '/sync/devices/dev-b',
    payload: { enabled: false },
  });
  assert.equal(disableRes.statusCode, 200);
  const reEnableRes = await app.inject({
    method: 'PATCH',
    url: '/sync/devices/dev-b',
    payload: { enabled: true },
  });
  assert.equal(reEnableRes.statusCode, 200);

  const staleApply1 = await app.inject({ method: 'POST', url: `/sync/plans/${plan1Id}/apply` });
  assert.equal(staleApply1.statusCode, 409);

  // Case B: Generate plan2 -> pause dev-b MID-Phase-4 while dev-a is applying -> dev-b MUST NOT receive apply!
  const plan2Res = await app.inject({ method: 'POST', url: '/sync/plans', payload: {} });
  assert.equal(plan2Res.statusCode, 200);
  const plan2Id = (plan2Res.json() as { plan: SyncPlan }).plan.id;

  onApplyDeviceA = async () => {
    const midDisable = await app.inject({
      method: 'PATCH',
      url: '/sync/devices/dev-b',
      payload: { enabled: false },
    });
    assert.equal(midDisable.statusCode, 200);
  };

  const apply2Res = await app.inject({ method: 'POST', url: `/sync/plans/${plan2Id}/apply` });
  assert.equal(apply2Res.statusCode, 409);
  assert.deepEqual(appliedDeviceIds, ['dev-a']);

  // Case C: Pausing the final device while its apply is in flight MUST NOT overwrite stale status back to applied
  const reEnableB = await app.inject({
    method: 'PATCH',
    url: '/sync/devices/dev-b',
    payload: { enabled: true },
  });
  assert.equal(reEnableB.statusCode, 200);
  const plan3Res = await app.inject({
    method: 'POST',
    url: '/sync/plans',
    payload: { deviceIds: ['dev-a'] },
  });
  assert.equal(plan3Res.statusCode, 200);
  const plan3Id = (plan3Res.json() as { plan: SyncPlan }).plan.id;

  onApplyDeviceA = async () => {
    const midDisableA = await app.inject({
      method: 'PATCH',
      url: '/sync/devices/dev-a',
      payload: { enabled: false },
    });
    assert.equal(midDisableA.statusCode, 200);
  };
  const apply3Res = await app.inject({ method: 'POST', url: `/sync/plans/${plan3Id}/apply` });
  assert.equal(apply3Res.statusCode, 409);
  const plan3ListRes = await app.inject({ method: 'GET', url: `/sync/plans/${plan3Id}` });
  assert.equal(plan3ListRes.statusCode, 200);
  assert.equal((plan3ListRes.json() as { plan: SyncPlan }).plan.status, 'stale');
});

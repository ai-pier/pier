import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { briefingPlugin } from '../plugins/briefing/src/index.ts';
import { cronPlugin } from '../plugins/cron/src/index.ts';
import { filesPlugin } from '../plugins/files/src/index.ts';
import { gitPlugin } from '../plugins/git/src/index.ts';
import { notifyPlugin } from '../plugins/notify/src/index.ts';
import { previewPlugin } from '../plugins/preview/src/index.ts';
import { screenPlugin } from '../plugins/screen/src/index.ts';
import { syncPlugin } from '../plugins/sync/src/index.ts';
import { terminalPlugin } from '../plugins/terminal/src/index.ts';
import { usagePlugin } from '../plugins/usage/src/index.ts';

const commanderRequire = createRequire(new URL('../plugins/usage/package.json', import.meta.url));
type CommanderLike = {
  name(): string;
  commands: readonly CommanderLike[];
};
const { Command } = commanderRequire('commander') as {
  Command: new () => CommanderLike;
};

const OFFICIAL_PLUGINS: ReadonlyArray<{ id: string; plugin: PierPlugin }> = [
  { id: 'usage', plugin: usagePlugin },
  { id: 'cron', plugin: cronPlugin },
  { id: 'sync', plugin: syncPlugin },
  { id: 'terminal', plugin: terminalPlugin },
  { id: 'preview', plugin: previewPlugin },
  { id: 'notify', plugin: notifyPlugin },
  { id: 'files', plugin: filesPlugin },
  { id: 'git', plugin: gitPlugin },
  { id: 'screen', plugin: screenPlugin },
  { id: 'briefing', plugin: briefingPlugin },
];

interface RouteCliMapping {
  pluginId: string;
  commandPath: readonly string[];
}

/**
 * Every HTTP route registered by the 9 official plugins must be mapped either here
 * (and verified against the live Commander command tree) or in BROWSER_OR_STREAM_ONLY_ROUTES.
 */
const ROUTE_TO_CLI_COMMAND_MAP: Readonly<Record<string, RouteCliMapping>> = {
  // usage
  'GET /plugins/usage/summary': { pluginId: 'usage', commandPath: ['usage', 'summary'] },
  'GET /plugins/usage/breakdown': { pluginId: 'usage', commandPath: ['usage', 'breakdown'] },
  'GET /plugins/usage/timeseries': { pluginId: 'usage', commandPath: ['usage', 'timeseries'] },
  'GET /plugins/usage/observability': {
    pluginId: 'usage',
    commandPath: ['usage', 'observability'],
  },
  'GET /plugins/usage/sessions': { pluginId: 'usage', commandPath: ['usage', 'sessions'] },
  'GET /plugins/usage/sessions/:sessionId': {
    pluginId: 'usage',
    commandPath: ['usage', 'session'],
  },
  'GET /plugins/usage/channels': { pluginId: 'usage', commandPath: ['usage', 'channels'] },
  'GET /plugins/usage/devices': { pluginId: 'usage', commandPath: ['usage', 'devices'] },
  'GET /plugins/usage/export': { pluginId: 'usage', commandPath: ['usage', 'export'] },
  'POST /plugins/usage/rescan': { pluginId: 'usage', commandPath: ['usage', 'rescan'] },
  'GET /plugins/usage/quota': { pluginId: 'usage', commandPath: ['usage', 'quota'] },
  'POST /plugins/usage/quota/refresh': { pluginId: 'usage', commandPath: ['usage', 'quota'] },
  'GET /plugins/usage/sessions/:sessionId/quota': {
    pluginId: 'usage',
    commandPath: ['usage', 'quota'],
  },
  'POST /plugins/usage/sessions/:sessionId/quota/refresh': {
    pluginId: 'usage',
    commandPath: ['usage', 'quota'],
  },

  // cron
  'GET /plugins/cron/jobs': { pluginId: 'cron', commandPath: ['cron', 'list'] },
  'POST /plugins/cron/jobs': { pluginId: 'cron', commandPath: ['cron', 'add'] },
  'GET /plugins/cron/jobs/:id': { pluginId: 'cron', commandPath: ['cron', 'show'] },
  'PATCH /plugins/cron/jobs/:id': { pluginId: 'cron', commandPath: ['cron', 'update'] },
  'DELETE /plugins/cron/jobs/:id': { pluginId: 'cron', commandPath: ['cron', 'remove'] },
  'POST /plugins/cron/jobs/:id/run': { pluginId: 'cron', commandPath: ['cron', 'run'] },
  'GET /plugins/cron/jobs/:id/runs': { pluginId: 'cron', commandPath: ['cron', 'history'] },

  // sync
  'GET /sync/status': { pluginId: 'sync', commandPath: ['sync', 'status'] },
  'GET /sync/assets': { pluginId: 'sync', commandPath: ['sync', 'asset', 'list'] },
  'POST /sync/assets': { pluginId: 'sync', commandPath: ['sync', 'asset', 'create'] },
  'GET /sync/assets/:kind/:key': { pluginId: 'sync', commandPath: ['sync', 'asset', 'show'] },
  'PUT /sync/assets/:kind/:key': { pluginId: 'sync', commandPath: ['sync', 'asset', 'update'] },
  'DELETE /sync/assets/:kind/:key': { pluginId: 'sync', commandPath: ['sync', 'asset', 'delete'] },
  'GET /sync/devices': { pluginId: 'sync', commandPath: ['sync', 'list'] },
  'GET /sync/devices/:id': { pluginId: 'sync', commandPath: ['sync', 'device'] },
  'PATCH /sync/devices/:id': { pluginId: 'sync', commandPath: ['sync', 'device', 'update'] },
  'GET /sync/plans': { pluginId: 'sync', commandPath: ['sync', 'plan', 'list'] },
  'GET /sync/plans/:id': { pluginId: 'sync', commandPath: ['sync', 'plan', 'show'] },
  'POST /sync/plans': { pluginId: 'sync', commandPath: ['sync', 'plan'] },
  'POST /sync/plans/:id/apply': { pluginId: 'sync', commandPath: ['sync', 'apply'] },
  'GET /sync/conflicts': { pluginId: 'sync', commandPath: ['sync', 'conflicts'] },
  'POST /sync/conflicts/:id/resolve': {
    pluginId: 'sync',
    commandPath: ['sync', 'conflicts', 'resolve'],
  },
  'GET /sync/snapshots': { pluginId: 'sync', commandPath: ['sync', 'snapshots'] },
  'POST /sync/snapshots/:id/rollback': { pluginId: 'sync', commandPath: ['sync', 'rollback'] },
  'GET /sync/backup': { pluginId: 'sync', commandPath: ['sync', 'backup-config'] },
  'PUT /sync/backup': { pluginId: 'sync', commandPath: ['sync', 'backup-config'] },
  'POST /sync/backup/run': { pluginId: 'sync', commandPath: ['sync', 'backup'] },

  // terminal
  'GET /plugins/terminal/devices': { pluginId: 'terminal', commandPath: ['terminal', 'devices'] },
  'GET /plugins/terminal/shells': { pluginId: 'terminal', commandPath: ['terminal', 'shells'] },
  'GET /plugins/terminal/sessions': { pluginId: 'terminal', commandPath: ['terminal', 'list'] },
  'POST /plugins/terminal/sessions': { pluginId: 'terminal', commandPath: ['terminal', 'open'] },
  'GET /plugins/terminal/sessions/:termId': {
    pluginId: 'terminal',
    commandPath: ['terminal', 'show'],
  },
  'POST /plugins/terminal/sessions/:termId/input': {
    pluginId: 'terminal',
    commandPath: ['terminal', 'send'],
  },
  'POST /plugins/terminal/sessions/:termId/resize': {
    pluginId: 'terminal',
    commandPath: ['terminal', 'resize'],
  },
  'DELETE /plugins/terminal/sessions/:termId': {
    pluginId: 'terminal',
    commandPath: ['terminal', 'close'],
  },

  // preview
  'GET /plugins/preview/devices': { pluginId: 'preview', commandPath: ['preview', 'devices'] },
  'GET /plugins/preview/targets': { pluginId: 'preview', commandPath: ['preview', 'targets'] },
  'GET /plugins/preview/sessions': { pluginId: 'preview', commandPath: ['preview', 'sessions'] },
  'POST /plugins/preview/sessions': { pluginId: 'preview', commandPath: ['preview', 'open'] },
  'GET /plugins/preview/sessions/:id': { pluginId: 'preview', commandPath: ['preview', 'show'] },
  'POST /plugins/preview/sessions/:id/interact': {
    pluginId: 'preview',
    commandPath: ['preview', 'interact'],
  },
  'POST /plugins/preview/sessions/:id/inspect': {
    pluginId: 'preview',
    commandPath: ['preview', 'inspect'],
  },
  'POST /plugins/preview/sessions/:id/snapshot': {
    pluginId: 'preview',
    commandPath: ['preview', 'snapshot'],
  },
  'DELETE /plugins/preview/sessions/:id': {
    pluginId: 'preview',
    commandPath: ['preview', 'close'],
  },

  // notify
  'GET /notify/status': { pluginId: 'notify', commandPath: ['notify', 'status'] },
  'GET /notify/preferences': { pluginId: 'notify', commandPath: ['notify', 'config', 'get'] },
  'PATCH /notify/preferences': { pluginId: 'notify', commandPath: ['notify', 'config', 'set'] },
  'PUT /notify/preferences': { pluginId: 'notify', commandPath: ['notify', 'config', 'set'] },
  'POST /notify/feishu/pair-code': { pluginId: 'notify', commandPath: ['notify', 'pair'] },
  'GET /notify/feishu/binding': { pluginId: 'notify', commandPath: ['notify', 'binding', 'get'] },
  'PATCH /notify/feishu/binding': { pluginId: 'notify', commandPath: ['notify', 'binding', 'set'] },
  'PUT /notify/feishu/binding': { pluginId: 'notify', commandPath: ['notify', 'binding', 'set'] },
  'DELETE /notify/feishu/binding': { pluginId: 'notify', commandPath: ['notify', 'unpair'] },
  'POST /notify/test': { pluginId: 'notify', commandPath: ['notify', 'test'] },

  // files (read-only CLI surface)
  'GET /plugins/files/tree': { pluginId: 'files', commandPath: ['files', 'tree'] },
  'GET /plugins/files/stat': { pluginId: 'files', commandPath: ['files', 'stat'] },
  'GET /plugins/files/read': { pluginId: 'files', commandPath: ['files', 'read'] },
  'GET /plugins/files/search': { pluginId: 'files', commandPath: ['files', 'search'] },

  // git (read-only CLI surface)
  'GET /plugins/git/status': { pluginId: 'git', commandPath: ['git', 'status'] },
  'GET /plugins/git/diff': { pluginId: 'git', commandPath: ['git', 'diff'] },
  'GET /plugins/git/log': { pluginId: 'git', commandPath: ['git', 'log'] },

  // screen
  'GET /plugins/screen/targets': { pluginId: 'screen', commandPath: ['screen', 'status'] },
  'GET /plugins/screen/status': { pluginId: 'screen', commandPath: ['screen', 'status'] },

  // briefing
  'GET /plugins/briefing/status': { pluginId: 'briefing', commandPath: ['briefing', 'status'] },
  'GET /plugins/briefing/coordinators': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'coordinator', 'list'],
  },
  'POST /plugins/briefing/coordinators': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'coordinator', 'create'],
  },
  'GET /plugins/briefing/coordinators/:id': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'coordinator', 'show'],
  },
  'PATCH /plugins/briefing/coordinators/:id': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'coordinator', 'update'],
  },
  'DELETE /plugins/briefing/coordinators/:id': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'coordinator', 'delete'],
  },
  'POST /plugins/briefing/onboarding/dismiss': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'onboarding', 'dismiss'],
  },
  'POST /plugins/briefing/onboarding/activate': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'onboarding', 'activate'],
  },
  'POST /plugins/briefing/onboarding/visibility': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'visibility'],
  },
  'POST /plugins/briefing/onboarding/reset-hint': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'onboarding', 'reset-hint'],
  },
  'GET /plugins/briefing/items': { pluginId: 'briefing', commandPath: ['briefing', 'list'] },
  'POST /plugins/briefing/items/upsert': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'upsert'],
  },
  'POST /plugins/briefing/items/:id/reply': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'reply'],
  },
  'POST /plugins/briefing/items/:id/resolve': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'resolve'],
  },
  'POST /plugins/briefing/items/:id/snooze': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'snooze'],
  },
  'POST /plugins/briefing/items/:id/dismiss': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'dismiss'],
  },
  'POST /plugins/briefing/digest': { pluginId: 'briefing', commandPath: ['briefing', 'digest'] },
  'POST /plugins/briefing/coordinator/chat': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'chat'],
  },
  'POST /plugins/briefing/coordinator/create': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'coordinator', 'create-session'],
  },
  'GET /plugins/briefing/config': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'config', 'get'],
  },
  'PATCH /plugins/briefing/config': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'config', 'set'],
  },
  'GET /plugins/briefing/memories': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'memory', 'list'],
  },
  'PUT /plugins/briefing/memories/:key': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'memory', 'upsert'],
  },
  'DELETE /plugins/briefing/memories/:key': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'memory', 'delete'],
  },
  'GET /plugins/briefing/audits': { pluginId: 'briefing', commandPath: ['briefing', 'audits'] },
  'POST /plugins/briefing/audits': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'audit-add'],
  },
  'GET /plugins/briefing/rules': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'rules', 'list'],
  },
  'POST /plugins/briefing/rules': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'rules', 'create'],
  },
  'PATCH /plugins/briefing/rules/:id': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'rules', 'update'],
  },
  'DELETE /plugins/briefing/rules/:id': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'rules', 'delete'],
  },
  'POST /plugins/briefing/rules/explain': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'rules', 'explain'],
  },
  'POST /plugins/briefing/triage/flush': {
    pluginId: 'briefing',
    commandPath: ['briefing', 'flush'],
  },
};

/**
 * Explicit allowlist for routes that are inherently browser/PWA/stream/transport-specific
 * or intentionally kept Web-only for now. Every entry requires a concrete justification.
 */
const BROWSER_OR_STREAM_ONLY_ROUTES: Readonly<Record<string, string>> = {
  // terminal streaming & WS negotiation
  'POST /plugins/terminal/sessions/:termId/ws-ticket':
    'One-time WebSocket stream ticket issued for browser xterm.js WebSocket transport.',
  'POST /plugins/terminal/sessions/:termId/stream-token':
    'Short-lived SSE capability token issued for browser terminal EventSource fallback.',
  'GET /plugins/terminal/sessions/:termId/stream':
    'Long-lived SSE PTY byte stream consumed by browser terminal view.',

  // preview browser sandbox proxy & live frame streaming
  'POST /plugins/preview/proxy': 'Loopback HTTP proxy used by browser sandboxed iframe renderer.',
  'GET /plugins/preview/sessions/:id/frame':
    'Single JPEG/PNG viewport frame endpoint for browser preview polling; CLI uses snapshot.',
  'POST /plugins/preview/sessions/:id/stream-ticket':
    'One-time WebSocket stream ticket issued for browser live preview frame stream.',
  'GET /plugins/preview/sessions/:id/stream':
    'Long-lived SSE frame push stream consumed by browser preview pane.',

  // notify PWA Web Push & browser presence
  'GET /notify/push/key':
    'VAPID public key queried by browser ServiceWorker PushManager.subscribe().',
  'GET /notify/subscriptions':
    'Browser PWA Web Push subscription list (CLI already surfaces summary via `pier notify config get`).',
  'POST /notify/subscriptions':
    'Browser PushManager endpoint + ECDH key registration, bound to browser ServiceWorker.',
  'DELETE /notify/subscriptions/:id':
    'Browser PushManager subscription teardown for the active PWA browser.',
  'POST /notify/presence':
    'Browser tab focus/visibility heartbeat used for anti-disturbance push silencing.',

  // files Web-only context & write endpoints
  'GET /plugins/files/context':
    'Web side-pane workspace root & canWrite capability probe for the browser file editor.',
  'PUT /plugins/files/write':
    'Web side-pane file save endpoint; CLI remains intentionally read-only for now.',

  // git Web-only write endpoints
  'POST /plugins/git/stage':
    'Web side-pane interactive file staging; CLI remains intentionally read-only for now.',
  'POST /plugins/git/unstage':
    'Web side-pane interactive file unstaging; CLI remains intentionally read-only for now.',
  'POST /plugins/git/commit':
    'Web side-pane interactive commit; CLI remains intentionally read-only for now.',

  // screen browser noVNC WS ticket
  'POST /plugins/screen/ticket':
    'One-time WebSocket stream ticket issued for browser noVNC canvas tunnel.',

  // briefing Web Inbox interactive endpoints & MCP agent-only callbacks
  'POST /plugins/briefing/triage/apply':
    'Agent-only triage batch apply callback invoked by MCP tool briefing_triage_apply with caller-session guard.',
  'POST /plugins/briefing/triage/retry/:id':
    'Web Inbox one-click retry action to re-enqueue a failed triage item.',
  'POST /plugins/briefing/items/mark-review-done':
    'Web Inbox bulk action to mark all open Review bucket items as resolved.',
  'PATCH /plugins/briefing/items/:id/bucket':
    'Web Inbox interactive bucket reclassification action (action_needed / review / filtered).',
  'POST /plugins/briefing/items/:id/agent-reply':
    'Agent-only guarded auto-reply endpoint invoked by MCP tool briefing_item_reply; CLI uses `pier briefing reply`.',
  'POST /plugins/briefing/memories':
    'Web Preferences form auto-slugged create endpoint; CLI creates/updates memories via `pier briefing memory upsert <key>`.',
  'POST /plugins/briefing/audits/agent':
    'Agent-only audit callback invoked by MCP tool briefing_audit_record; CLI uses `pier briefing audit-add`.',
};

interface DiscoveredRoute {
  pluginId: string;
  key: string;
  file: string;
}

function scanPluginHttpRoutes(pluginId: string): DiscoveredRoute[] {
  const srcRoot = join('plugins', pluginId, 'src');
  const files = readdirSync(srcRoot, { recursive: true, encoding: 'utf8' })
    .filter((entry) => entry.endsWith('.ts') && !entry.endsWith('.d.ts'))
    .map((entry) => join(srcRoot, entry).replaceAll('\\', '/'))
    .sort();

  const routes: DiscoveredRoute[] = [];
  const routePattern =
    /\b(?:api|app|server|fastify)\.(get|post|put|patch|delete|all)(?:\s*<[\s\S]*?>)?\s*\(\s*['"]([^'"]+)['"]/g;

  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    for (const match of content.matchAll(routePattern)) {
      const method = match[1]!.toUpperCase();
      const routePath = match[2]!;
      if (!routePath.startsWith('/')) continue;
      routes.push({
        pluginId,
        key: `${method} ${routePath}`,
        file,
      });
    }
  }
  return routes;
}

function findCommanderPath(
  root: CommanderLike,
  commandPath: readonly string[],
): CommanderLike | null {
  let current: CommanderLike = root;
  for (const segment of commandPath) {
    const next = current.commands.find((cmd) => cmd.name() === segment);
    if (!next) return null;
    current = next;
  }
  return current;
}

test('official plugin HTTP routes have 100% CLI parity or explicit browser/stream allowlist', () => {
  const discoveredByKey = new Map<string, DiscoveredRoute>();
  for (const { id } of OFFICIAL_PLUGINS) {
    const routes = scanPluginHttpRoutes(id);
    assert.ok(routes.length > 0, `Expected plugin "${id}" to register at least one HTTP route`);
    for (const route of routes) {
      discoveredByKey.set(route.key, route);
    }
  }

  // 1. No route may appear in both CLI map and allowlist
  for (const key of Object.keys(ROUTE_TO_CLI_COMMAND_MAP)) {
    assert.equal(
      BROWSER_OR_STREAM_ONLY_ROUTES[key],
      undefined,
      `Route "${key}" cannot be in both ROUTE_TO_CLI_COMMAND_MAP and BROWSER_OR_STREAM_ONLY_ROUTES`,
    );
  }

  // 2. Every allowlist entry must provide a non-empty reason
  for (const [key, reason] of Object.entries(BROWSER_OR_STREAM_ONLY_ROUTES)) {
    assert.ok(reason.trim().length >= 12, `Allowlist route "${key}" needs a clear justification`);
  }

  // 3. Every discovered route must be explicitly accounted for
  const unmapped: string[] = [];
  for (const [key, route] of discoveredByKey.entries()) {
    const cliMapping = ROUTE_TO_CLI_COMMAND_MAP[key];
    const allowReason = BROWSER_OR_STREAM_ONLY_ROUTES[key];
    if (!cliMapping && !allowReason) {
      unmapped.push(`${key} (${route.file})`);
    }
    if (cliMapping) {
      assert.equal(
        cliMapping.pluginId,
        route.pluginId,
        `Route "${key}" mapped to wrong pluginId "${cliMapping.pluginId}" (found in "${route.pluginId}")`,
      );
    }
  }
  assert.deepEqual(
    unmapped,
    [],
    `Unmapped official plugin HTTP routes missing CLI parity or allowlist entry:\n${unmapped.join('\n')}`,
  );

  // 4. Reject stale entries in either map so the guard stays synchronized
  const staleCliEntries = Object.keys(ROUTE_TO_CLI_COMMAND_MAP).filter(
    (key) => !discoveredByKey.has(key),
  );
  const staleAllowEntries = Object.keys(BROWSER_OR_STREAM_ONLY_ROUTES).filter(
    (key) => !discoveredByKey.has(key),
  );
  assert.deepEqual(staleCliEntries, [], 'Stale entries in ROUTE_TO_CLI_COMMAND_MAP');
  assert.deepEqual(staleAllowEntries, [], 'Stale entries in BROWSER_OR_STREAM_ONLY_ROUTES');
});

test('every mapped CLI command path actually exists in instantiated plugin Commander trees', () => {
  const programsByPlugin = new Map<string, CommanderLike>();

  for (const { id, plugin } of OFFICIAL_PLUGINS) {
    assert.equal(typeof plugin.cli, 'function', `Official plugin "${id}" must export cli()`);
    const program = new Command();
    plugin.cli!({
      program,
      client: () => {
        throw new Error('CLI registration must not call client() eagerly');
      },
      output: () => {},
      config: { port: 4477, state: '/tmp', baseUrl: 'http://127.0.0.1:4477' },
      pluginDataDir: () => '/tmp',
      env: {},
      options: {},
    });
    programsByPlugin.set(id, program);
  }

  const missingCommands: string[] = [];
  for (const [routeKey, mapping] of Object.entries(ROUTE_TO_CLI_COMMAND_MAP)) {
    const program = programsByPlugin.get(mapping.pluginId);
    assert.ok(program, `Missing Commander tree for plugin "${mapping.pluginId}"`);
    const resolved = findCommanderPath(program, mapping.commandPath);
    if (!resolved) {
      missingCommands.push(`${routeKey} -> pier ${mapping.commandPath.join(' ')}`);
    }
  }
  assert.deepEqual(
    missingCommands,
    [],
    `Mapped CLI commands not found in live Commander tree:\n${missingCommands.join('\n')}`,
  );

  // Also verify top-level `pier quota` backwards-compatibility alongside `pier usage quota`
  const usageProgram = programsByPlugin.get('usage')!;
  assert.ok(
    findCommanderPath(usageProgram, ['quota']),
    'Top-level `pier quota` must remain registered',
  );
  assert.ok(
    findCommanderPath(usageProgram, ['usage', 'quota']),
    '`pier usage quota` must be registered under `pier usage`',
  );
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  type Adapter,
  type Approval,
  type Decision,
  type NativeSession,
  type PendingQuestion,
  type PermissionMode,
  type QuestionResponse,
  type ReplyModels,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { configuration, projectPolicy } from '../apps/daemon/src/config.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { QuotaExhaustionStore } from '../apps/daemon/src/quota-exhaustion.ts';
import { createCoreCliProgram } from '../apps/daemon/src/cli-program.ts';

interface ScannedRoute {
  method: string;
  path: string;
  file: string;
  line: number;
}

const ROUTE_FILES = [
  ...readdirSync('apps/daemon/src/server')
    .filter((name) => name.endsWith('.ts'))
    .sort()
    .map((name) => `apps/daemon/src/server/${name}`),
  'apps/daemon/src/auto-update-routes.ts',
  'apps/daemon/src/workspace-restart-routes.ts',
  'apps/daemon/src/agent-routes.ts',
  'apps/daemon/src/event-stream.ts',
  'apps/daemon/src/session-images.ts',
];

const IGNORED_RECEIVERS = new Set([
  'map',
  'Map',
  'set',
  'Set',
  'headers',
  'params',
  'searchParams',
  'query',
  'store',
  'cache',
  'registry',
  'principals',
  'shareGrants',
  'env',
  'process',
  'url',
  'res',
  'req',
  'reply',
  'pluginRouteAuthenticators',
  'pluginWsRoutes',
]);

function normalizeRoutePath(receiver: string, rawPath: string): string {
  if (receiver === 'api') {
    if (rawPath.startsWith('/api/')) return rawPath;
    return '/api' + (rawPath.startsWith('/') ? rawPath : '/' + rawPath);
  }
  return rawPath;
}

function scanHttpRoutesFromSource(file: string, source: string): ScannedRoute[] {
  const stringConstants = new Map<string, string>();
  for (const match of source.matchAll(
    /\bconst\s+([a-zA-Z_$][\w$]*)\s*=\s*(['"`])(\/[^'"`\n]*)\2\s*;/g,
  )) {
    stringConstants.set(match[1]!, match[3]!);
  }

  const routes: ScannedRoute[] = [];
  const callRegex =
    /\b([a-zA-Z_$][\w$]*)\.(get|post|put|patch|delete|head|options|all)\s*(?:<[\s\S]*?>)?\s*\(\s*([^,)\n]+)/g;
  for (const match of source.matchAll(callRegex)) {
    const receiver = match[1]!;
    if (IGNORED_RECEIVERS.has(receiver)) continue;
    const method = match[2]!.toUpperCase();
    const argExpr = match[3]!.trim();

    let resolvedPath: string | undefined;
    const literalMatch = /^(['"`])(\/[^'"`\n]*)\1$/.exec(argExpr);
    if (literalMatch) {
      resolvedPath = literalMatch[2]!;
    } else {
      const concatMatch = /^([a-zA-Z_$][\w$]*)\s*\+\s*(['"`])(\/[^'"`\n]*)\2$/.exec(argExpr);
      if (concatMatch && stringConstants.has(concatMatch[1]!)) {
        resolvedPath = stringConstants.get(concatMatch[1]!)! + concatMatch[3]!;
      } else if (/^[a-zA-Z_$][\w$]*$/.test(argExpr) && stringConstants.has(argExpr)) {
        resolvedPath = stringConstants.get(argExpr)!;
      }
    }

    if (!resolvedPath) continue;
    const line = source.slice(0, match.index).split('\n').length;
    routes.push({
      method,
      path: normalizeRoutePath(receiver, resolvedPath),
      file,
      line,
    });
  }
  return routes;
}

function scanAllCoreRoutes(): ScannedRoute[] {
  const all: ScannedRoute[] = [];
  for (const file of ROUTE_FILES) {
    all.push(...scanHttpRoutesFromSource(file, readFileSync(file, 'utf8')));
  }
  return all;
}

/**
 * Every Core HTTP route with a user/agent-facing CLI surface must map to one or more
 * real `pier ...` commands verified directly against the live Commander command tree.
 */
const CORE_ROUTE_TO_CLI_MAP: Record<string, readonly string[]> = {
  // Sessions & conversation discovery/reads/writes
  'GET /api/sessions': ['pier list'],
  'GET /api/sessions/search': ['pier find'],
  'GET /api/sessions/:id': ['pier show', 'pier approvals'],
  'GET /api/sessions/:id/conversation': ['pier read'],
  'PATCH /api/sessions/:id': ['pier rename'],
  'POST /api/sessions': ['pier create'],
  'POST /api/workspace/sessions': ['pier create'],
  'POST /api/sessions/:id/messages': ['pier send'],
  'POST /api/sessions/:id/fork': ['pier fork'],
  'POST /api/sessions/:id/wait': ['pier wait'],
  'GET /api/events': ['pier events'],
  'GET /api/operations/:requestId': ['pier trace'],

  // Turn control, approvals, questions & live permissions
  'POST /api/sessions/:id/interrupt': ['pier interrupt'],
  'POST /api/sessions/:id/approvals/inspect': ['pier approvals'],
  'POST /api/sessions/:id/approvals/decision': ['pier approve'],
  'POST /api/sessions/:id/questions/answer': ['pier answer'],
  'GET /api/sessions/:id/permission-modes': ['pier permission'],
  'POST /api/sessions/:id/permission-mode': ['pier permission'],

  // Attention triage queue
  'GET /api/attention': ['pier attention'],
  'GET /api/attention/dismissals': ['pier attention'],
  'POST /api/attention/dismiss': ['pier attention'],
  'POST /api/attention/restore': ['pier attention'],

  // Models, providers & runtimes
  'GET /api/create/catalog': ['pier models'],
  'GET /api/sources/:agent/create-models': ['pier models'],
  'GET /api/sessions/:id/models': ['pier models'],
  'GET /api/providers/:providerId/models': ['pier provider models', 'pier models'],
  'GET /api/providers': ['pier provider list'],
  'GET /api/providers/defaults': ['pier provider default'],
  'PUT /api/providers/defaults/:wireApi': ['pier provider default'],
  'POST /api/providers/probe': ['pier provider probe'],
  'PUT /api/providers/:providerId': ['pier provider add'],
  'DELETE /api/providers/:providerId': ['pier provider remove'],
  'POST /api/providers/:providerId/probe': ['pier provider test'],
  'GET /api/runtimes': ['pier status', 'pier doctor'],

  // Devices & workspace control
  'GET /api/devices': ['pier devices'],
  'GET /api/workspace/devices': ['pier workspace-devices'],
  'POST /api/devices/invitation': ['pier invite-device'],
  'POST /api/devices/pair-code': ['pier pair-code'],
  'POST /api/devices/join': ['pier join', 'pier connect'],
  'POST /api/devices/pair-with-code': ['pier connect', 'pier join'],
  'POST /api/devices/enroll': ['pier connect', 'pier join'],
  'POST /api/devices/leave': ['pier disconnect', 'pier leave-device'],
  'DELETE /api/devices/offline': ['pier devices prune-offline'],
  'PATCH /api/devices/:id': ['pier devices rename'],
  'DELETE /api/devices/:id': ['pier revoke-device'],
  'GET /api/workspace/permission-default': ['pier settings get', 'pier permission-default'],
  'PUT /api/workspace/permission-default': ['pier settings set', 'pier permission-default'],
  'POST /api/workspace/restart': ['pier restart'],

  // Sharing & grants
  'GET /api/sessions/:id/grants': ['pier grant list'],
  'POST /api/sessions/:id/grants': ['pier grant create'],
  'DELETE /api/sessions/:id/grants/:grantId': ['pier grant revoke'],
  'GET /api/sessions/:id/shares': ['pier share list'],
  'POST /api/sessions/:id/shares': ['pier share create'],
  'PATCH /api/sessions/:id/shares/:shareId': ['pier share password'],
  'DELETE /api/sessions/:id/shares/:shareId': ['pier share revoke'],

  // Routing, diagnostics & auto-update
  'POST /api/routing/recommend': ['pier route recommend'],
  'GET /api/routing/preferences': ['pier route preference list'],
  'POST /api/routing/preferences': ['pier route preference set'],
  'DELETE /api/routing/preferences/:id': ['pier route preference delete'],
  'POST /api/routing/preferences/reset': ['pier route preference reset'],
  'GET /api/routing/policy': ['pier route policy'],
  'GET /api/doctor': ['pier doctor'],
  'GET /api/plugins/diagnostics': ['pier doctor', 'pier status'],
  'POST /api/system/diagnostics/bundle': ['pier doctor report'],
  'GET /api/system/auto-update': ['pier auto-update status'],
  'PATCH /api/system/auto-update': ['pier auto-update enable', 'pier auto-update disable'],
  'POST /api/system/auto-update/check': ['pier auto-update check'],
  'POST /api/system/auto-update/apply': ['pier auto-update now'],
};

/**
 * Explicitly whitelisted HTTP routes that are strictly browser UI, static media,
 * health/readiness probes, or machine-to-machine pairing/transport protocols.
 */
const BROWSER_OR_PROTOCOL_ONLY_ROUTES: Record<string, string> = {
  'GET /healthz': 'Unauthenticated container/supervisor liveness probe',
  'GET /readyz': 'Unauthenticated container/supervisor readiness probe',
  'GET /api/access': 'Browser/SDK principal role probe for gating admin UI widgets',
  'GET /api/access/password/status': 'Browser login screen local password and approval state',
  'POST /api/access/password/login': 'Browser login screen password authentication cookie flow',
  'POST /api/access/redeem': 'Browser one-time pier open invite link redemption flow',
  'GET /api/access/password/generated':
    'Web UI settings display (CLI reads directly via `pier password`)',
  'GET /share/:shareId': 'Browser share landing HTML page',
  'GET /api/shares/:shareId/status': 'Browser guest share status check',
  'POST /api/shares/:shareId/login': 'Browser guest share password login flow',
  'POST /api/device-pair': 'Device-to-hub pairing code exchange protocol endpoint',
  'POST /api/device-enroll': 'Device-to-hub auth token enrollment protocol endpoint',
  'GET /api/device-link': 'Device-to-hub WebSocket control plane transport',
  'GET /api/device-stream': 'Device-to-hub WebSocket streaming transport',
  'POST /api/devices/maintenance':
    'Internal upgrade-guard maintenance broadcast over SSE/device-link',
  'POST /api/sessions/refresh': 'Web UI manual catalog force-refresh button',
  'POST /api/sessions/status': 'SDK/Web/plugin batch session-status hydration endpoint',
  'GET /api/sessions/:id/history': 'Web UI infinite-scroll transcript pagination cursor',
  'GET /api/sessions/:id/tool-body': 'Web UI on-demand lazy tool output expansion',
  'GET /api/sessions/:id/live': 'Web UI incremental live streaming draft overlay',
  'GET /api/sessions/:id/images/:key': 'Binary session image stream for Web UI rendering',
  'GET /api/sessions/:id/visualizations/:key':
    'Browser sandboxed HTML visualization iframe payload',
  'GET /api/sessions/:id/artifact': 'Browser inline local file/PDF artifact preview viewer',
  'GET /api/sessions/:id/quota-attribution':
    'Read-only quota attribution metadata for Web UI & usage plugin',
  'GET /api/directories': 'Web UI remote directory picker for new-session dialog',
  'GET /api/sources/:agent/creation-capabilities': 'Web UI composer capability feature probe',
  'GET /api/sources/:agent/permission-modes': 'Web UI new-session composer permission dropdown',
  'GET /api/workspace/execution-presets': 'Web UI composer pinned/recent combo presets',
  'POST /api/workspace/execution-presets/record': 'Web UI composer MRU preset recorder',
  'PATCH /api/workspace/execution-presets/:id': 'Web UI composer preset pin/label update',
  'DELETE /api/workspace/execution-presets/:id': 'Web UI composer preset deletion',
};

type CliCommandNode = ReturnType<typeof createCoreCliProgram>;

function resolveCommandInTree(root: CliCommandNode, cliPath: string): CliCommandNode | undefined {
  const parts = cliPath.trim().split(/\s+/);
  assert.equal(parts[0], 'pier', `CLI command must start with "pier": ${cliPath}`);
  let current: CliCommandNode = root;
  for (const segment of parts.slice(1)) {
    const next = current.commands.find(
      (cmd) => cmd.name() === segment || cmd.aliases().includes(segment),
    );
    if (!next) return undefined;
    current = next;
  }
  return current;
}

function hasActionHandler(cmd: CliCommandNode): boolean {
  const internal = cmd as unknown as { _actionHandler?: unknown };
  return typeof internal._actionHandler === 'function';
}

test('static route scanner detects literal and prefix-concatenated Fastify routes', () => {
  const synthetic = `
    const route = '/workspace/example';
    api.get(route, async () => ({}));
    api.post<{ Body: { ok: boolean } }>(route + '/run', async () => ({}));
    api.delete('/items/:id', async () => ({}));
    app.get('/healthz', async () => ({}));
  `;
  const scanned = scanHttpRoutesFromSource('synthetic.ts', synthetic);
  assert.deepEqual(
    scanned.map((r) => `${r.method} ${r.path}`),
    [
      'GET /api/workspace/example',
      'POST /api/workspace/example/run',
      'DELETE /api/items/:id',
      'GET /healthz',
    ],
  );
});

test('Core HTTP <-> CLI parity guard: every Core HTTP route is covered by a real CLI action or explicit whitelist', () => {
  const scanned = scanAllCoreRoutes();
  assert.ok(scanned.length >= 60, `Expected at least 60 Core routes, got ${scanned.length}`);

  const discoveredKeys = new Set(scanned.map((r) => `${r.method} ${r.path}`));
  const missing: string[] = [];
  for (const route of scanned) {
    const key = `${route.method} ${route.path}`;
    const inCli = Object.prototype.hasOwnProperty.call(CORE_ROUTE_TO_CLI_MAP, key);
    const inWhitelist = Object.prototype.hasOwnProperty.call(BROWSER_OR_PROTOCOL_ONLY_ROUTES, key);
    if (!inCli && !inWhitelist) {
      missing.push(`${key} (${route.file}:${route.line})`);
    }
  }
  assert.deepEqual(
    missing,
    [],
    `Unmapped Core HTTP routes found (add to CORE_ROUTE_TO_CLI_MAP with CLI support, or justify in BROWSER_OR_PROTOCOL_ONLY_ROUTES):\n${missing.join('\n')}`,
  );

  // No overlap between CLI-covered and browser/protocol-only maps
  const overlap = Object.keys(CORE_ROUTE_TO_CLI_MAP).filter((key) =>
    Object.prototype.hasOwnProperty.call(BROWSER_OR_PROTOCOL_ONLY_ROUTES, key),
  );
  assert.deepEqual(overlap, [], `Routes appear in both maps: ${overlap.join(', ')}`);

  // Every whitelist entry must have a meaningful justification
  for (const [key, reason] of Object.entries(BROWSER_OR_PROTOCOL_ONLY_ROUTES)) {
    assert.ok(reason.trim().length >= 12, `Whitelist reason too short for ${key}: "${reason}"`);
  }

  // No stale entries in either map
  const staleCli = Object.keys(CORE_ROUTE_TO_CLI_MAP).filter((key) => !discoveredKeys.has(key));
  const staleWhitelist = Object.keys(BROWSER_OR_PROTOCOL_ONLY_ROUTES).filter(
    (key) => !discoveredKeys.has(key),
  );
  assert.deepEqual(staleCli, [], `Stale CORE_ROUTE_TO_CLI_MAP entries: ${staleCli.join(', ')}`);
  assert.deepEqual(
    staleWhitelist,
    [],
    `Stale BROWSER_OR_PROTOCOL_ONLY_ROUTES entries: ${staleWhitelist.join(', ')}`,
  );

  // Verify every registered CLI path actually exists in the real Commander tree AND has an action handler
  const program = createCoreCliProgram({
    config: configuration({ PIER_PORT: '4477', PIER_STATE_DIR: tmpdir() }),
    client: () => {
      throw new Error('should not invoke client during tree inspection');
    },
    output: () => {},
  });

  const brokenCommands: string[] = [];
  for (const [routeKey, cliPaths] of Object.entries(CORE_ROUTE_TO_CLI_MAP)) {
    assert.ok(cliPaths.length > 0, `Empty CLI mapping for ${routeKey}`);
    for (const cliPath of cliPaths) {
      const resolved = resolveCommandInTree(program, cliPath);
      if (!resolved) {
        brokenCommands.push(`${routeKey} -> "${cliPath}" (command not registered)`);
      } else if (!hasActionHandler(resolved)) {
        brokenCommands.push(`${routeKey} -> "${cliPath}" (command has no action handler)`);
      }
    }
  }
  assert.deepEqual(
    brokenCommands,
    [],
    `Invalid Commander registrations:\n${brokenCommands.join('\n')}`,
  );
});

test('Core CLI source files stay within the 600-line modular budget', () => {
  const cliFiles = readdirSync('apps/daemon/src')
    .filter((name) => /^cli(?:-[a-z0-9-]+)?\.ts$/.test(name))
    .sort();
  assert.ok(cliFiles.includes('cli.ts'));
  const overBudget: string[] = [];
  for (const name of cliFiles) {
    const filePath = `apps/daemon/src/${name}`;
    const lineCount = readFileSync(filePath, 'utf8').trimEnd().split('\n').length;
    if (lineCount > 600) {
      overBudget.push(`${filePath}: ${lineCount} lines (limit 600)`);
    }
  }
  assert.deepEqual(overBudget, []);
});

class ParityMockAdapter implements Adapter {
  readonly agent = 'codex';
  readonly label = 'Codex';
  readonly sessions = new Map<string, NativeSession>();
  readonly approvalsBySession = new Map<string, Approval[]>();
  readonly questionsBySession = new Map<string, PendingQuestion[]>();
  readonly interruptibleTurnBySession = new Map<string, string>();
  readonly modes: PermissionMode[] = [
    { id: 'read-only', label: 'Read Only', description: 'Inspect only' },
    { id: 'ask', label: 'Ask', description: 'Prompt before writes', isDefault: true },
    { id: 'auto', label: 'Auto', description: 'Auto-approve safe edits' },
  ];
  readonly models: ReplyModels = {
    controls: { model: true, effort: true },
    current: { model: 'gpt-5-codex', effort: 'high' },
    models: [
      {
        id: 'gpt-5-codex',
        name: 'GPT-5 Codex',
        isDefault: true,
        defaultEffort: 'medium',
        efforts: [
          { id: 'low', description: 'Fast' },
          { id: 'medium', description: 'Balanced' },
          { id: 'high', description: 'Deep' },
        ],
      },
      {
        id: 'gpt-5-mini',
        name: 'GPT-5 Mini',
        efforts: [{ id: 'low', description: 'Fast' }],
        defaultEffort: 'low',
      },
    ],
  };

  readonly recordedInterrupts: Array<{ nativeId: string; turnId: string }> = [];
  readonly recordedDecisions: Array<{ nativeId: string; key: string; decision: Decision }> = [];
  readonly recordedAnswers: Array<{ nativeId: string; response: QuestionResponse }> = [];
  readonly recordedPermissions: Array<{ nativeId: string; mode: string }> = [];

  seed(
    nativeId: string,
    cwd: string,
    overrides: Partial<NativeSession> & {
      approvals?: Approval[];
      pendingQuestions?: PendingQuestion[];
      interruptibleTurnId?: string;
    } = {},
  ) {
    const { approvals, pendingQuestions, interruptibleTurnId, ...sessionFields } = overrides;
    this.sessions.set(nativeId, {
      nativeId,
      title: `Session ${nativeId}`,
      cwd,
      updatedAt: '2026-12-22T10:00:00.000Z',
      activity: { state: 'idle' },
      ...sessionFields,
    });
    if (approvals) this.approvalsBySession.set(nativeId, approvals);
    if (pendingQuestions) this.questionsBySession.set(nativeId, pendingQuestions);
    if (interruptibleTurnId) this.interruptibleTurnBySession.set(nativeId, interruptibleTurnId);
  }

  async list() {
    return [...this.sessions.values()];
  }
  async lookup(nativeId: string) {
    const found = this.sessions.get(nativeId);
    if (!found) throw new PierError('not_found', '会话不存在。', 404);
    return found;
  }
  async read(nativeId: string) {
    const session = await this.lookup(nativeId);
    return {
      session,
      messages: [],
      access: { mode: 'reply' as const },
      approvals: this.approvalsBySession.get(nativeId) ?? [],
      pendingQuestions: this.questionsBySession.get(nativeId) ?? [],
      interruptibleTurnId: this.interruptibleTurnBySession.get(nativeId),
      canConfigureReply: true,
    };
  }
  async createModels() {
    return this.models;
  }
  async replyModels() {
    return this.models;
  }
  async permissionModes() {
    return this.modes;
  }
  async setPermissionMode(nativeId: string, mode: string) {
    this.recordedPermissions.push({ nativeId, mode });
    return { permissionMode: mode };
  }
  async interrupt(nativeId: string, turnId: string): Promise<void> {
    this.recordedInterrupts.push({ nativeId, turnId });
  }
  async inspectApprovals(nativeId: string) {
    return this.approvalsBySession.get(nativeId) ?? [];
  }
  async decideApproval(nativeId: string, key: string, decision: Decision): Promise<void> {
    this.recordedDecisions.push({ nativeId, key, decision });
  }
  async answerQuestion(
    nativeId: string,
    response: QuestionResponse,
    _requestId: string,
  ): Promise<void> {
    const pending = this.questionsBySession.get(nativeId);
    if (!pending?.some((p) => p.key === response.key)) {
      throw new PierError('question_stale', '问题已失效或已在其他客户端回答。', 409);
    }
    this.recordedAnswers.push({ nativeId, response });
  }
  async create(cwd: string) {
    const nativeId = 'created-1';
    this.seed(nativeId, cwd);
    return { nativeId };
  }
  async send(nativeId: string) {
    return { nativeId };
  }
}

interface CapturedHttpCall {
  method: string;
  pathname: string;
  search: string;
  contentType: string | null;
  bodyText: string | undefined;
  status: number;
}

test('E2E regression: all 9 Core P0 CLI commands hit exact HTTP method/path/body, output --json, and propagate PierClientError', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-core-cli-e2e-'));
  const workDir = await mkdtemp(join(tmpdir(), 'pier-core-cli-cwd-'));
  const adapter = new ParityMockAdapter();
  const journal = new SendJournal(stateDir);
  const deviceStore = new DevicesStore(stateDir);
  const hub = new DeviceHub(deviceStore);
  const quotaExhaustions = new QuotaExhaustionStore(stateDir);

  const sourcePath = join(stateDir, 'codex-home');
  const service = new PierService([{ adapter, source: sourcePath }], projectPolicy([workDir]), {
    roots: [workDir],
  });

  const approvalItem: Approval = {
    key: 'appr-exec-1',
    title: 'Run shell command',
    description: 'git status',
    choices: ['accept', 'always', 'decline'],
  };
  const pendingQuestion: PendingQuestion = {
    key: 'pq-1',
    turnId: 'turn-q',
    blocking: true,
    skip: 'decline',
    questions: [
      {
        id: 'env_choice',
        title: 'Select environment',
        allowCustom: true,
        options: [
          { label: 'Dev', value: 'dev' },
          { label: 'Staging', value: 'staging' },
        ],
      },
    ],
  };

  adapter.seed('s-run', workDir, {
    title: 'Running Task',
    activity: { state: 'running', since: '2026-12-22T10:01:00.000Z' },
    interruptibleTurnId: 'turn-live-99',
  });
  adapter.seed('s-appr', workDir, {
    title: 'Needs Approval',
    activity: { state: 'waiting-approval', since: '2026-12-22T10:02:00.000Z' },
    approvals: [approvalItem],
    pendingQuestions: [pendingQuestion],
  });
  adapter.seed('s-fail', workDir, {
    title: 'Failed Session',
    updatedAt: '2026-12-22T10:03:00.000Z',
    activity: { state: 'failed', since: '2026-12-22T10:03:00.000Z' },
  });

  // Record an active quota exhaustion on codex/native so `pier models codex` surfaces it
  const resetsAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  quotaExhaustions.record({
    agent: 'codex',
    providerId: 'native',
    resetsAt,
    code: 'rate_limit_exceeded',
    detail: 'Weekly quota reached',
  });

  // Seed paired devices (one to rename, one stale offline to prune)
  const devRenameId = randomUUID();
  const devStaleId = randomUUID();
  const staleIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const internalStore = deviceStore as unknown as {
    db: {
      prepare(sql: string): { run(...args: unknown[]): void };
    };
  };
  internalStore.db
    .prepare(
      `INSERT INTO devices (id, name, token_hash, last_seen, platform, node_version)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(devRenameId, 'Old Name', 'hash-1', new Date().toISOString(), 'linux', 'v22.0.0');
  internalStore.db
    .prepare(
      `INSERT INTO devices (id, name, token_hash, last_seen, platform, node_version)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(devStaleId, 'Stale Laptop', 'hash-2', staleIso, 'darwin', 'v22.0.0');

  let restartTriggered = 0;
  const app = buildServer({
    service,
    journal,
    hub,
    quotaExhaustions,
    canSelfRestart: true,
    triggerRestart: async () => {
      restartTriggered += 1;
    },
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const captured: CapturedHttpCall[] = [];
  const spyFetch: typeof fetch = async (input, init) => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(urlStr);
    const headers = new Headers(init?.headers);
    const bodyText = typeof init?.body === 'string' ? init.body : undefined;
    const res = await globalThis.fetch(input, init);
    captured.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      pathname: parsed.pathname,
      search: parsed.search,
      contentType: headers.get('content-type'),
      bodyText,
      status: res.status,
    });
    return res;
  };

  const client = new PierClient({ baseUrl, token: journal.token, fetch: spyFetch });
  const listRes = await client.list();
  const sidRun = listRes.sessions.find((s) => s.nativeId === 's-run')!.id;
  const sidAppr = listRes.sessions.find((s) => s.nativeId === 's-appr')!.id;
  const sidFail = listRes.sessions.find((s) => s.nativeId === 's-fail')!.id;

  const outputs: unknown[] = [];
  const runCli = async (...args: string[]) => {
    outputs.length = 0;
    captured.length = 0;
    const program = createCoreCliProgram({
      config: configuration({ PIER_PORT: String(address.port), PIER_STATE_DIR: stateDir }),
      base: baseUrl,
      client: () => client,
      output: (value) => outputs.push(value),
      exitOverride: true,
    });
    await program.parseAsync(['node', 'pier', ...args]);
    return outputs[0];
  };

  try {
    // 1. pier interrupt <session> --json (auto-discovers interruptibleTurnId)
    const interruptReqId = randomUUID();
    const interruptOut = (await runCli(
      'interrupt',
      sidRun,
      '--request-id',
      interruptReqId,
      '--json',
    )) as { turnId: string; requestId: string };
    assert.equal(interruptOut.turnId, 'turn-live-99');
    assert.equal(interruptOut.requestId, interruptReqId);
    assert.equal(adapter.recordedInterrupts.length, 1);
    const interruptCall = captured.find((c) => c.pathname.endsWith('/interrupt'));
    assert.ok(interruptCall);
    assert.equal(interruptCall.method, 'POST');
    assert.deepEqual(JSON.parse(interruptCall.bodyText!), {
      turnId: 'turn-live-99',
      requestId: interruptReqId,
    });

    // 2. pier approvals <session> --json (GET /api/sessions/:id) and --inspect <id> (POST .../approvals/inspect)
    const approvalsOut = (await runCli('approvals', sidAppr, '--json')) as {
      inspected: boolean;
      approvals: Approval[];
    };
    assert.equal(approvalsOut.inspected, false);
    assert.equal(approvalsOut.approvals.length, 1);
    assert.equal(approvalsOut.approvals[0]!.key, 'appr-exec-1');
    assert.equal(captured[0]!.method, 'GET');
    assert.equal(captured[0]!.pathname, `/api/sessions/${encodeURIComponent(sidAppr)}`);

    const inspectOut = (await runCli(
      'approvals',
      sidAppr,
      '--inspect',
      'appr-exec-1',
      '--json',
    )) as { inspected: boolean; approval: Approval };
    assert.equal(inspectOut.inspected, true);
    assert.equal(inspectOut.approval.key, 'appr-exec-1');
    assert.equal(captured[0]!.method, 'POST');
    assert.equal(
      captured[0]!.pathname,
      `/api/sessions/${encodeURIComponent(sidAppr)}/approvals/inspect`,
    );

    // 3. pier approve <session> <approvalId> --decision accept --json
    const approveReqId = randomUUID();
    const approveOut = (await runCli(
      'approve',
      sidAppr,
      'appr-exec-1',
      '--decision',
      'accept',
      '--request-id',
      approveReqId,
      '--json',
    )) as { ok: boolean; key: string; decision: Decision; requestId: string };
    assert.deepEqual(approveOut, {
      ok: true,
      sessionId: sidAppr,
      key: 'appr-exec-1',
      decision: 'accept',
      requestId: approveReqId,
    });
    assert.equal(captured[0]!.method, 'POST');
    assert.equal(
      captured[0]!.pathname,
      `/api/sessions/${encodeURIComponent(sidAppr)}/approvals/decision`,
    );
    assert.deepEqual(JSON.parse(captured[0]!.bodyText!), {
      key: 'appr-exec-1',
      decision: 'accept',
      requestId: approveReqId,
    });

    // 4. pier answer <session> <questionId> --answer <text> AND --answers-json <json>
    const answerReqId1 = randomUUID();
    const answerOut1 = (await runCli(
      'answer',
      sidAppr,
      'pq-1',
      '--answer',
      'staging',
      '--request-id',
      answerReqId1,
      '--json',
    )) as { key: string; action: string; requestId: string };
    assert.equal(answerOut1.key, 'pq-1');
    assert.equal(answerOut1.action, 'submit');
    const answerCall1 = captured.find((c) => c.pathname.endsWith('/questions/answer'));
    assert.ok(answerCall1);
    assert.equal(answerCall1.method, 'POST');
    assert.deepEqual(JSON.parse(answerCall1.bodyText!), {
      key: 'pq-1',
      action: 'submit',
      answers: { env_choice: ['staging'] },
      requestId: answerReqId1,
    });

    const answerReqId2 = randomUUID();
    await runCli(
      'answer',
      sidAppr,
      'pq-1',
      '--answers-json',
      '{"env_choice":["dev"]}',
      '--request-id',
      answerReqId2,
      '--json',
    );
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.method, 'POST');
    assert.deepEqual(JSON.parse(captured[0]!.bodyText!), {
      key: 'pq-1',
      action: 'submit',
      answers: { env_choice: ['dev'] },
      requestId: answerReqId2,
    });

    // 4b. pier answer --skip
    const skipReqId = randomUUID();
    const skipOut = (await runCli(
      'answer',
      sidAppr,
      'pq-1',
      '--skip',
      '--request-id',
      skipReqId,
      '--json',
    )) as { key: string; action: string };
    assert.equal(skipOut.key, 'pq-1');
    assert.equal(skipOut.action, 'skip');
    assert.deepEqual(JSON.parse(captured[0]!.bodyText!), {
      key: 'pq-1',
      action: 'skip',
      requestId: skipReqId,
    });

    // Error propagation check: stale question ID returns PierClientError 409 question_stale
    await assert.rejects(
      () =>
        runCli(
          'answer',
          sidAppr,
          'pq-missing',
          '--answers-json',
          '{"env_choice":["dev"]}',
          '--json',
        ),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 409 && err.code === 'question_stale',
    );

    // 5. pier permission <session> --list --json AND pier permission <session> auto --json
    const permListOut = (await runCli('permission', sidAppr, '--list', '--json')) as {
      sessionId: string;
      modes: PermissionMode[];
    };
    assert.equal(permListOut.modes.length, 3);
    assert.equal(captured[0]!.method, 'GET');
    assert.equal(
      captured[0]!.pathname,
      `/api/sessions/${encodeURIComponent(sidAppr)}/permission-modes`,
    );

    const permSetOut = (await runCli('permission', sidAppr, 'auto', '--json')) as {
      sessionId: string;
      permissionMode: string;
    };
    assert.equal(permSetOut.permissionMode, 'auto');
    assert.equal(captured[0]!.method, 'POST');
    assert.equal(
      captured[0]!.pathname,
      `/api/sessions/${encodeURIComponent(sidAppr)}/permission-mode`,
    );
    assert.deepEqual(JSON.parse(captured[0]!.bodyText!), { mode: 'auto' });

    // Error propagation check: unsupported permission mode returns PierClientError 409
    await assert.rejects(
      () => runCli('permission', sidAppr, 'nonexistent-mode', '--json'),
      (err: unknown) =>
        err instanceof PierClientError &&
        err.status === 409 &&
        err.code === 'permission_mode_unavailable',
    );

    // 6. pier models codex --json (efforts + exhausted/resetsAt) AND pier models --session <id> --json
    const agentModelsOut = (await runCli('models', 'codex', '--json')) as {
      agent: string;
      provider: string;
      exhausted: boolean;
      resetsAt?: string;
      models: Array<{ id: string; efforts: Array<{ id: string }> }>;
    };
    assert.equal(agentModelsOut.agent, 'codex');
    assert.equal(agentModelsOut.provider, 'native');
    assert.equal(agentModelsOut.exhausted, true);
    assert.equal(agentModelsOut.resetsAt, resetsAt);
    assert.deepEqual(
      agentModelsOut.models[0]!.efforts.map((e) => e.id),
      ['low', 'medium', 'high'],
    );
    assert.ok(
      captured.some((c) => c.method === 'GET' && c.pathname === '/api/sources/codex/create-models'),
    );
    assert.ok(captured.some((c) => c.method === 'GET' && c.pathname === '/api/create/catalog'));

    const sessionModelsOut = (await runCli('models', '--session', sidAppr, '--json')) as {
      sessionId: string;
      models: Array<{ id: string }>;
    };
    assert.equal(sessionModelsOut.sessionId, sidAppr);
    assert.equal(sessionModelsOut.models[0]!.id, 'gpt-5-codex');
    assert.equal(captured[0]!.method, 'GET');
    assert.equal(captured[0]!.pathname, `/api/sessions/${encodeURIComponent(sidAppr)}/models`);

    // 6b. pier models (no args -> GET /api/create/catalog with channel exhaustion)
    const catalogModelsOut = (await runCli('models', '--json')) as {
      channels: Array<{ agent: string; providerId: string; exhausted: boolean; resetsAt?: string }>;
    };
    const codexNative = catalogModelsOut.channels.find(
      (ch) => ch.agent === 'codex' && ch.providerId === 'native',
    );
    assert.ok(codexNative);
    assert.equal(codexNative.exhausted, true);
    assert.equal(codexNative.resetsAt, resetsAt);
    assert.equal(captured[0]!.method, 'GET');
    assert.equal(captured[0]!.pathname, '/api/create/catalog');

    // 7. pier attention --json, --dismiss, and --restore <id> --json
    const attentionOut = (await runCli('attention', '--json')) as {
      total: number;
      items: Array<{ sessionId?: string; reason: string }>;
    };
    assert.ok(attentionOut.items.some((item) => item.sessionId === sidAppr));
    assert.ok(attentionOut.items.some((item) => item.sessionId === sidFail));
    assert.equal(captured[0]!.method, 'GET');
    assert.equal(captured[0]!.pathname, '/api/attention');

    await runCli('attention', '--dismiss', sidFail, '--at', '2026-12-22T10:03:00.000Z', '--json');
    assert.equal(captured[0]!.method, 'POST');
    assert.equal(captured[0]!.pathname, '/api/attention/dismiss');

    const restoreOut = (await runCli('attention', '--restore', sidFail, '--json')) as {
      restored: string[];
      dismissals: Record<string, string>;
    };
    assert.deepEqual(restoreOut.restored, [sidFail]);
    assert.equal(restoreOut.dismissals[sidFail], undefined);
    assert.equal(captured[0]!.method, 'POST');
    assert.equal(captured[0]!.pathname, '/api/attention/restore');
    assert.deepEqual(JSON.parse(captured[0]!.bodyText!), { sessionIds: [sidFail] });

    // 8. pier devices (backwards-compatible default listing), rename & prune-offline
    const devicesListOut = (await runCli('devices')) as {
      devices: Array<{ id: string; name: string }>;
    };
    assert.ok(devicesListOut.devices.some((d) => d.id === devRenameId));
    assert.equal(captured[0]!.method, 'GET');
    assert.equal(captured[0]!.pathname, '/api/devices');

    const renameOut = (await runCli(
      'devices',
      'rename',
      devRenameId,
      'Primary Workstation',
      '--json',
    )) as { id: string; name: string };
    assert.deepEqual(renameOut, { id: devRenameId, name: 'Primary Workstation' });
    assert.equal(captured[0]!.method, 'PATCH');
    assert.equal(captured[0]!.pathname, `/api/devices/${devRenameId}`);
    assert.deepEqual(JSON.parse(captured[0]!.bodyText!), { name: 'Primary Workstation' });

    // Error propagation check: unknown device UUID returns 404 device_not_found
    await assert.rejects(
      () => runCli('devices', 'rename', randomUUID(), 'Ghost', '--json'),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 404 && err.code === 'device_not_found',
    );

    // Guard check: prune-offline without --yes rejects locally without hitting HTTP
    await assert.rejects(() => runCli('devices', 'prune-offline', '--json'), /--yes/);
    assert.equal(captured.length, 0);

    const pruneOut = (await runCli(
      'devices',
      'prune-offline',
      '--days',
      '7',
      '--yes',
      '--json',
    )) as { removed: string[] };
    assert.deepEqual(pruneOut, { removed: [devStaleId] });
    assert.equal(captured[0]!.method, 'DELETE');
    assert.equal(captured[0]!.pathname, '/api/devices/offline');
    assert.equal(captured[0]!.search, '?maxAgeDays=7');

    // 9. pier restart --yes --json (verifies empty POST body, 202 payload, and 409 restart_in_progress propagation)
    await assert.rejects(() => runCli('restart', '--json'), /--yes/);
    assert.equal(captured.length, 0);

    const restartOut = (await runCli('restart', '--yes', '--json')) as {
      restarting: boolean;
      expectedReturnSec: number;
    };
    assert.equal(restartOut.restarting, true);
    assert.equal(typeof restartOut.expectedReturnSec, 'number');
    assert.equal(captured[0]!.method, 'POST');
    assert.equal(captured[0]!.pathname, '/api/workspace/restart');
    assert.equal(captured[0]!.bodyText, undefined);
    assert.equal(captured[0]!.contentType, null);
    assert.equal(captured[0]!.status, 202);

    // Wait a tick for setImmediate triggerRestart
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(restartTriggered, 1);

    // Second immediate restart must surface HTTP 409 PierClientError cleanly
    await assert.rejects(
      () => runCli('restart', '--yes', '--json'),
      (err: unknown) => err instanceof PierClientError && err.status === 409,
    );
  } finally {
    await app.close();
    quotaExhaustions.close();
    await deviceStore.close();
    await journal.close();
    await rm(stateDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PierError, type Detail, type Session } from '@ai-pier/core';
import {
  buildDiagnosticBundle,
  formatDiagnosticMarkdown,
  type DiagnosticBundle,
  type DiagnosticPluginInfo,
  type DiagnosticRuntimeBrokerInfo,
  type DiagnosticRuntimeInfo,
  type DiagnosticUplinkErrorInfo,
} from '../diagnostic-bundle.ts';
import { sanitizeConnectionOrigin } from '../device-connection-error.ts';
import { readDiagnosticPromptPrefix } from '../permission-defaults.ts';
import { readUpgrade, type UpgradeState } from '../upgrade-state.ts';
import type { ServerContext } from '../server.ts';

export const diagnosticBundleRequestSchema = z.strictObject({
  sessionId: z.string().trim().min(1).max(200).optional(),
  requestId: z.string().trim().min(1).max(128).optional(),
  errorMessage: z.string().max(1000).optional(),
});

export interface DiagnosticBundleResponse {
  bundle: DiagnosticBundle;
  markdown: string;
  generatedAt: string;
  redacted: true;
}

function safeReadUpgrade(stateDir: string): UpgradeState | undefined {
  try {
    return readUpgrade(stateDir);
  } catch {
    return undefined;
  }
}

async function collectAdminPlugins(context: ServerContext): Promise<DiagnosticPluginInfo[]> {
  const failures = await context.collectPluginFailures().catch(() => []);
  if (context.pluginManagement) {
    try {
      const inventory = await context.pluginManagement(undefined, failures);
      const installed = inventory.plugins
        .filter((entry) => entry.installed || entry.active || entry.issue)
        .map(
          (entry): DiagnosticPluginInfo => ({
            id: entry.name,
            ...(entry.version && { version: entry.version }),
            enabled: entry.enabled,
            active: entry.active,
            ...(entry.issue?.error && { failure: entry.issue.error }),
          }),
        );
      const seen = new Set(installed.map((item) => item.id));
      for (const failure of failures) {
        const id = failure.id ?? failure.module;
        if (seen.has(id)) continue;
        seen.add(id);
        installed.push({ id, active: false, failure: failure.error });
      }
      return installed;
    } catch {
      /* fall through to loaded registry + failures */
    }
  }
  const byId = new Map<string, DiagnosticPluginInfo>();
  for (const id of context.registry.loadedIds()) {
    byId.set(id, { id, active: true });
  }
  for (const failure of failures) {
    const id = failure.id ?? failure.module;
    const prev = byId.get(id);
    byId.set(id, { ...(prev ?? { id, active: false }), failure: failure.error });
  }
  return [...byId.values()];
}

async function collectAdminRuntimes(context: ServerContext): Promise<DiagnosticRuntimeInfo[]> {
  const runtimeFailures = context.collectRuntimeFailures();
  if (context.runtimeManagement) {
    try {
      const inventory = await context.runtimeManagement(undefined, runtimeFailures);
      const list = inventory.entries
        .filter((entry) => entry.installed || entry.active || entry.issue)
        .map((entry): DiagnosticRuntimeInfo => {
          const isWarning = entry.issue?.severity === 'warning';
          const isFailure = Boolean(entry.issue && !isWarning);
          return {
            agent: entry.id,
            ...(entry.packageSpec && { package: entry.packageSpec }),
            ...(entry.version && { version: entry.version }),
            active: entry.active,
            ...(isFailure && { degraded: true, failure: entry.issue!.error }),
            ...(isWarning && { warning: entry.issue!.error }),
          };
        });
      const seen = new Set(list.map((item) => item.agent));
      for (const failure of runtimeFailures) {
        const agent = failure.id ?? failure.module ?? 'unknown';
        if (seen.has(agent)) continue;
        seen.add(agent);
        list.push({ agent, active: false, degraded: true, failure: failure.error });
      }
      return list;
    } catch {
      /* fall through to active runtime sources + startup failures */
    }
  }
  const byAgent = new Map<string, DiagnosticRuntimeInfo>();
  for (const source of context.service.runtimeSources()) {
    byAgent.set(source.id, { agent: source.id, active: true });
  }
  for (const failure of runtimeFailures) {
    const agent = failure.id ?? failure.module ?? 'unknown';
    const prev = byAgent.get(agent);
    byAgent.set(agent, {
      ...(prev ?? { agent, active: false }),
      degraded: true,
      failure: failure.error,
    });
  }
  return [...byAgent.values()];
}

async function collectAdminRuntimeBroker(
  context: ServerContext,
): Promise<DiagnosticRuntimeBrokerInfo> {
  if (!context.runtimeBroker) {
    return {
      running: false,
      hosted: false,
      hostVersion: context.serverVersion,
      pendingUpgrade: false,
      reloadRecommended: false,
      activeSessions: 0,
      activeOperations: 0,
      blockingSessionCount: 0,
    };
  }
  try {
    const status = await context.runtimeBroker.status();
    return {
      running: status.running,
      hosted: status.hosted,
      ...(status.brokerVersion && { brokerVersion: status.brokerVersion }),
      hostVersion: status.hostVersion ?? context.serverVersion,
      pendingUpgrade: status.pendingUpgrade,
      reloadRecommended: status.reloadRecommended,
      activeSessions: status.activeSessions,
      activeOperations: status.activeOperations,
      blockingSessionCount: status.blockingSessions.length,
      ...(status.blockingRuntimes.length > 0 && {
        blockingRuntimes: status.blockingRuntimes.map((item) => `${item.agent}(${item.reason})`),
      }),
    };
  } catch (error) {
    return {
      running: false,
      hosted: true,
      hostVersion: context.serverVersion,
      pendingUpgrade: false,
      reloadRecommended: false,
      activeSessions: 0,
      activeOperations: 0,
      blockingSessionCount: 0,
      error: error instanceof Error ? error.message : 'runtime_broker_status_failed',
    };
  }
}

export function registerDiagnosticBundleRoutes(api: FastifyInstance, context: ServerContext) {
  api.post(
    '/system/diagnostics/bundle',
    { bodyLimit: 16 * 1024 },
    async (req): Promise<DiagnosticBundleResponse> => {
      if (context.shareGrants.has(req)) {
        throw new PierError('share_scope_denied', '当前分享权限不支持导出诊断信息。', 403);
      }
      const principal = context.principals.get(req);
      if (!principal) {
        throw new PierError('unauthorized', '请先完成身份认证。', 401);
      }

      const parsed = diagnosticBundleRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new PierError('invalid_request', '诊断请求参数无效。', 400);
      }
      const { sessionId, requestId, errorMessage } = parsed.data;
      const isAdmin = principal.role === 'admin';

      let focusedSessions: (Detail | Session)[] = [];
      let sessionLookupError: string | undefined;

      if (sessionId) {
        if (!isAdmin) {
          await context.authorizePrincipalSession(principal, 'read', sessionId, req);
        }
        try {
          const detail = await context.detailForRequest(
            req,
            await context.events.read(sessionId, () =>
              context.service.read(sessionId, { recentTurns: 1, toolBodies: 'on-demand' }),
            ),
          );
          focusedSessions = [detail];
        } catch (error) {
          if (error instanceof PierError) {
            sessionLookupError = `${error.code} (${error.status})`;
          } else {
            sessionLookupError = error instanceof Error ? error.name : 'session_read_failed';
          }
          try {
            const catalog = await context.filterCatalogForPrincipal(
              await context.directory.read(),
              principal,
              { includeHidden: true },
            );
            const summary = catalog.sessions.find((item) => item.id === sessionId);
            if (summary) focusedSessions = [summary];
          } catch {
            /* keep lookupError only */
          }
        }
      }

      const joined = context.hub ? await context.hub.store.joined() : undefined;
      const role: 'hub' | 'node' = joined ? 'node' : 'hub';
      const connection = joined ? (context.node?.status() ?? 'disconnected') : undefined;
      const hubLastError = isAdmin && joined ? context.node?.lastConnectionError() : undefined;
      const online = joined ? connection === 'connected' : true;

      let deviceCount: number | undefined;
      let onlineDeviceCount: number | undefined;
      let uplinkErrors: DiagnosticUplinkErrorInfo[] | undefined;
      let plugins: DiagnosticPluginInfo[] | undefined;
      let runtimes: DiagnosticRuntimeInfo[] | undefined;
      let runtimeBroker: DiagnosticRuntimeBrokerInfo | undefined;
      let upgradeState: UpgradeState | undefined;

      if (isAdmin) {
        const [devices, adminPlugins, adminRuntimes, brokerInfo, uplinks] = await Promise.all([
          context.hub ? context.hub.store.list().catch(() => []) : Promise.resolve([]),
          collectAdminPlugins(context),
          collectAdminRuntimes(context),
          collectAdminRuntimeBroker(context),
          context.uplinkManager
            ? context.uplinkManager.listSummaries().catch((error) => {
                req.log.warn(
                  { error: error instanceof Error ? error.message : String(error) },
                  'pier.diagnostics.uplinks_read_failed',
                );
                return [];
              })
            : Promise.resolve([]),
        ]);
        if (context.hub) {
          deviceCount = devices.length;
          onlineDeviceCount = devices.filter((device) => context.hub!.online(device.id)).length;
        }
        const failedUplinks: DiagnosticUplinkErrorInfo[] = [];
        for (const item of uplinks) {
          if (!item.lastError) continue;
          failedUplinks.push({
            id: item.id,
            ...(item.name && { name: item.name }),
            origin: sanitizeConnectionOrigin(item.origin) ?? item.origin,
            connection: item.connection,
            lastError: item.lastError,
          });
        }
        if (failedUplinks.length > 0) uplinkErrors = failedUplinks;
        plugins = adminPlugins;
        runtimes = adminRuntimes;
        runtimeBroker = brokerInfo;
        upgradeState = safeReadUpgrade(context.journal.directory);
      }

      const bundle = await buildDiagnosticBundle({
        stateDir: isAdmin ? context.journal.directory : undefined,
        sessionId,
        requestId,
        errorMessage,
        scope: isAdmin ? 'admin' : 'user',
        includeLogs: isAdmin,
        daemonInfo: {
          version: context.serverVersion,
          role,
          online,
          ...(connection && { connection }),
          ...(hubLastError && { hubLastError }),
          ...(uplinkErrors && { uplinkErrors }),
          daemonReachable: true,
          ...(deviceCount !== undefined && { deviceCount }),
          ...(onlineDeviceCount !== undefined && { onlineDeviceCount }),
        },
        sessions: focusedSessions,
        sessionLookupError,
        plugins,
        runtimes,
        runtimeBroker,
        upgradeState,
      });

      const promptPrefix = readDiagnosticPromptPrefix(context.journal.directory);
      return {
        bundle,
        markdown: formatDiagnosticMarkdown(bundle, { promptPrefix }),
        generatedAt: bundle.generatedAt,
        redacted: true,
      };
    },
  );
}

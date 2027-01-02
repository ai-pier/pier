import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import {
  filterAuthorizedChoices,
  filterAuthorizedInboxItems,
  loadRequestAclContext,
  type RequestAclContext,
} from '../acl-filter.ts';
import { captureRecoverableSubject, resolveOwnerId } from '../identity.ts';
import type {
  CaptainBootstrapDigestEntry,
  CaptainBootstrapResponse,
  CaptainDecisionCard,
  CaptainDecisionSeverity,
  CaptainDigestActor,
  CaptainDigestEntry,
  CaptainInstance,
  CaptainRunningMatterSummary,
} from '../model.ts';
import { cleanMarkdownText } from '../markdown-text.ts';
import { buildCaptainRunningMattersSummary, loadCaptainOverviewState } from '../overview-state.ts';
import { evaluateCaptainScope } from '../scope.ts';
import type { CaptainService } from '../service.ts';
import { inboxItemToDecisionCard, isActionableOpenDecision } from '../triage-pipeline.ts';

const SEVERITY_ORDER: Readonly<Record<CaptainDecisionSeverity, number>> = {
  urgent: 0,
  decision: 1,
  attention: 2,
};

function normalizeEtagToken(token: string): string {
  const trimmed = token.trim();
  const withoutWeak = trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
  if (withoutWeak.startsWith('"') && withoutWeak.endsWith('"') && withoutWeak.length >= 2) {
    return withoutWeak.slice(1, -1);
  }
  return withoutWeak;
}

function matchesIfNoneMatch(headerValue: string | string[] | undefined, etag: string): boolean {
  if (!headerValue) return false;
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  const target = normalizeEtagToken(etag);
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed === '*') return true;
    if (normalizeEtagToken(trimmed) === target) return true;
  }
  return false;
}

async function filterAuthorizedDigestEntries(params: {
  acl: RequestAclContext;
  captainById: ReadonlyMap<string, CaptainInstance>;
  entries: readonly CaptainDigestEntry[];
}): Promise<CaptainDigestEntry[]> {
  const { acl, captainById, entries } = params;
  const out: CaptainDigestEntry[] = [];
  for (const entry of entries) {
    const captain = captainById.get(entry.captainId);
    if (!captain || captain.scopeCorrupted) continue;
    if (entry.matterId) {
      const ancestors = acl.ancestorIdsByMatter.get(entry.matterId) ?? [];
      const decision = evaluateCaptainScope(
        captain.scope,
        entry.matterId,
        ancestors,
        captain.scopeCorrupted,
      );
      if (decision.isolated) continue;
      if (acl.topologyAvailable && !acl.authorizedMatterIds.has(entry.matterId)) continue;
    }
    if (entry.sessionId && !(await acl.canReadSession(entry.sessionId))) {
      continue;
    }
    out.push(entry);
  }
  return out;
}

async function buildRunningMattersAndCount(params: {
  service: CaptainService;
  req: unknown;
  captain: CaptainInstance | null;
  acl: RequestAclContext;
}): Promise<{ managedMatterCount: number; runningMatters: CaptainRunningMatterSummary[] }> {
  const { service, req, captain, acl } = params;
  if (!captain || captain.scopeCorrupted) {
    return { managedMatterCount: 0, runningMatters: [] };
  }

  let scopedAuthorizedCount = 0;
  if (acl.topologyAvailable) {
    for (const matterId of acl.authorizedMatterIds) {
      const ancestors = acl.ancestorIdsByMatter.get(matterId) ?? [];
      const scopeDecision = evaluateCaptainScope(
        captain.scope,
        matterId,
        ancestors,
        captain.scopeCorrupted,
      );
      if (scopeDecision.visibleDownstream) {
        scopedAuthorizedCount++;
      }
    }
  }

  if (service.host.workspace().sessionGroupingPluginId !== 'matters') {
    return { managedMatterCount: scopedAuthorizedCount, runningMatters: [] };
  }

  const subject = captureRecoverableSubject(service.host, req);
  try {
    const overviewState = await loadCaptainOverviewState(
      service,
      { captain, subject, request: req },
      { includeOpenInboxCounts: false },
    );
    if (!overviewState.workspaceLoaded) {
      return { managedMatterCount: scopedAuthorizedCount, runningMatters: [] };
    }
    return buildCaptainRunningMattersSummary(overviewState);
  } catch (error) {
    console.warn(
      '[pier.captain] Bootstrap running-matters overview degraded:',
      error instanceof Error ? error.message : String(error),
    );
    return { managedMatterCount: scopedAuthorizedCount, runningMatters: [] };
  }
}

function resolveLocalTodayStartIso(rawDigestSince?: string): string {
  if (rawDigestSince?.trim()) {
    const parsed = Date.parse(rawDigestSince.trim());
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).toISOString();
}

function resolveDigestLimit(rawLimit?: string): number {
  if (!rawLimit?.trim()) return 50;
  const parsed = Number.parseInt(rawLimit.trim(), 10);
  if (!Number.isFinite(parsed)) return 50;
  return Math.max(1, Math.min(200, parsed));
}

const ACTION_DIGEST_ACTORS: readonly CaptainDigestActor[] = ['user', 'captain'];

function toBootstrapDigestEntry(entry: CaptainDigestEntry): CaptainBootstrapDigestEntry {
  return {
    id: entry.id,
    ...(entry.matterId && { matterId: entry.matterId }),
    ...(entry.matterTitle && { matterTitle: entry.matterTitle }),
    ...(entry.sessionId && { sessionId: entry.sessionId }),
    title: cleanMarkdownText(entry.title) || entry.title,
    summary: cleanMarkdownText(entry.summary) || entry.summary,
    kind: entry.kind,
    actor: entry.actor,
    action: entry.action,
    ...(entry.basis && { basis: entry.basis }),
    ...(entry.outcome && { outcome: entry.outcome }),
    createdAt: entry.createdAt,
  };
}

interface ScopedDigestWindow {
  entries: CaptainBootstrapDigestEntry[];
  totalCount: number;
  unseenCount: number;
  needsLook: boolean;
  hasMore: boolean;
}

async function resolveScopedDigestWindow(params: {
  service: CaptainService;
  req: unknown;
  ownerId: string;
  captain: CaptainInstance | null;
  captainById: ReadonlyMap<string, CaptainInstance>;
  acl: RequestAclContext;
  digestSince: string;
  limit: number;
  actors?: readonly CaptainDigestActor[];
  rawInitial: readonly CaptainDigestEntry[];
  stats: { total: number; unseenCount: number; needsLook: boolean };
}): Promise<ScopedDigestWindow> {
  const {
    service,
    req,
    ownerId,
    captain,
    captainById,
    acl,
    digestSince,
    limit,
    actors,
    rawInitial,
    stats,
  } = params;

  const authorizedInitial = await filterAuthorizedDigestEntries({
    acl,
    captainById,
    entries: rawInitial,
  });

  let totalCount = authorizedInitial.length;
  let unseenCount = authorizedInitial.filter((entry) => !entry.seen).length;
  let needsLook = authorizedInitial.some((entry) => entry.needsLook && !entry.seen);
  let visibleEntries = authorizedInitial;

  if (stats.total > rawInitial.length) {
    const principalRole = service.host.getRequestPrincipal(req)?.role;
    const hasDigestRestrictions =
      authorizedInitial.length < rawInitial.length ||
      (captain?.scope.isolatedGroupIds.length ?? 0) > 0 ||
      principalRole !== 'admin';
    if (!hasDigestRestrictions) {
      totalCount = stats.total;
      unseenCount = stats.unseenCount;
      needsLook = stats.needsLook;
    } else {
      // Paginate through all matching today's digest rows in bounded batches (500/page)
      // using keyset cursor so restricted principals get exact counts even above 1000 rows.
      const PAGE_SIZE = 500;
      let count = 0;
      let unseen = 0;
      let anyNeedsLook = false;
      const visible: CaptainDigestEntry[] = [];
      let cursor: { createdAt: string; id: string } | undefined;

      while (true) {
        const batch = await service.store.listDigestEntries({
          ownerId,
          ...(captain && { captainId: captain.id }),
          since: digestSince,
          ...(actors && { actors }),
          limit: PAGE_SIZE,
          ...(cursor && { before: cursor }),
        });
        if (batch.length === 0) break;

        const authorizedBatch = await filterAuthorizedDigestEntries({
          acl,
          captainById,
          entries: batch,
        });
        count += authorizedBatch.length;
        for (const entry of authorizedBatch) {
          if (!entry.seen) {
            unseen += 1;
            if (entry.needsLook) anyNeedsLook = true;
          }
          if (visible.length < limit) {
            visible.push(entry);
          }
        }

        if (batch.length < PAGE_SIZE) break;
        const last = batch[batch.length - 1]!;
        cursor = { createdAt: last.createdAt, id: last.id };
      }

      totalCount = count;
      unseenCount = unseen;
      needsLook = anyNeedsLook;
      visibleEntries = visible;
    }
  }

  const entries = visibleEntries.map(toBootstrapDigestEntry);
  return {
    entries,
    totalCount,
    unseenCount,
    needsLook,
    hasMore: totalCount > entries.length,
  };
}

export function registerCaptainBootstrapRoutes(
  api: FastifyInstance,
  service: CaptainService,
): void {
  api.get<{ Querystring: { captainId?: string; digestSince?: string; digestLimit?: string } }>(
    '/plugins/captain/bootstrap',
    async (req, reply) => {
      const workspaceId = service.host.workspace().id;
      const ownerId = resolveOwnerId(service.host, req);
      const digestSince = resolveLocalTodayStartIso(req.query.digestSince);
      const digestLimit = resolveDigestLimit(req.query.digestLimit);

      await service.reconciler.ensureRecentlyReconciled().catch((error) => {
        console.warn(
          '[pier.captain] Bootstrap open-inbox reconciliation degraded:',
          error instanceof Error ? error.message : String(error),
        );
      });

      const [captains, pref, storeRevision] = await Promise.all([
        service.store.listCaptains({ workspaceId, ownerId }),
        service.store.getPreference(workspaceId, ownerId),
        service.store.getRevision(),
      ]);

      const captainById = new Map(captains.map((c) => [c.id, c]));
      let captain: CaptainInstance | null = null;
      if (req.query.captainId) {
        const requested = captainById.get(req.query.captainId);
        if (!requested) {
          throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
        }
        captain = requested;
      } else {
        captain =
          (pref?.defaultCaptainId ? captainById.get(pref.defaultCaptainId) : undefined) ??
          captains[0] ??
          null;
      }

      const [
        acl,
        rawOpenItems,
        rawDigestEntries,
        digestStats,
        rawActionDigestEntries,
        actionDigestStats,
        policies,
        rawPendingChoices,
      ] = await Promise.all([
        loadRequestAclContext(service.host, req),
        service.store.listInboxItems({
          ownerId,
          ...(captain && { captainId: captain.id }),
          state: 'open',
          verdict: 'decision',
          limit: 200,
        }),
        service.store.listDigestEntries({
          ownerId,
          ...(captain && { captainId: captain.id }),
          since: digestSince,
          limit: digestLimit,
        }),
        service.store.countDigestEntries({
          ownerId,
          ...(captain && { captainId: captain.id }),
          since: digestSince,
        }),
        service.store.listDigestEntries({
          ownerId,
          ...(captain && { captainId: captain.id }),
          since: digestSince,
          actors: ACTION_DIGEST_ACTORS,
          limit: digestLimit,
        }),
        service.store.countDigestEntries({
          ownerId,
          ...(captain && { captainId: captain.id }),
          since: digestSince,
          actors: ACTION_DIGEST_ACTORS,
        }),
        service.store.listTriagePolicies({
          ownerSubject: ownerId,
          ...(captain && { captainId: captain.id }),
          includeGlobal: true,
        }),
        captain
          ? service.store.listChoices({
              captainId: captain.id,
              state: 'pending',
            })
          : Promise.resolve([]),
      ]);

      const choices = filterAuthorizedChoices({
        acl,
        captainById,
        choices: rawPendingChoices,
      });

      const [authorizedOpenItems, allDigestWindow, actionDigestWindow, matterSummary] =
        await Promise.all([
          filterAuthorizedInboxItems({
            acl,
            captainById,
            items: rawOpenItems,
            checkMutedForOpen: true,
          }),
          resolveScopedDigestWindow({
            service,
            req,
            ownerId,
            captain,
            captainById,
            acl,
            digestSince,
            limit: digestLimit,
            rawInitial: rawDigestEntries,
            stats: digestStats,
          }),
          resolveScopedDigestWindow({
            service,
            req,
            ownerId,
            captain,
            captainById,
            acl,
            digestSince,
            limit: digestLimit,
            actors: ACTION_DIGEST_ACTORS,
            rawInitial: rawActionDigestEntries,
            stats: actionDigestStats,
          }),
          buildRunningMattersAndCount({
            service,
            req,
            captain,
            acl,
          }),
        ]);

      const decisions: CaptainDecisionCard[] = authorizedOpenItems
        .filter(isActionableOpenDecision)
        .map((item) => inboxItemToDecisionCard(item))
        .sort((a, b) => {
          const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
          if (sevDiff !== 0) return sevDiff;
          return b.createdAt.localeCompare(a.createdAt);
        });

      const latestSummary = allDigestWindow.entries[0]?.summary;

      const bodyWithoutRevision: Omit<CaptainBootstrapResponse, 'revision'> = {
        captain,
        captains,
        managedMatterCount: matterSummary.managedMatterCount,
        decisions,
        runningMatters: matterSummary.runningMatters,
        digest: {
          todayCount: allDigestWindow.totalCount,
          hasMore: allDigestWindow.hasMore,
          needsLook: allDigestWindow.needsLook,
          unseenCount: allDigestWindow.unseenCount,
          ...(latestSummary && { latestSummary }),
          entries: allDigestWindow.entries,
          actionCount: actionDigestWindow.totalCount,
          hasMoreActions: actionDigestWindow.hasMore,
          actionEntries: actionDigestWindow.entries,
        },
        policies,
        choices,
      };

      const digestHash = createHash('sha256')
        .update(JSON.stringify(bodyWithoutRevision))
        .digest('hex')
        .slice(0, 12);
      const revision = `${storeRevision}-${digestHash}`;
      const etag = `"${revision}"`;

      reply.header('ETag', etag);
      reply.header('Cache-Control', 'no-cache');

      if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
        reply.code(304);
        return reply.send();
      }

      const payload: CaptainBootstrapResponse = {
        revision,
        ...bodyWithoutRevision,
      };
      return payload;
    },
  );

  api.get<{ Querystring: { captainId?: string } }>('/plugins/captain/policies', async (req) => {
    const policies = await service.inbox.listTriagePolicies(req, req.query.captainId);
    return { policies };
  });

  api.delete<{ Params: { id: string } }>('/plugins/captain/policies/:id', async (req) => {
    const deleted = await service.inbox.deleteTriagePolicy(req, req.params.id);
    return { ok: true, deleted };
  });
}

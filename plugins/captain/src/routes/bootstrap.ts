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
  CaptainDigestEntry,
  CaptainInstance,
  CaptainRunningMatterSummary,
} from '../model.ts';
import { cleanMarkdownText } from '../markdown-text.ts';
import { sanitizeProjectionText } from '../redaction.ts';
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
  let candidates: Awaited<
    ReturnType<CaptainService['matters']['queryRoutingEvidence']>
  >['candidates'] = [];
  try {
    const evidence = await service.matters.queryRoutingEvidence({
      subject,
      scope: captain.scope,
      limit: 20,
    });
    candidates = evidence.candidates;
  } catch (error) {
    console.warn(
      '[pier.captain] Bootstrap matters evidence degraded:',
      error instanceof Error ? error.message : String(error),
    );
    return { managedMatterCount: scopedAuthorizedCount, runningMatters: [] };
  }

  const runningMatters: CaptainRunningMatterSummary[] = [];
  for (const cand of candidates) {
    const ancestors = acl.ancestorIdsByMatter.get(cand.matterId) ?? [];
    const scopeDecision = evaluateCaptainScope(
      captain.scope,
      cand.matterId,
      ancestors,
      captain.scopeCorrupted,
    );
    if (!scopeDecision.visibleDownstream) continue;
    if (acl.topologyAvailable && !acl.authorizedMatterIds.has(cand.matterId)) continue;

    let coordinatorSessionId: string | undefined;
    if (
      cand.activeCoordinatorSessionId &&
      (await acl.canReadSession(cand.activeCoordinatorSessionId))
    ) {
      coordinatorSessionId = cand.activeCoordinatorSessionId;
    }

    const state: 'running' | 'waiting' | 'idle' =
      cand.status === 'running' ? 'running' : cand.status === 'waiting' ? 'waiting' : 'idle';
    const summary = sanitizeProjectionText(cand.summary, 160, '');
    runningMatters.push({
      matterId: cand.matterId,
      title: sanitizeProjectionText(cand.title, 80, cand.matterId),
      ...(coordinatorSessionId && { coordinatorSessionId }),
      state,
      ...(summary && { summary }),
      updatedAt: captain.updatedAt,
    });
  }

  const stateRank = (s: 'running' | 'waiting' | 'idle'): number =>
    s === 'running' ? 0 : s === 'waiting' ? 1 : 2;
  runningMatters.sort((a, b) => stateRank(a.state) - stateRank(b.state));

  return {
    managedMatterCount: Math.max(scopedAuthorizedCount, runningMatters.length),
    runningMatters,
  };
}

export function registerCaptainBootstrapRoutes(
  api: FastifyInstance,
  service: CaptainService,
): void {
  api.get<{ Querystring: { captainId?: string } }>(
    '/plugins/captain/bootstrap',
    async (req, reply) => {
      const workspaceId = service.host.workspace().id;
      const ownerId = resolveOwnerId(service.host, req);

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

      const [acl, rawOpenItems, rawDigestEntries, policies, rawPendingChoices] = await Promise.all([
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
          limit: 50,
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

      const [authorizedOpenItems, authorizedDigest, matterSummary] = await Promise.all([
        filterAuthorizedInboxItems({
          acl,
          captainById,
          items: rawOpenItems,
          checkMutedForOpen: true,
        }),
        filterAuthorizedDigestEntries({
          acl,
          captainById,
          entries: rawDigestEntries,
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

      const unseenCount = authorizedDigest.filter((entry) => !entry.seen).length;
      const needsLook = authorizedDigest.some((entry) => entry.needsLook && !entry.seen);
      const digestEntries: CaptainBootstrapDigestEntry[] = authorizedDigest.map((entry) => ({
        id: entry.id,
        ...(entry.matterId && { matterId: entry.matterId }),
        ...(entry.matterTitle && { matterTitle: entry.matterTitle }),
        ...(entry.sessionId && { sessionId: entry.sessionId }),
        title: cleanMarkdownText(entry.title) || entry.title,
        summary: cleanMarkdownText(entry.summary) || entry.summary,
        kind: entry.kind,
        createdAt: entry.createdAt,
      }));
      const latestSummary = digestEntries[0]?.summary;

      const bodyWithoutRevision: Omit<CaptainBootstrapResponse, 'revision'> = {
        captain,
        captains,
        managedMatterCount: matterSummary.managedMatterCount,
        decisions,
        runningMatters: matterSummary.runningMatters,
        digest: {
          needsLook,
          unseenCount,
          ...(latestSummary && { latestSummary }),
          entries: digestEntries,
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

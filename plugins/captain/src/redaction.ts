import { isBlockingSessionActivity, isLiveRunningActivity, type Activity } from '@ai-pier/core';
import {
  cleanMarkdownPreservingLinks,
  cleanMarkdownText,
  parseSafeRichTextSegments,
} from './markdown-text.ts';
import {
  CAPTAIN_PROJECTION_SCHEMA_VERSION,
  type CaptainInboxItem,
  type CaptainInstance,
  type CaptainProjectionCaptain,
  type CaptainProjectionPendingItem,
  type CaptainProjectionRecentRoute,
  type CaptainProjectionResponse,
  type CaptainRouteRecord,
} from './model.ts';
import { evaluateCaptainScope } from './scope.ts';

const SECRET_PATTERNS: readonly RegExp[] = [
  /bearer\s+[a-z0-9._~+/=-]{8,}/i,
  /\b(?:sk|pk|ghp|gho|ghu|ghs|glpat|xox[baprs])-[a-z0-9_-]{10,}/i,
  /\beyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b/,
  /-----BEGIN [A-Z ]+PRIVATE KEY-----/,
  /\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*['"]?[^\s'"]{6,}/i,
];

const ABSOLUTE_PATH_PATTERN =
  /(?:\/(?:home|Users|data\d*|var|etc|tmp|opt)\/[^\s"'`]+|[A-Za-z]:\\[^\s"'`]+)/g;

export function containsSensitiveToken(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

export function sanitizeProjectionText(
  raw: string | undefined,
  maxChars: number,
  fallback = '',
): string {
  if (!raw) return fallback;
  const cleaned = cleanMarkdownText(raw);
  const collapsed = cleaned.replace(/\s+/g, ' ').trim();
  if (!collapsed) return fallback;
  if (containsSensitiveToken(collapsed)) {
    return fallback;
  }
  const withoutPaths = collapsed.replace(ABSOLUTE_PATH_PATTERN, '[path]');
  return withoutPaths.length > maxChars ? withoutPaths.slice(0, maxChars - 1) + '…' : withoutPaths;
}

/**
 * Sanitizes decision-card text while preserving safe `https://` / `http://` Markdown
 * links and bare external URLs. Sensitive tokens are redacted fail-closed, and local
 * filesystem paths are only masked in plain-text segments so URL paths stay intact.
 */
export function sanitizeRichCardText(
  raw: string | undefined,
  maxChars: number,
  fallback = '',
): string {
  if (!raw) return fallback;
  const cleaned = cleanMarkdownPreservingLinks(raw);
  const collapsed = cleaned.replace(/\s+/g, ' ').trim();
  if (!collapsed) return fallback;
  if (containsSensitiveToken(collapsed)) {
    return fallback;
  }
  const segments = parseSafeRichTextSegments(collapsed);
  const rebuilt = segments
    .map((seg) => {
      if (seg.kind === 'link') {
        return seg.label === seg.href ? seg.href : `[${seg.label}](${seg.href})`;
      }
      return seg.text.replace(ABSOLUTE_PATH_PATTERN, '[path]');
    })
    .join('');
  if (rebuilt.length <= maxChars) return rebuilt;
  // Avoid slicing through the middle of a Markdown link when truncating.
  let out = '';
  for (const seg of segments) {
    const piece =
      seg.kind === 'link'
        ? seg.label === seg.href
          ? seg.href
          : `[${seg.label}](${seg.href})`
        : seg.text.replace(ABSOLUTE_PATH_PATTERN, '[path]');
    if (out.length + piece.length <= maxChars - 1) {
      out += piece;
      continue;
    }
    if (seg.kind === 'text') {
      const remaining = Math.max(0, maxChars - 1 - out.length);
      out += piece.slice(0, remaining);
    }
    return `${out.trimEnd()}…`;
  }
  return rebuilt;
}

function resolveProjectedCaptainState(
  captain: CaptainInstance,
  activeRoutingCaptainIds: ReadonlySet<string>,
  captainActivityBySessionId?: ReadonlyMap<string, Activity>,
): CaptainProjectionCaptain['state'] {
  if (activeRoutingCaptainIds.has(captain.id)) return 'routing';
  const activity = captain.sessionId
    ? captainActivityBySessionId?.get(captain.sessionId)
    : undefined;
  if (isBlockingSessionActivity(activity)) return 'waiting';
  if (isLiveRunningActivity(activity)) return 'running';
  return 'idle';
}

export function buildCaptainProjection(params: {
  revision: number;
  captains: readonly CaptainInstance[];
  pendingItems: readonly CaptainInboxItem[];
  recentRoutes: readonly CaptainRouteRecord[];
  activeRoutingCaptainIds: ReadonlySet<string>;
  captainActivityBySessionId?: ReadonlyMap<string, Activity>;
  ancestorIdsByMatter: ReadonlyMap<string, readonly string[]>;
  limit: number;
}): CaptainProjectionResponse {
  const {
    revision,
    captains,
    pendingItems,
    recentRoutes,
    activeRoutingCaptainIds,
    captainActivityBySessionId,
    ancestorIdsByMatter,
    limit,
  } = params;
  const captainById = new Map(captains.map((c) => [c.id, c]));

  const projectedCaptains: CaptainProjectionCaptain[] = captains
    .filter((c) => !c.scopeCorrupted)
    .map((c) => ({
      id: c.id,
      name: sanitizeProjectionText(c.name, 64, 'Captain'),
      state: resolveProjectedCaptainState(c, activeRoutingCaptainIds, captainActivityBySessionId),
      sessionId: c.sessionId ?? null,
      agent: c.agent,
      scope: {
        kind: c.scope.kind,
        ...(c.scope.kind === 'groups' && { groupCount: c.scope.groupIds?.length ?? 0 }),
      },
    }));

  const projectedPending: CaptainProjectionPendingItem[] = [];
  for (const item of pendingItems) {
    if (projectedPending.length >= limit) break;
    if (
      item.state !== 'open' ||
      item.verdict !== 'decision' ||
      item.bucket === 'info' ||
      item.bucket === 'filtered'
    ) {
      continue;
    }
    const captain = captainById.get(item.captainId);
    if (!captain || captain.scopeCorrupted) continue;
    if (!(item.sourceKind === 'captain' && !item.matterId)) {
      const ancestors = ancestorIdsByMatter.get(item.matterId) ?? [];
      const decision = evaluateCaptainScope(
        captain.scope,
        item.matterId,
        ancestors,
        captain.scopeCorrupted,
      );
      // Strict boundary: never expose isolated OR muted pending items in open projection.
      if (!decision.visibleUpstream) continue;
    }
    projectedPending.push({
      id: item.id,
      matterId: item.matterId,
      sessionId: item.sessionId,
      title: sanitizeProjectionText(item.matterTitle, 80, 'Matter'),
      summary: sanitizeProjectionText(item.summary, 160, 'Awaiting confirmation.'),
      priority: item.priority,
      waitingSince: item.createdAt,
    });
  }

  const projectedRoutes: CaptainProjectionRecentRoute[] = [];
  for (const route of recentRoutes) {
    if (projectedRoutes.length >= limit) break;
    const captain = captainById.get(route.captainId);
    if (!captain || captain.scopeCorrupted) continue;
    if (route.targetMatterId) {
      const ancestors = ancestorIdsByMatter.get(route.targetMatterId) ?? [];
      const decision = evaluateCaptainScope(
        captain.scope,
        route.targetMatterId,
        ancestors,
        captain.scopeCorrupted,
      );
      if (!decision.visibleDownstream) continue;
    }
    const action: 'existing' | 'created' | 'ambiguous' =
      route.action === 'dispatch_existing'
        ? 'existing'
        : route.action === 'create_matter'
          ? 'created'
          : 'ambiguous';
    const rawLabel =
      route.receipt?.label ??
      (action === 'created'
        ? 'Created matter'
        : action === 'existing'
          ? 'Dispatched to matter'
          : 'Awaiting user choice');
    projectedRoutes.push({
      id: route.id,
      captainId: route.captainId,
      action,
      targetMatterId: route.targetMatterId ?? null,
      targetSessionId: route.targetSessionId ?? null,
      label: sanitizeProjectionText(rawLabel, 80, 'Route update'),
      ts: route.receipt?.ts ?? route.updatedAt,
    });
  }

  return {
    schemaVersion: CAPTAIN_PROJECTION_SCHEMA_VERSION,
    revision,
    captains: projectedCaptains,
    pendingItems: projectedPending,
    recentRoutes: projectedRoutes,
    latestDigest: null,
  };
}

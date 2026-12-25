import {
  PierError,
  compareIsoTimestamps,
  normalizeSourceIssueSeverity,
  sessionRecencyAt,
  type Adapter,
  type CatalogScan,
  type NativeSession,
  type Session,
  type SessionList,
} from './index.ts';
import type { ServiceOwnership } from './session-ownership-service.ts';

/**
 * Upper bound for one runtime's directory enumeration. A hung native runtime
 * or broker RPC must never hold the single catalog scan open indefinitely; the
 * source is skipped with an observable issue and its last published rows stay.
 */
export const catalogSourceTimeoutMs = 20_000;

/**
 * Race one adapter listing against a bounded timer. The adapter contract has no
 * cancellation signal, so the underlying call is detached after timeout but
 * its eventual rejection is handled to keep the process free of unhandled
 * rejections.
 */
function listSourceWithTimeout(
  adapter: Adapter,
  reportIssue: (error: PierError) => void,
  scan: CatalogScan,
  timeoutMs: number,
): Promise<NativeSession[]> {
  const pending = Promise.resolve().then(() => adapter.list(reportIssue, scan));
  pending.catch(() => {
    // The timeout path already reported the source; a late settlement from the
    // detached call must not become an unhandled rejection.
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new PierError(
          'source_timeout',
          '运行时目录枚举超时，已暂时跳过该来源，稍后自动重试。',
          504,
        ),
      );
    }, timeoutMs);
  });
  return Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
}

export interface LocalSessionCatalogResult {
  readonly list: SessionList;
  /** Session IDs explicitly filtered out by visibility or ownership policy during this scan. */
  readonly excludedIds: Set<string>;
}

/** Enumerate all native candidates and track IDs explicitly excluded by visibility or ownership policy. */
export async function collectLocalSessionCatalog(
  bindings: ReadonlyMap<string, Adapter>,
  visible: (session: Pick<NativeSession, 'cwd'>) => boolean,
  summary: (id: string, adapter: Adapter, session: NativeSession) => Session,
  ownership: ServiceOwnership,
  scan: CatalogScan,
  sourceTimeoutMs: number = catalogSourceTimeoutMs,
): Promise<LocalSessionCatalogResult> {
  const sources = [...bindings];
  const results = await Promise.allSettled(
    sources.map(async ([source, adapter]) => {
      const issues: SessionList['issues'] = [];
      const sessions = await listSourceWithTimeout(
        adapter,
        ({ code, message, severity }) => {
          const resolvedSeverity =
            severity ?? (normalizeSourceIssueSeverity(code) === 'warning' ? 'warning' : undefined);
          issues.push({
            agent: adapter.agent,
            code,
            message,
            ...(resolvedSeverity ? { severity: resolvedSeverity } : {}),
          });
        },
        scan,
        sourceTimeoutMs,
      );
      if (new Set(sessions.map((s) => s.nativeId)).size !== sessions.length)
        throw new PierError('duplicate_session', '同一来源返回重复的会话身份', 502);
      return { source, sessions, issues };
    }),
  );
  const records = results.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  );
  const ownershipIssues = await ownership.inventory(records);
  const list: SessionList = { sessions: [], issues: [...ownershipIssues] };
  const excludedIds = new Set<string>();
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      const { source, sessions, issues } = result.value;
      const adapter = bindings.get(source)!;
      for (const session of sessions) {
        const id = source + '.' + session.nativeId;
        if (!visible(session) || !ownership.visible(id)) {
          excludedIds.add(id);
          continue;
        }
        list.sessions.push(summary(id, adapter, session));
      }
      list.issues.push(...issues);
    } else {
      const error: unknown = result.reason;
      const code = error instanceof PierError ? error.code : 'source_unavailable';
      const explicitSeverity = error instanceof PierError ? error.severity : undefined;
      const resolvedSeverity =
        explicitSeverity ??
        (normalizeSourceIssueSeverity(code) === 'warning' ? 'warning' : undefined);
      list.issues.push({
        agent: sources[i][1].agent,
        code,
        message:
          error instanceof PierError ? error.message : '无法读取此来源，请检查原生客户端和运行日志',
        ...(resolvedSeverity ? { severity: resolvedSeverity } : {}),
      });
    }
  });
  await ownership.published(list.sessions.map(({ id }) => id));
  const published: Session[] = [];
  for (const session of list.sessions) {
    if (ownership.visible(session.id)) {
      published.push(session);
    } else {
      excludedIds.add(session.id);
    }
  }
  list.sessions = published;
  list.sessions.sort(
    (a, b) =>
      compareIsoTimestamps(sessionRecencyAt(b), sessionRecencyAt(a)) || a.id.localeCompare(b.id),
  );
  return { list, excludedIds };
}

/** Enumerate all native candidates before requesting claimant inventory or publishing anything. */
export async function localSessionCatalog(
  bindings: ReadonlyMap<string, Adapter>,
  visible: (session: Pick<NativeSession, 'cwd'>) => boolean,
  summary: (id: string, adapter: Adapter, session: NativeSession) => Session,
  ownership: ServiceOwnership,
  scan: CatalogScan,
  sourceTimeoutMs: number = catalogSourceTimeoutMs,
): Promise<SessionList> {
  const { list } = await collectLocalSessionCatalog(
    bindings,
    visible,
    summary,
    ownership,
    scan,
    sourceTimeoutMs,
  );
  return list;
}

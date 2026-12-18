import {
  PierError,
  type Adapter,
  type CatalogScan,
  type NativeSession,
  type Session,
  type SessionList,
} from './index.ts';
import type { ServiceOwnership } from './session-ownership-service.ts';

/** Enumerate all native candidates before requesting claimant inventory or publishing anything. */
export async function localSessionCatalog(
  bindings: ReadonlyMap<string, Adapter>,
  visible: (session: Pick<NativeSession, 'cwd'>) => boolean,
  summary: (id: string, adapter: Adapter, session: NativeSession) => Session,
  ownership: ServiceOwnership,
  scan: CatalogScan,
): Promise<SessionList> {
  const sources = [...bindings];
  const results = await Promise.allSettled(
    sources.map(async ([source, adapter]) => {
      const issues: SessionList['issues'] = [];
      const sessions = await adapter.list(({ code, message }) => {
        issues.push({ agent: adapter.agent, code, message });
      }, scan);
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
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      const { source, sessions, issues } = result.value;
      const adapter = bindings.get(source)!;
      list.sessions.push(
        ...sessions
          .filter(
            (session) => visible(session) && ownership.visible(source + '.' + session.nativeId),
          )
          .map((session) => summary(source + '.' + session.nativeId, adapter, session)),
      );
      list.issues.push(...issues);
    } else {
      const error: unknown = result.reason;
      list.issues.push({
        agent: sources[i][1].agent,
        code: error instanceof PierError ? error.code : 'source_unavailable',
        message:
          error instanceof PierError ? error.message : '无法读取此来源，请检查原生客户端和运行日志',
      });
    }
  });
  await ownership.published(list.sessions.map(({ id }) => id));
  list.sessions = list.sessions.filter(({ id }) => ownership.visible(id));
  list.sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  return list;
}

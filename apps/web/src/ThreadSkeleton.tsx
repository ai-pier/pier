import { useLocale } from './i18n.tsx';

/**
 * Lightweight skeleton matching the real thread/compose surface geometry.
 * Used both as a Suspense fallback for lazy-loaded `SessionThreadPane` /
 * `NewSession` chunks and inside `SessionThreadPane` while initial session
 * detail is still fetching.
 */
export function ThreadSkeleton({
  withHeader = false,
  variant = 'thread',
}: {
  withHeader?: boolean;
  variant?: 'thread' | 'compose';
}) {
  const { isEn } = useLocale();
  const label =
    variant === 'compose'
      ? isEn
        ? 'Loading composer…'
        : '正在准备新建会话…'
      : isEn
        ? 'Loading conversation…'
        : '正在读取会话…';

  if (variant === 'compose') {
    return (
      <main
        className="thread thread-skeleton-pane"
        data-testid="compose-skeleton"
        role="status"
        aria-busy="true"
        aria-label={label}
      >
        <div className="thread-skeleton-compose" aria-hidden="true">
          <span className="pier-skel-bar" style={{ width: 164, height: 22 }} />
          <span
            className="pier-skel-bar"
            style={{ width: '100%', height: 112, borderRadius: 14 }}
          />
          <div className="thread-skeleton-compose-chips">
            <span className="pier-skel-bar" style={{ width: 92, height: 28, borderRadius: 999 }} />
            <span className="pier-skel-bar" style={{ width: 112, height: 28, borderRadius: 999 }} />
            <span className="pier-skel-bar" style={{ width: 84, height: 28, borderRadius: 999 }} />
          </div>
        </div>
      </main>
    );
  }

  const body = (
    <div
      className="thread-skeleton-body"
      data-testid="thread-skeleton"
      role="status"
      aria-busy="true"
      aria-label={label}
    >
      <div className="thread-skeleton-inner" aria-hidden="true">
        <div className="thread-skeleton-user">
          <span className="pier-skel-bar thread-skeleton-bubble" style={{ width: '48%' }} />
        </div>
        <div className="thread-skeleton-assistant">
          <span className="pier-skel-bar" style={{ width: '82%', height: 13 }} />
          <span className="pier-skel-bar" style={{ width: '68%', height: 13 }} />
          <span className="pier-skel-bar" style={{ width: '54%', height: 13 }} />
        </div>
        <div className="thread-skeleton-user">
          <span className="pier-skel-bar thread-skeleton-bubble" style={{ width: '36%' }} />
        </div>
        <div className="thread-skeleton-assistant">
          <span className="pier-skel-bar" style={{ width: '74%', height: 13 }} />
          <span className="pier-skel-bar" style={{ width: '60%', height: 13 }} />
        </div>
      </div>
    </div>
  );

  if (!withHeader) return body;

  return (
    <main className="thread thread-skeleton-pane" aria-label={label}>
      <div className="thread-skeleton-header" aria-hidden="true">
        <span className="pier-skel-bar" style={{ width: 180, height: 15 }} />
        <span className="pier-skel-bar" style={{ width: 64, height: 22, borderRadius: 999 }} />
      </div>
      {body}
    </main>
  );
}

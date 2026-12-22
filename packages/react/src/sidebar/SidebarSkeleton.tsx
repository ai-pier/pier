import type { PierLocale } from '../primitives/shared.ts';
import type { TriageFilter } from './types.ts';

const SKELETON_ROWS = [
  { title: '68%', meta: '44%' },
  { title: '76%', meta: '52%' },
  { title: '56%', meta: '38%' },
  { title: '72%', meta: '48%' },
  { title: '64%', meta: '40%' },
  { title: '70%', meta: '46%' },
] as const;

export function SidebarSkeleton({ locale = 'zh' }: { locale?: PierLocale }) {
  const isEn = locale === 'en';
  return (
    <div
      className="sidebar-skeleton-list"
      data-testid="sidebar-skeleton"
      role="status"
      aria-busy="true"
      aria-label={isEn ? 'Loading sessions…' : '正在读取会话…'}
    >
      {SKELETON_ROWS.map((row, idx) => (
        <div className="sidebar-skeleton-row" key={idx} aria-hidden="true">
          <div className="sidebar-skeleton-top">
            <span className="sidebar-skeleton-bar sidebar-skeleton-icon" />
            <span
              className="sidebar-skeleton-bar sidebar-skeleton-title"
              style={{ maxWidth: row.title }}
            />
            <span className="sidebar-skeleton-bar sidebar-skeleton-time" />
          </div>
          <span
            className="sidebar-skeleton-bar sidebar-skeleton-meta"
            style={{ width: row.meta }}
          />
        </div>
      ))}
    </div>
  );
}

export function SidebarEmptyState({
  locale,
  loading,
  hasSessions,
  triage,
  hasFailure,
}: {
  locale: PierLocale;
  loading: boolean;
  hasSessions: boolean;
  triage: TriageFilter;
  hasFailure: boolean;
}) {
  if (loading && !hasSessions && !hasFailure) {
    return <SidebarSkeleton locale={locale} />;
  }
  const isEn = locale === 'en';
  const text = loading
    ? isEn
      ? 'Loading sessions…'
      : '正在读取会话…'
    : hasSessions
      ? triage === 'attention'
        ? isEn
          ? 'No sessions need attention.'
          : '暂无待介入会话。'
        : triage === 'running'
          ? isEn
            ? 'No running sessions.'
            : '暂无运行中会话。'
          : isEn
            ? 'No matching sessions.'
            : '没有匹配的会话。'
      : hasFailure
        ? isEn
          ? 'No sessions available.'
          : '当前没有可展示的会话。'
        : isEn
          ? 'No native sessions discovered yet.'
          : '尚未发现原生会话。';
  return (
    <p role="status" className="empty">
      {text}
    </p>
  );
}

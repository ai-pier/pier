export function TranscriptHistoryBanner({
  loading,
  error,
  scrollable,
  start,
  pageSize,
  isEn,
  onTrigger,
}: {
  loading: boolean;
  error?: string;
  scrollable: boolean;
  start: number;
  pageSize: number;
  isEn: boolean;
  onTrigger(): void;
}) {
  return (
    <div
      className="transcript-history"
      data-testid="transcript-history"
      data-state={loading ? 'loading' : error ? 'error' : scrollable ? 'auto' : 'manual'}
    >
      {loading ? (
        <div className="transcript-history-status" role="status" aria-live="polite">
          <span className="transcript-history-spinner" aria-hidden="true" />
          <span>{isEn ? 'Loading earlier messages…' : '正在读取更早的消息…'}</span>
        </div>
      ) : error ? (
        <div className="transcript-history-error" role="alert">
          <span className="transcript-history-error-text">{error}</span>
          <button
            type="button"
            className="transcript-history-retry"
            data-testid="transcript-history-retry"
            onClick={onTrigger}
          >
            {isEn ? 'Retry' : '重试'}
          </button>
        </div>
      ) : !scrollable ? (
        <button
          type="button"
          className="transcript-history-btn is-fallback"
          data-testid="transcript-history-trigger"
          onClick={onTrigger}
        >
          {start > 0
            ? isEn
              ? `Load ${Math.min(pageSize, start)} earlier messages`
              : `查看更早的 ${Math.min(pageSize, start)} 条`
            : isEn
              ? 'Load earlier messages'
              : '查看更早的消息'}
        </button>
      ) : (
        <button
          type="button"
          className="transcript-history-btn is-subtle"
          data-testid="transcript-history-trigger"
          onClick={onTrigger}
        >
          {isEn ? 'Scroll up for earlier messages' : '向上滚动加载更早消息'}
        </button>
      )}
    </div>
  );
}

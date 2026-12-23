import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocale } from '../i18n.tsx';
import type { DemoSource, WorkspaceLifecycle } from '../SessionThreadPane.tsx';

/** Showcase-only stream and cache controls rendered in the sidebar footer. */
export function DemoControls({
  demo,
  retry,
  disconnected,
  selected,
  lifecycle,
}: {
  demo: DemoSource;
  retry(): void;
  disconnected: boolean;
  selected: string;
  lifecycle: WorkspaceLifecycle;
}) {
  const { isEn } = useLocale();
  const cache = useQueryClient();
  const [demoResult, setDemoResult] = useState('');
  return (
    <details className="demo-controls">
      <summary>{isEn ? 'Demo Data · Stream & Cache' : '演示数据 · 连接与缓存'}</summary>
      <div className="demo-controls-buttons">
        <button
          type="button"
          className="text-button"
          onClick={
            disconnected
              ? () => {
                  demo.reconnect();
                  retry();
                }
              : demo.disconnect
          }
        >
          {disconnected
            ? isEn
              ? 'Reconnect & Resync'
              : '重连并补读'
            : isEn
              ? 'Disconnect SSE'
              : '断开事件'}
        </button>
        <button
          type="button"
          className="text-button"
          disabled={!selected}
          onClick={async () => {
            const options = lifecycle.conversationOptions(selected, 2);
            const previous = cache.getQueryData(options.queryKey);
            const result = await cache.fetchQuery({ ...options, staleTime: 0 });
            setDemoResult(
              previous === result
                ? isEn
                  ? 'Revision unchanged — ETag cache reused.'
                  : '版本未变，已复用缓存。'
                : isEn
                  ? `Fetched last ${result.conversation.exchanges.length} turns.`
                  : `取到最近 ${result.conversation.exchanges.length} 轮。`,
            );
          }}
        >
          {isEn ? 'Read Last 2 Turns' : '读最近 2 轮'}
        </button>
      </div>
      {demoResult && <p role="status">{demoResult}</p>}
    </details>
  );
}

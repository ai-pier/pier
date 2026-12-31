import { SubmissionPreview } from '@ai-pier/react';
import { maintenanceLabel, type ParsedSessionMention, type Session } from '@ai-pier/core';
import type { CreatedSessionHandoff } from '../NewSession.tsx';
import type { UiLocale } from '../i18n.tsx';
import { ThreadSkeleton } from '../ThreadSkeleton.tsx';
import { ExternalElementSlot } from '../workspace/ExternalElementSlot.tsx';

export function SessionThreadFallback({
  activeHandoff,
  selected,
  isPending,
  offline,
  listed,
  locale,
  isEn,
  onPreviewSession,
  aboveComposerContainer,
}: {
  activeHandoff?: CreatedSessionHandoff;
  selected: string;
  isPending: boolean;
  offline: boolean;
  listed?: Session;
  locale: UiLocale;
  isEn: boolean;
  onPreviewSession?(sessionId: string): void;
  aboveComposerContainer?: HTMLElement | null;
}) {
  const dock = aboveComposerContainer ? (
    <div className="composer">
      <div className="reading">
        <ExternalElementSlot
          element={aboveComposerContainer}
          className="composer-above-slot"
          testId="host-session-above-composer"
        />
      </div>
    </div>
  ) : null;
  if (activeHandoff) {
    return (
      <>
        <div className="transcript-shell">
          <div className="transcript" data-testid="transcript">
            <div className="reading">
              <SubmissionPreview
                requestId={activeHandoff.requestId}
                text={activeHandoff.text}
                at={activeHandoff.at}
                accepted
                locale={locale}
                mentions={activeHandoff.mentions?.map((m) => ({
                  ...m,
                  title: m.title || m.sessionId,
                }))}
                onOpenMention={
                  onPreviewSession
                    ? (m: ParsedSessionMention) => onPreviewSession(m.sessionId)
                    : undefined
                }
              />
            </div>
          </div>
        </div>
        {dock}
      </>
    );
  }
  if (selected && isPending) {
    return (
      <>
        <ThreadSkeleton />
        {dock}
      </>
    );
  }
  return (
    <>
      <div className="standby" role="status">
        {selected
          ? offline
            ? maintenanceLabel(listed?.device?.maintenance, isEn) ||
              '原设备已离线，连接后可读取会话。'
            : '暂时无法打开这段会话。'
          : '选择一段会话，查看历史和最新进展。'}
      </div>
      {dock}
    </>
  );
}

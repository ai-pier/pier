import { useEffect, useState } from 'react';
import { type Detail, type ParsedSessionMention } from '@ai-pier/core';
import { SubmissionPreview, SyncDisclosure } from '@ai-pier/react';
import type { PierClient } from '@ai-pier/sdk';
import { DraftPhotoStrip } from './DraftPhoto.tsx';
import { useLocale } from './i18n.tsx';
import { LONG_STEER_WAIT_HINT_MS, formatLongSteerPendingHint } from './send-in-progress-details.ts';
import { formatSubmissionTimestamp } from './submission-reconcile.ts';
import type { useSubmissionPreviews } from './useSessionSend.ts';
import { useTurnInterrupt } from './useTurnInterrupt.ts';

type SubmissionView = ReturnType<typeof useSubmissionPreviews>;
type Copy = SubmissionView['copies'][number];

function SentCopies({ copies, isEn }: { copies: Copy[]; isEn: boolean }) {
  const label = isEn
    ? `${copies.length} sent message${copies.length === 1 ? '' : 's'} saved locally`
    : `${copies.length} 条已发消息暂存本地`;
  return (
    <SyncDisclosure label={label} testId="unlinked-copies">
      <p className="flow-sync-help">
        {isEn
          ? 'These messages have not matched the transcript yet. You can restore one to the input box or clear the local copy (clearing does not unsend delivered messages).'
          : '这些消息暂未匹配到对话记录，可放回输入框或清除本地暂存（清除暂存不会撤回已入库消息）。'}
      </p>
      {copies.map(({ outgoing, removeCopy, restoreToComposer }) => (
        <div className="flow-sync-item flow-sync-copy" key={outgoing.requestId}>
          <p>{outgoing.text}</p>
          <div className="flow-sync-actions">
            {restoreToComposer && (
              <button
                className="flow-sync-action"
                type="button"
                data-testid="unlinked-copy-restore"
                title={
                  isEn
                    ? 'Copy back to the input box and remove this local copy (does not unsend a delivered message)'
                    : '将内容放回输入框并清除这条本地暂存（不会撤回已入库记录）'
                }
                onClick={restoreToComposer}
              >
                {isEn ? 'Restore to input' : '放回输入框'}
              </button>
            )}
            {removeCopy && (
              <button
                className="flow-sync-action"
                type="button"
                data-testid="unlinked-copy-remove"
                title={
                  isEn
                    ? 'Remove only the local copy; does not unsend a message already received by the server'
                    : '仅清除本地暂存记录，不会撤回服务端已接收的消息'
                }
                onClick={removeCopy}
              >
                {isEn ? 'Clear local copy' : '清除暂存'}
              </button>
            )}
          </div>
        </div>
      ))}
    </SyncDisclosure>
  );
}

export function TranscriptSubmissions({
  sessionId,
  detail,
  client,
  canInterrupt = false,
  submissionView,
  onOpenMention,
}: {
  sessionId: string;
  detail: Detail;
  client: PierClient;
  canInterrupt?: boolean;
  submissionView: SubmissionView;
  onOpenMention?: (mention: ParsedSessionMention) => void;
}) {
  const { locale, isEn } = useLocale();
  const { pending: submissions, copies, unconfirmed = [] } = submissionView;
  const [, setWaitTick] = useState(0);
  const now = Date.now();
  let nextSteerHintDeadline: number | undefined;
  for (const item of submissions) {
    if (
      item.status === 'pending' &&
      item.outgoing.delivery?.mode === 'steer' &&
      typeof item.at === 'number' &&
      Number.isFinite(item.at)
    ) {
      const deadline = item.at + LONG_STEER_WAIT_HINT_MS;
      if (deadline > now) {
        nextSteerHintDeadline =
          nextSteerHintDeadline === undefined
            ? deadline
            : Math.min(nextSteerHintDeadline, deadline);
      }
    }
  }
  useEffect(() => {
    if (nextSteerHintDeadline === undefined) return;
    const delay = Math.max(50, nextSteerHintDeadline - Date.now());
    const timer = window.setTimeout(() => setWaitTick((tick) => tick + 1), delay);
    return () => window.clearTimeout(timer);
  }, [nextSteerHintDeadline]);
  const interrupt = useTurnInterrupt(sessionId, detail.interruptibleTurnId, client);
  const allowInterrupt = Boolean(
    canInterrupt && detail.session.activity.state === 'running' && detail.interruptibleTurnId,
  );
  let lastAcceptedIndex = -1;
  for (let i = submissions.length - 1; i >= 0; i -= 1) {
    if (submissions[i].status === 'success' && !submissions[i].attachmentsOnly) {
      lastAcceptedIndex = i;
      break;
    }
  }

  return (
    <>
      {!!copies.length && <SentCopies key={sessionId} copies={copies} isEn={isEn} />}
      {unconfirmed.map(({ outgoing, cancelSend, restoreToComposer, removeCopy }) => (
        <div
          key={outgoing.requestId}
          className="flow-submission-status"
          role="status"
          data-testid="submission-unconfirmed"
          data-reconcile-phase="unconfirmed"
          data-request-id={outgoing.requestId}
        >
          <span>{isEn ? 'Received, awaiting confirmation' : '已接收，待确认关联'}</span>
          {(cancelSend || restoreToComposer || removeCopy) && (
            <div className="flow-submission-actions">
              {cancelSend && (
                <button
                  className="flow-sync-action"
                  type="button"
                  data-testid="submission-unconfirmed-cancel"
                  onClick={cancelSend}
                >
                  {isEn ? 'Cancel' : '取消发送'}
                </button>
              )}
              {restoreToComposer && (
                <button
                  className="flow-sync-action"
                  type="button"
                  data-testid="submission-unconfirmed-restore"
                  onClick={restoreToComposer}
                >
                  {isEn ? 'Restore to input' : '放回输入框'}
                </button>
              )}
              {removeCopy && (
                <button
                  className="flow-sync-action"
                  type="button"
                  data-testid="submission-unconfirmed-remove"
                  onClick={removeCopy}
                >
                  {isEn ? 'Clear local copy' : '清除暂存'}
                </button>
              )}
            </div>
          )}
        </div>
      ))}
      {submissions.map(
        (
          {
            outgoing,
            at,
            status,
            reconcilePhase,
            unlinked,
            cancelSend,
            restoreToComposer,
            removeCopy,
            attachmentsOnly,
            missingImages,
          },
          index,
        ) => {
          const stripImages = attachmentsOnly
            ? (missingImages ?? outgoing.images)
            : outgoing.images;
          const attachments = stripImages?.length ? (
            <DraftPhotoStrip
              images={stripImages}
              className="submission-photos"
              disabled
              removable={false}
            />
          ) : undefined;
          const phaseNote =
            reconcilePhase === 'awaiting-record'
              ? isEn
                ? 'Inserted into current turn, awaiting session record'
                : '已插入当前轮，等待会话记录'
              : reconcilePhase === 'needs-review'
                ? isEn
                  ? 'Needs confirmation: not yet matched in session history'
                  : '需要确认：暂未在会话记录中匹配到该消息'
                : undefined;
          if (attachmentsOnly)
            return (
              <div
                data-pier-ui=""
                key={outgoing.requestId}
                data-testid="submission-attachments"
                data-reconcile-phase={reconcilePhase}
              >
                {attachments}
                <div className="flow-submission-status">
                  <span role="status">
                    {unlinked
                      ? isEn
                        ? 'Images sent, not yet matched in transcript'
                        : '图片已发送，暂未同步到对话记录'
                      : reconcilePhase === 'needs-review'
                        ? isEn
                          ? 'Images sent, needs confirmation'
                          : '图片已发送，需要确认同步状态'
                        : isEn
                          ? 'Images sent, syncing…'
                          : '图片已发送，同步中…'}
                  </span>
                  {removeCopy && (
                    <div className="flow-submission-actions">
                      <button
                        className="flow-sync-action"
                        type="button"
                        data-testid="submission-remove"
                        title={
                          isEn
                            ? 'Remove only the local copy; does not unsend a message already received by the server'
                            : '仅清除本地暂存记录，不会撤回服务端已接收的消息'
                        }
                        onClick={removeCopy}
                      >
                        {isEn ? 'Clear local copy' : '清除暂存'}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          return (
            <div
              key={outgoing.requestId}
              data-reconcile-phase={reconcilePhase}
              data-request-id={outgoing.requestId}
            >
              <SubmissionPreview
                requestId={outgoing.requestId}
                text={outgoing.text}
                at={formatSubmissionTimestamp(at)}
                accepted={status === 'success'}
                pendingHint={
                  status === 'pending' &&
                  outgoing.delivery?.mode === 'steer' &&
                  typeof at === 'number' &&
                  Number.isFinite(at) &&
                  now - at >= LONG_STEER_WAIT_HINT_MS
                    ? formatLongSteerPendingHint(isEn)
                    : undefined
                }
                locale={locale}
                mentions={outgoing.mentions?.map((m) => ({
                  sessionId: m.sessionId,
                  title: m.title || m.sessionId,
                  agent: m.agent,
                  deviceName: m.deviceName,
                  cwd: m.cwd,
                }))}
                onOpenMention={onOpenMention}
                attachments={attachments}
                unlinked={unlinked}
                onCancelSend={cancelSend}
                onRestoreToComposer={restoreToComposer}
                onRemoveCopy={removeCopy}
                onInterrupt={
                  allowInterrupt && index === lastAcceptedIndex ? interrupt.trigger : undefined
                }
                interruptState={interrupt.state}
              />
              {phaseNote && (
                <div
                  className="flow-submission-status"
                  role="status"
                  data-testid={`submission-phase-${reconcilePhase}`}
                >
                  <span>{phaseNote}</span>
                </div>
              )}
            </div>
          );
        },
      )}
    </>
  );
}

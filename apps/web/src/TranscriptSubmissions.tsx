import { type ParsedSessionMention } from '@ai-pier/core';
import { SubmissionPreview, SyncDisclosure } from '@ai-pier/react';
import { DraftPhoto } from './DraftPhoto.tsx';
import type { useSubmissionPreviews } from './useSessionSend.ts';

type SubmissionView = ReturnType<typeof useSubmissionPreviews>;
type Copy = SubmissionView['copies'][number];

function SentCopies({ copies }: { copies: Copy[] }) {
  return (
    <SyncDisclosure label={`${copies.length} 条已发消息暂存本地`} testId="unlinked-copies">
      <p className="flow-sync-help">这些消息暂未出现在对话记录里，可查看或清除暂存。</p>
      {copies.map(({ outgoing, removeCopy }) => (
        <div className="flow-sync-item flow-sync-copy" key={outgoing.requestId}>
          <p>{outgoing.text}</p>
          <button className="flow-sync-action" type="button" onClick={removeCopy}>
            清除暂存
          </button>
        </div>
      ))}
    </SyncDisclosure>
  );
}

export function TranscriptSubmissions({
  sessionId,
  submissionView,
  onOpenMention,
}: {
  sessionId: string;
  submissionView: SubmissionView;
  onOpenMention?: (mention: ParsedSessionMention) => void;
}) {
  const { pending: submissions, copies } = submissionView;
  return (
    <>
      {!!copies.length && <SentCopies key={sessionId} copies={copies} />}
      {submissions.map(({ outgoing, at, status, unlinked, removeCopy, attachmentsOnly }) => {
        const attachments = outgoing.images?.length ? (
          <div className="submission-photos">
            {outgoing.images.map((photo) => (
              <DraftPhoto
                key={photo.key}
                image={photo}
                disabled
                removable={false}
                remove={() => {}}
              />
            ))}
          </div>
        ) : undefined;
        if (attachmentsOnly)
          return (
            <div data-pier-ui="" key={outgoing.requestId} data-testid="submission-attachments">
              {attachments}
              <div role="status" className="flow-submission-status">
                图片已发送，同步中…
              </div>
            </div>
          );
        return (
          <SubmissionPreview
            key={outgoing.requestId}
            requestId={outgoing.requestId}
            text={outgoing.text}
            at={at === undefined ? undefined : new Date(at).toISOString()}
            accepted={status === 'success'}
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
            onRemoveCopy={removeCopy}
          />
        );
      })}
    </>
  );
}

import { useState } from 'react';
import { type ParsedSessionMention } from '@ai-pier/core';
import { SubmissionPreview } from '@ai-pier/react';
import { DraftPhoto } from './DraftPhoto.tsx';
import type { useSubmissionPreviews } from './useSessionSend.ts';

type SubmissionView = ReturnType<typeof useSubmissionPreviews>;
type Copy = SubmissionView['copies'][number];

function SentCopies({ copies }: { copies: Copy[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-pier-ui="">
      <details
        data-testid="unlinked-copies"
        className="flow-unlinked"
        onToggle={(e) => setOpen(e.currentTarget.open)}
      >
        <summary>{copies.length} 条已发送记录缺少消息标识，查看本地副本</summary>
        {open &&
          copies.map(({ outgoing, removeCopy }) => (
            <div key={outgoing.requestId}>
              <p>{outgoing.text}</p>
              <button type="button" onClick={removeCopy}>
                移除本地副本
              </button>
            </div>
          ))}
      </details>
    </div>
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
                本地图片，待原生附件记录确认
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

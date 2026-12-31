import { OutlineFab } from './OutlineFab.tsx';
import type { Detail, ParsedSessionMention, SessionMention } from '@ai-pier/core';
import { appBase } from './environment.ts';
import { useLocale } from './i18n.tsx';
import {
  MessageFlow,
  setHighlightWorkerUrl,
  SubmissionPreview,
  type FileLinkRef,
  type PierToolBodyLoader,
  type MessageRenderers,
} from '@ai-pier/react';
import type { PierClient } from '@ai-pier/sdk';
import { TranscriptHistoryBanner } from './TranscriptHistoryBanner.tsx';
import { TranscriptSubmissions } from './TranscriptSubmissions.tsx';
import { userPrompts } from './transcript-prompts.ts';
import type { TranscriptJump } from './useTranscriptJump.ts';
import type { useSubmissionPreviews } from './useSessionSend.ts';
import type { ThreadMessageFlowActions } from './workspace/useThreadMessageActions.tsx';
import {
  TRANSCRIPT_PAGE_SIZE,
  useThreadWindowController,
} from './thread-window/useThreadWindowController.ts';

export { userPrompts };

setHighlightWorkerUrl(appBase() + 'assets/highlight-worker.js');
const transcriptRenderers: MessageRenderers = {
  work: ({ exchange, steps, preset }) => (exchange.live && !steps.length ? null : preset),
};

type Prompts = ReturnType<typeof userPrompts>;
type Jump = TranscriptJump;

export interface InitialSubmissionPreview {
  requestId: string;
  text: string;
  at: string;
  mentions?: readonly SessionMention[];
}

export function Transcript({
  prompts,
  onJump,
  detail,
  client,
  jump,
  earlier,
  toolBodyLoader,
  submissionView,
  initialSubmission,
  canInterrupt = false,
  visible = true,
  onOpenMention,
  onOpenFile,
  messageActions,
}: {
  prompts: Prompts;
  detail: Detail;
  client: PierClient;
  jump?: Jump;
  onJump(id: string): void;
  earlier?: { load(): void; loading: boolean; error?: string };
  toolBodyLoader?: PierToolBodyLoader;
  submissionView: ReturnType<typeof useSubmissionPreviews>;
  initialSubmission?: InitialSubmissionPreview;
  canInterrupt?: boolean;
  visible?: boolean;
  onOpenMention?(mention: ParsedSessionMention): void;
  onOpenFile?(ref: FileLinkRef): void;
  messageActions?: ThreadMessageFlowActions;
}) {
  const { locale, isEn } = useLocale();
  const { messages, session } = detail;
  const { pending: submissions, copies, imagePreviews } = submissionView;
  const {
    start,
    hasEarlier,
    earlierLoading,
    earlierError,
    showLatest,
    scrollable,
    following,
    isFollowing,
    handleWindowSettled,
    pinnedJumpMessageId,
    viewport,
    reading,
    triggerEarlier,
    handleScroll,
    handleWheel,
    jumpToLatest,
  } = useThreadWindowController({
    detail,
    jump,
    earlier,
    submissionCount: submissions.length,
    copyCount: copies.length,
    visible,
  });

  return (
    <div className="transcript-shell pier-content-fade-in">
      <div
        ref={viewport}
        className="transcript"
        data-testid="transcript"
        aria-label={isEn ? 'Conversation transcript' : '对话记录'}
        onScroll={handleScroll}
        onWheel={handleWheel}
      >
        <div ref={reading} className="reading">
          {hasEarlier && (
            <TranscriptHistoryBanner
              loading={earlierLoading}
              error={earlierError}
              scrollable={scrollable}
              start={start}
              pageSize={TRANSCRIPT_PAGE_SIZE}
              isEn={isEn}
              onTrigger={() => triggerEarlier(true)}
            />
          )}
          {!messages.length && !detail.pendingOutputs?.length && !initialSubmission && (
            <p className="empty">这段会话还没有可展示的消息。</p>
          )}
          <MessageFlow
            sessionId={session.id}
            client={client}
            renderers={transcriptRenderers}
            imagePreviews={imagePreviews}
            toolBodyLoader={toolBodyLoader}
            htmlRuntimeAssets={appBase() + 'assets/pier-html/'}
            turns={detail.turns}
            pendingOutputs={detail.pendingOutputs}
            hideClock={session.activity.state === 'running'}
            messages={messages}
            start={start}
            agent={session.agent}
            active={session.activity?.state === 'running'}
            isEn={isEn}
            scrollContainerRef={viewport}
            visible={visible}
            followBottom={following}
            isFollowing={isFollowing}
            onWindowSettled={handleWindowSettled}
            pinnedMessageId={pinnedJumpMessageId}
            onOpenMention={onOpenMention}
            onOpenFile={onOpenFile}
            {...messageActions}
          />
          {initialSubmission && !messages.some((m) => m.role === 'user') && (
            <SubmissionPreview
              key={initialSubmission.requestId}
              requestId={initialSubmission.requestId}
              text={initialSubmission.text}
              at={initialSubmission.at}
              accepted
              locale={locale}
              mentions={initialSubmission.mentions?.map((m) => ({
                sessionId: m.sessionId,
                title: m.title || m.sessionId,
                agent: m.agent,
                deviceName: m.deviceName,
                cwd: m.cwd,
              }))}
              onOpenMention={onOpenMention}
            />
          )}
          <TranscriptSubmissions
            sessionId={session.id}
            detail={detail}
            client={client}
            canInterrupt={canInterrupt}
            submissionView={submissionView}
            onOpenMention={onOpenMention}
          />
        </div>
      </div>
      {showLatest && <OutlineFab prompts={prompts} onJump={onJump} />}
      {showLatest && (
        <button className="jump-latest" type="button" onClick={jumpToLatest}>
          ↓ {isEn ? 'Jump to latest' : '回到最新'}
        </button>
      )}
    </div>
  );
}

export { ThreadHeader } from './ThreadHeader.tsx';

import {
  useCallback,
  useContext,
  type RefObject,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { Agent, LiveMessage, Message, ParsedSessionMention, TurnSummary } from '@ai-pier/core';
import type { PierImageLoader, LocalImagePreview } from './image-loader.ts';
import type { PierToolBodyLoader } from './tool-body-loader.ts';
import type { PierHtmlLoader } from './flow/Visualization.tsx';
import {
  ArtifactImagePreviewContext,
  type ArtifactImagePreviewScope,
  type PierArtifactImageLoader,
} from './flow/InlineArtifactImage.tsx';
import { CardHistory } from './flow/CardHost.tsx';
import { HtmlRuntimeAssets } from './flow/HtmlPreview.tsx';
import { FileLinkHandler, RichText } from './flow/RichText.tsx';
import { SessionLinkHandler } from './flow/SessionLink.tsx';
import type { FileLinkRef } from './flow/file-link.ts';
import { UnlinkedOutputs } from './flow/UnlinkedOutputs.tsx';
import { AnswerMessageArticle, UserMessageBlock } from './flow/AnswerMessageArticle.tsx';
import { MessageActionSheet } from './flow/MessageActionSheet.tsx';
import {
  TextSelectionActionPopover,
  type MessageActionsResolver,
} from './flow/TextSelectionActionPopover.tsx';
import type { MessageExcerpt } from './flow/message-excerpt.ts';
import { clock, selectExchanges, type Exchange as ExchangeData } from '@ai-pier/core/timeline';
import { WorkDisclosure } from './WorkDisclosure.tsx';
import { sectionDuration } from './flow/run-presentation.ts';
import { stabilizeExchanges } from './flow/exchange-stability.ts';
import { useStableFlowHost, type FlowHostScope } from './flow/useStableFlowHost.ts';
import {
  AttachmentsBlock,
  FlowScopeContext,
  FlowStepItem,
  QuestionsBlock,
  VisualizationBlock,
  renderFlowSlot,
  renderFlowStep,
  type FlowContext,
  type FlowScope,
  type MessageRenderers,
  type Renderer,
} from './flow-window/FlowStepBlocks.tsx';
import {
  useExchangeVirtualWindow,
  type FlowWindowHandle,
} from './flow-window/useExchangeVirtualWindow.ts';
import { WorkSteps } from './WorkSteps.tsx';

export { exchangeStartAt } from '@ai-pier/core/timeline';
export type { FlowContext, MessageRenderers, Renderer };

const Exchange = memo(function Exchange({
  host,
  exchange,
  index,
  registerSlot,
}: {
  host: FlowHostScope;
  exchange: ExchangeData;
  index: number;
  registerSlot?: (exchangeId: string, index: number, node: HTMLElement | null) => void;
}) {
  const scope = useMemo<FlowScope>(() => ({ ...host, exchange }), [host, exchange]);
  const { renderers, hideClock } = scope;
  const { id, prompt, answer, live, turn, startedAtMs, durationMs, images } = exchange;
  const sectionRef = useCallback(
    (node: HTMLElement | null) => {
      registerSlot?.(id, index, node);
    },
    [id, index, registerSlot],
  );
  const inputAttachments = useMemo(
    () => prompt.filter((m) => m.presentation?.kind === 'attachment'),
    [prompt],
  );
  const workCount = useMemo(
    () => exchange.content.filter((entry) => entry.kind === 'work').length,
    [exchange.content],
  );
  const lastWork = useMemo(
    () => exchange.content.findLastIndex((entry) => entry.kind === 'work'),
    [exchange.content],
  );
  return (
    <FlowScopeContext.Provider value={scope}>
      <section
        ref={registerSlot ? sectionRef : undefined}
        className="flow-exchange"
        data-turn={exchange.nativeTurnId ?? id}
        data-exchange={id}
        data-settled={live ? undefined : 'true'}
      >
        {!!prompt.length &&
          renderFlowSlot(
            renderers?.user,
            scope,
            { messages: prompt },
            <UserMessageBlock
              sessionId={scope.sessionId}
              messages={prompt}
              pinnedTime={exchange.lastInput}
              isEn={scope.isEn}
              onPreviewSession={scope.onPreviewSession}
              onOpenMention={scope.onOpenMention}
              onQuote={scope.onQuoteMessage}
              onForward={scope.onForwardMessage}
              multiSelectActive={scope.multiSelectActive}
              selectedMessageKeys={scope.selectedMessageKeys}
              onEnterMultiSelect={scope.onEnterMultiSelect}
              onToggleMultiSelect={scope.onToggleMultiSelect}
              resolveMessageActions={scope.resolveMessageActions}
              onOpenSheet={scope.onOpenSheet}
              attachments={
                inputAttachments.length ? <AttachmentsBlock items={inputAttachments} /> : undefined
              }
            />,
          )}
        {!!images.length && <AttachmentsBlock items={images} />}
        {exchange.content.map((entry, entryIdx) => {
          if (entry.kind === 'work') {
            const current = live && entryIdx === lastWork;
            const timing =
              workCount === 1 ? { start: startedAtMs, duration: durationMs } : clock(entry.steps);
            return (
              <div key={'work:' + entry.id}>
                {renderFlowSlot(
                  renderers?.work,
                  scope,
                  { steps: entry.steps },
                  <WorkDisclosure
                    id={entry.id}
                    live={current}
                    heading={
                      !current && workCount > 1 && timing.duration !== undefined
                        ? sectionDuration(timing.duration)
                        : undefined
                    }
                    start={hideClock || !current ? undefined : timing.start}
                    duration={timing.duration}
                    status={entryIdx === lastWork ? turn?.status : undefined}
                    toolCount={
                      entry.steps.filter((message) => message.presentation?.kind === 'tool').length
                    }
                  >
                    {entry.steps.length > 0 ? (
                      <WorkSteps
                        entries={entry.entries}
                        live={current}
                        lastId={entry.steps.at(-1)?.id}
                        activeId={exchange.activeStepId ?? null}
                        renderStep={renderFlowStep}
                      />
                    ) : undefined}
                  </WorkDisclosure>,
                )}
              </div>
            );
          }
          const m = entry.message;
          const isStreaming = Boolean((live && m.id === answer.at(-1)?.id) || m.provisional);
          return (
            <AnswerMessageArticle
              key={m.id}
              sessionId={scope.sessionId}
              message={m}
              isStreaming={isStreaming}
              isEn={scope.isEn}
              onQuote={scope.onQuoteMessage}
              onForward={scope.onForwardMessage}
              multiSelectActive={scope.multiSelectActive}
              selectedMessageKeys={scope.selectedMessageKeys}
              onEnterMultiSelect={scope.onEnterMultiSelect}
              onToggleMultiSelect={scope.onToggleMultiSelect}
              resolveMessageActions={scope.resolveMessageActions}
              onOpenSheet={scope.onOpenSheet}
            >
              {renderFlowSlot(
                renderers?.answer,
                scope,
                { message: m },
                m.presentation?.kind === 'card' ? (
                  renderFlowSlot(
                    renderers?.card,
                    scope,
                    { message: m, presentation: m.presentation },
                    <span>{m.presentation.card.summary}</span>,
                  )
                ) : m.presentation?.kind === 'questions' ? (
                  <QuestionsBlock message={m} presentation={m.presentation} />
                ) : m.presentation?.kind === 'visualization' ? (
                  <VisualizationBlock message={m} presentation={m.presentation} />
                ) : m.presentation?.kind === 'notice' ? (
                  <FlowStepItem message={m} live={false} />
                ) : (
                  <RichText messageId={m.id} text={m.text} active={isStreaming} />
                ),
              )}
              {m.provisional && (
                <span className="flow-output-status">
                  {m.streamInterrupted ||
                  turn?.status === 'failed' ||
                  turn?.status === 'interrupted'
                    ? '输出已中断，仅保留已收到的内容'
                    : m.provisionalFrom === 'mid-message'
                      ? '正在接收回复，仅显示已收到的内容'
                      : '正在同步记录…'}
                </span>
              )}
            </AnswerMessageArticle>
          );
        })}
      </section>
    </FlowScopeContext.Provider>
  );
});

export interface MessageFlowProps {
  pendingOutputs?: readonly LiveMessage[];
  messages: readonly Message[];
  /** Optional host styling hook for this transcript. */
  className?: string;
  sessionId: string;
  agent?: Agent;
  start?: number;
  active?: boolean;
  /** Suppress the duplicate live clock when the surrounding host shows the same turn’s elapsed time. */
  hideClock?: boolean;
  turns?: readonly TurnSummary[];
  /** Enables authenticated native previews in the default attachment renderer. */
  client?: PierImageLoader & Partial<PierHtmlLoader> & Partial<PierArtifactImageLoader>;
  toolBodyLoader?: PierToolBodyLoader;
  /** URL of the deployed HTML preview assets, shared by fenced HTML and native visualizations. */
  htmlRuntimeAssets?: string;
  /** Callbacks may wrap their preset, return null to hide it, or return undefined to keep it. */
  renderers?: MessageRenderers;
  /** Local previews keyed by the matching native image. The native gallery owns the handoff. */
  imagePreviews?: ReadonlyMap<string, LocalImagePreview>;
  /** Preview the sender when the user clicks a peer message badge. */
  onPreviewSession?: (sessionId: string) => void;
  /** Invoked when the user clicks an inline or trailing @session mention chip. */
  onOpenMention?: (mention: ParsedSessionMention) => void;
  /** Invoked when the user clicks a `file://` inline artifact chip. */
  onOpenFile?: (ref: FileLinkRef) => void;
  /** Invoked when the user chooses to quote a message into the current composer. */
  onQuoteMessage?: (excerpt: MessageExcerpt) => void;
  /** Invoked when the user chooses to forward a message to another session. */
  onForwardMessage?: (excerpt: MessageExcerpt) => void;
  /** Whether multi-select mode is currently active for this transcript. */
  multiSelectActive?: boolean;
  /** Selected message keys (produced by `messageExcerptKey`) while multi-select is active. */
  selectedMessageKeys?: ReadonlySet<string>;
  /** Invoked when the user enters multi-select mode from a message action bar or sheet. */
  onEnterMultiSelect?: (excerpt: MessageExcerpt) => void;
  /** Invoked when the user toggles a message in multi-select mode. */
  onToggleMultiSelect?: (excerpt: MessageExcerpt) => void;
  /** Generic plugin action resolver for single, multi, and partial text selection contexts. */
  resolveMessageActions?: MessageActionsResolver;
  /** Locale flag for built-in message action labels. Falls back to `<html lang>`. */
  isEn?: boolean;
  /** Optional scroll viewport ref enabling exchange-level virtualization on long sessions. */
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  /** Whether the hosting pane/drawer is currently visible; pauses DOM measurement when false. */
  visible?: boolean;
  /** Whether the transcript is anchored to the live streaming tail. */
  followBottom?: boolean;
  /** Optional live getter for current bottom-follow state (avoids lag between scroll and React state). */
  isFollowing?: () => boolean;
  /** Invoked after a virtualized slice shifts so the host scroll guard can refresh its DOM anchor. */
  onWindowSettled?: () => void;
  /** Optional message id temporarily pinned into the mounted window (e.g. outline jumps). */
  pinnedMessageId?: string;
  /** Optional diagnostic/navigation handle for the active virtual window. */
  windowHandleRef?: RefObject<FlowWindowHandle | null>;
}

export function MessageFlow({
  messages,
  pendingOutputs,
  className,
  start = 0,
  agent,
  active = false,
  hideClock = false,
  turns,
  client,
  toolBodyLoader,
  htmlRuntimeAssets,
  sessionId,
  renderers,
  imagePreviews,
  onPreviewSession,
  onOpenMention,
  onOpenFile,
  onQuoteMessage,
  onForwardMessage,
  multiSelectActive = false,
  selectedMessageKeys,
  onEnterMultiSelect,
  onToggleMultiSelect,
  resolveMessageActions,
  isEn,
  scrollContainerRef,
  visible = true,
  followBottom = false,
  isFollowing,
  onWindowSettled,
  pinnedMessageId,
  windowHandleRef,
}: MessageFlowProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [sheetExcerpt, setSheetExcerpt] = useState<MessageExcerpt | null>(null);
  useEffect(() => {
    if (multiSelectActive) setSheetExcerpt(null);
  }, [multiSelectActive, sessionId]);
  const resolvedIsEn =
    isEn ??
    (typeof document !== 'undefined' &&
      document.documentElement.lang.toLowerCase().startsWith('en'));
  const exchangeCacheRef = useRef<{ sessionId: string; map: Map<string, ExchangeData> }>({
    sessionId,
    map: new Map(),
  });
  const groups = useMemo(() => {
    if (exchangeCacheRef.current.sessionId !== sessionId) {
      exchangeCacheRef.current = { sessionId, map: new Map() };
    }
    return stabilizeExchanges(
      exchangeCacheRef.current.map,
      selectExchanges(messages, { start, turns, active }),
    );
  }, [sessionId, messages, start, turns, active]);
  const { range, registerSlot } = useExchangeVirtualWindow({
    sessionId,
    exchanges: groups,
    scrollContainerRef,
    containerRef,
    visible,
    followBottom,
    isFollowing,
    onWindowSettled,
    pinnedMessageId,
    windowHandleRef,
  });
  const mountedGroups = range.virtualized ? groups.slice(range.startIndex, range.endIndex) : groups;
  const closeSheet = useCallback(() => setSheetExcerpt(null), []);
  const inheritedAssets = useContext(HtmlRuntimeAssets);
  const {
    hostScope,
    effectivePreviewSession,
    stableOnOpenFile,
    stableOnQuote,
    stableOnForward,
    stableOnEnterMulti,
    stableResolveActions,
  } = useStableFlowHost({
    sessionId,
    agent,
    client,
    toolBodyLoader,
    renderers,
    hideClock,
    isEn: resolvedIsEn,
    imagePreviews,
    onPreviewSession,
    onOpenMention,
    onOpenFile,
    onQuoteMessage,
    onForwardMessage,
    multiSelectActive,
    selectedMessageKeys,
    onEnterMultiSelect,
    onToggleMultiSelect,
    resolveMessageActions,
    onOpenSheet: setSheetExcerpt,
  });
  const artifactPreviewScope = useMemo<ArtifactImagePreviewScope | undefined>(() => {
    const readArtifact = client?.readArtifact;
    if (!readArtifact || !stableOnOpenFile || !sessionId) return undefined;
    return {
      client: { readArtifact: readArtifact.bind(client) },
      sessionId,
      locale: resolvedIsEn ? 'en' : 'zh',
    };
  }, [client, stableOnOpenFile, sessionId, resolvedIsEn]);
  return (
    <HtmlRuntimeAssets.Provider value={htmlRuntimeAssets ?? inheritedAssets}>
      <SessionLinkHandler.Provider value={effectivePreviewSession}>
        <FileLinkHandler.Provider value={stableOnOpenFile}>
          <ArtifactImagePreviewContext.Provider value={artifactPreviewScope}>
            <CardHistory messages={messages}>
              <div
                ref={containerRef}
                data-pier-ui=""
                data-pier-transcript=""
                data-virtualized={range.virtualized ? 'true' : undefined}
                data-total-exchanges={groups.length}
                data-mounted-exchanges={mountedGroups.length}
                data-multiselect={multiSelectActive ? 'true' : undefined}
                className={className}
              >
                {range.virtualized && range.topSpacerPx > 0 && (
                  <div
                    aria-hidden="true"
                    data-flow-spacer="top"
                    style={{ height: range.topSpacerPx }}
                  />
                )}
                {mountedGroups.map((exchange, offset) => (
                  <Exchange
                    key={sessionId + ':' + exchange.id}
                    host={hostScope}
                    exchange={exchange}
                    index={range.startIndex + offset}
                    registerSlot={range.virtualized ? registerSlot : undefined}
                  />
                ))}
                {range.virtualized && range.bottomSpacerPx > 0 && (
                  <div
                    aria-hidden="true"
                    data-flow-spacer="bottom"
                    style={{ height: range.bottomSpacerPx }}
                  />
                )}
                {!!pendingOutputs?.length && (
                  <UnlinkedOutputs key={sessionId} outputs={pendingOutputs} />
                )}
              </div>
              <MessageActionSheet
                excerpt={multiSelectActive ? null : sheetExcerpt}
                isEn={resolvedIsEn}
                onClose={closeSheet}
                onQuote={stableOnQuote}
                onForward={stableOnForward}
                onEnterMultiSelect={stableOnEnterMulti}
                resolveMessageActions={stableResolveActions}
              />
              <TextSelectionActionPopover
                containerRef={containerRef}
                sessionId={sessionId}
                enabled={!multiSelectActive}
                isEn={resolvedIsEn}
                onQuote={stableOnQuote}
                onForward={stableOnForward}
                resolveMessageActions={stableResolveActions}
              />
            </CardHistory>
          </ArtifactImagePreviewContext.Provider>
        </FileLinkHandler.Provider>
      </SessionLinkHandler.Provider>
    </HtmlRuntimeAssets.Provider>
  );
}

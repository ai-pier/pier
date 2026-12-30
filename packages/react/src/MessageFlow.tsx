import {
  createContext,
  useCallback,
  useContext,
  type ReactNode,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  Agent,
  LiveMessage,
  Message,
  ParsedSessionMention,
  Presentation,
  TurnSummary,
} from '@ai-pier/core';
import type { PierImageLoader, LocalImagePreview } from './image-loader.ts';
import type { PierToolBodyLoader } from './tool-body-loader.ts';
import { Visualization, type PierHtmlLoader } from './flow/Visualization.tsx';
import { CardHistory } from './flow/CardHost.tsx';
import { HtmlRuntimeAssets } from './flow/HtmlPreview.tsx';
import { FileLinkHandler, RichText } from './flow/RichText.tsx';
import { SessionLinkHandler } from './flow/SessionLink.tsx';
import type { FileLinkRef } from './flow/file-link.ts';
import { FlowAttachments } from './flow/FlowAttachments.tsx';
import { QuestionAnswerCard } from './flow/QuestionAnswerCard.tsx';
import { Disclosure, Notice, PlanStep, Reasoning, ToolStep } from './flow/Steps.tsx';
import { UserBubble } from './flow/UserBubble.tsx';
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
import { WorkSteps } from './WorkSteps.tsx';

export { exchangeStartAt } from '@ai-pier/core/timeline';

export interface FlowContext {
  sessionId: string;
  agent?: Agent;
  exchange: ExchangeData;
}
export type Renderer<T> = (context: T & FlowContext & { preset: ReactNode }) => ReactNode;
type Presented<K extends Presentation['kind']> = {
  message: Message;
  presentation: Extract<Presentation, { kind: K }>;
};
export interface MessageRenderers {
  user?: Renderer<{ messages: readonly Message[] }>;
  answer?: Renderer<{ message: Message }>;
  card?: Renderer<Presented<'card'>>;
  tool?: Renderer<Presented<'tool'>>;
  reasoning?: Renderer<Presented<'reasoning'>>;
  notice?: Renderer<Presented<'notice'>>;
  plan?: Renderer<Presented<'plan'>>;
  questions?: Renderer<Presented<'questions'>>;
  visualization?: Renderer<Presented<'visualization'>>;
  attachment?: Renderer<{ messages: readonly Message[] }>;
  work?: Renderer<{ steps: readonly Message[] }>;
}
type FlowScope = FlowHostScope & { exchange: ExchangeData };
const Scope = createContext<FlowScope | null>(null);
function useScope() {
  const context = useContext(Scope);
  if (!context) throw new Error('Missing MessageFlow context');
  return context;
}
function slot<T>(
  renderer: Renderer<T> | undefined,
  context: FlowContext,
  data: T,
  preset: ReactNode,
) {
  if (!renderer) return preset;
  const { sessionId, agent, exchange } = context;
  const result = renderer({ ...data, sessionId, agent, exchange, preset });
  return result === undefined ? preset : result;
}

function Attachments({ items }: { items: readonly Message[] }) {
  const scope = useScope();
  const preset = (
    <FlowAttachments
      items={items}
      client={scope.client}
      sessionId={scope.sessionId}
      imagePreviews={scope.imagePreviews}
      onOpenFile={scope.onOpenFile}
    />
  );
  return slot(
    scope.renderers?.attachment,
    scope,
    { messages: items.filter((m) => m.presentation?.kind === 'attachment') },
    preset,
  );
}

function QuestionsBlock({
  message,
  presentation,
}: {
  message: Message;
  presentation: Extract<Presentation, { kind: 'questions' }>;
}) {
  const scope = useScope();
  return slot(
    scope.renderers?.questions,
    scope,
    { message, presentation },
    <QuestionAnswerCard presentation={presentation} isEn={scope.isEn} />,
  );
}

function VisualizationBlock({
  message,
  presentation,
}: {
  message: Message;
  presentation: Extract<Presentation, { kind: 'visualization' }>;
}) {
  const scope = useScope();
  return slot(
    scope.renderers?.visualization,
    scope,
    { message, presentation },
    <Visualization
      client={scope.client}
      sessionId={scope.sessionId}
      htmlKey={presentation.htmlKey}
      mode={presentation.mode}
      title={presentation.title}
    />,
  );
}

const Step = memo(function Step({ message, live = false }: { message: Message; live?: boolean }) {
  const { presentation: p, text } = message;
  const scope = useScope(),
    { renderers } = scope;
  let body;
  switch (p?.kind) {
    case 'tool':
      body = slot(
        renderers?.tool,
        scope,
        { message, presentation: p },
        <ToolStep
          tool={p}
          live={scope.exchange.live}
          client={scope.toolBodyLoader}
          sessionId={scope.sessionId}
        />,
      );
      break;
    case 'reasoning':
      body = slot(
        renderers?.reasoning,
        scope,
        { message, presentation: p },
        <Reasoning text={text} />,
      );
      break;
    case 'plan':
      body = slot(
        renderers?.plan,
        scope,
        { message, presentation: p },
        <PlanStep plan={p} text={text} active={live} />,
      );
      break;
    case 'questions':
      body = <QuestionsBlock message={message} presentation={p} />;
      break;
    case 'notice':
      body = slot(
        renderers?.notice,
        scope,
        { message, presentation: p },
        <Notice notice={p} text={text} />,
      );
      break;
    case 'visualization':
      body = <VisualizationBlock message={message} presentation={p} />;
      break;
    case 'attachment':
      body = <Attachments items={[message]} />;
      break;
    default:
      body =
        message.role === 'assistant' ? (
          <RichText messageId={message.id} text={text} active={live} />
        ) : message.role === 'user' ? (
          <UserBubble
            messages={[message]}
            onPreviewSession={scope.onPreviewSession}
            onOpenMention={scope.onOpenMention}
          />
        ) : (
          <Disclosure label={message.role === 'tool' ? '工具记录' : '系统记录'}>
            <pre>{text}</pre>
          </Disclosure>
        );
  }
  return (
    <div
      className="flow-step"
      data-testid="message"
      data-message-id={message.id}
      data-role={message.role}
      data-kind={p?.kind}
    >
      {body}
    </div>
  );
});

const renderFlowStep = (message: Message, active: boolean) => (
  <Step message={message} live={active} />
);

const Exchange = memo(function Exchange({
  host,
  exchange,
}: {
  host: FlowHostScope;
  exchange: ExchangeData;
}) {
  const scope = useMemo<FlowScope>(() => ({ ...host, exchange }), [host, exchange]);
  const { renderers, hideClock } = scope;
  const { id, prompt, answer, live, turn, startedAtMs, durationMs, images } = exchange;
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
    <Scope.Provider value={scope}>
      <section
        className="flow-exchange"
        data-turn={exchange.nativeTurnId ?? id}
        data-exchange={id}
        data-settled={live ? undefined : 'true'}
      >
        {!!prompt.length &&
          slot(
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
                inputAttachments.length ? <Attachments items={inputAttachments} /> : undefined
              }
            />,
          )}
        {!!images.length && <Attachments items={images} />}
        {exchange.content.map((entry, index) => {
          if (entry.kind === 'work') {
            const current = live && index === lastWork;
            const timing =
              workCount === 1 ? { start: startedAtMs, duration: durationMs } : clock(entry.steps);
            return (
              <div key={'work:' + entry.id}>
                {slot(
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
                    status={index === lastWork ? turn?.status : undefined}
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
              {slot(
                renderers?.answer,
                scope,
                { message: m },
                m.presentation?.kind === 'card' ? (
                  slot(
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
                  <Step message={m} live={false} />
                ) : (
                  <RichText
                    messageId={m.id}
                    text={m.text}
                    active={live && m.id === answer.at(-1)?.id}
                  />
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
    </Scope.Provider>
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
  client?: PierImageLoader & Partial<PierHtmlLoader>;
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
  return (
    <HtmlRuntimeAssets.Provider value={htmlRuntimeAssets ?? inheritedAssets}>
      <SessionLinkHandler.Provider value={effectivePreviewSession}>
        <FileLinkHandler.Provider value={stableOnOpenFile}>
          <CardHistory messages={messages}>
            <div
              ref={containerRef}
              data-pier-ui=""
              data-pier-transcript=""
              data-multiselect={multiSelectActive ? 'true' : undefined}
              className={className}
            >
              {groups.map((exchange) => (
                <Exchange
                  key={sessionId + ':' + exchange.id}
                  host={hostScope}
                  exchange={exchange}
                />
              ))}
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
        </FileLinkHandler.Provider>
      </SessionLinkHandler.Provider>
    </HtmlRuntimeAssets.Provider>
  );
}

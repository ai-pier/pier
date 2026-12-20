import { useState, createContext, useContext, type ReactNode, memo, useMemo } from 'react';
import type {
  Agent,
  LiveMessage,
  Message,
  ParsedSessionMention,
  Presentation,
  TurnSummary,
} from '@ai-pier/core';
import type { PierImageLoader, LocalImagePreview, TurnImage } from './image-loader.ts';
import type { PierToolBodyLoader } from './tool-body-loader.ts';
import { Visualization, type PierHtmlLoader } from './flow/Visualization.tsx';
import { TurnImages } from './TurnImages.tsx';
import { CardHistory } from './flow/CardHost.tsx';
import { HtmlRuntimeAssets } from './flow/HtmlPreview.tsx';
import { FileLinkHandler, RichText } from './flow/RichText.tsx';
import { parseFileLink, type FileLinkRef } from './flow/file-link.ts';
import { Disclosure, Notice, PlanStep, Reasoning, ToolStep } from './flow/Steps.tsx';
import { UserBubble } from './flow/UserBubble.tsx';
import { clock, selectExchanges, type Exchange as ExchangeData } from '@ai-pier/core/timeline';
import { WorkDisclosure } from './WorkDisclosure.tsx';
import { sectionDuration } from './flow/run-presentation.ts';
import { WorkSteps } from './WorkSteps.tsx';
import { webLink } from './flow/view-data.ts';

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
  visualization?: Renderer<Presented<'visualization'>>;
  attachment?: Renderer<{ messages: readonly Message[] }>;
  work?: Renderer<{ steps: readonly Message[] }>;
}
type FlowScope = FlowContext & {
  hideClock?: boolean;
  client?: PierImageLoader & Partial<PierHtmlLoader>;
  toolBodyLoader?: PierToolBodyLoader;
  renderers?: MessageRenderers;
  imagePreviews?: ReadonlyMap<string, LocalImagePreview>;
  onPreviewSession?: (sessionId: string) => void;
  onOpenMention?: (mention: ParsedSessionMention) => void;
  onOpenFile?: (ref: FileLinkRef) => void;
};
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

function Attachment({ message }: { message: Message }) {
  const scope = useScope();
  const p = message.presentation;
  if (p?.kind !== 'attachment') return null;
  const name = p.name || message.text || '附件',
    href = webLink(p.url),
    fileRef = !href ? parseFileLink(p.url) : undefined;
  return (
    <div className="flow-attachment">
      <small>附件</small>
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {name}
        </a>
      ) : fileRef && scope.onOpenFile ? (
        <button
          type="button"
          className="flow-file-chip"
          data-testid="file-link-chip"
          data-file-path={fileRef.path}
          title={fileRef.path}
          onClick={() => scope.onOpenFile!(fileRef)}
        >
          <span className="flow-file-chip-name">{fileRef.name}</span>
        </button>
      ) : (
        <span>{name}</span>
      )}
      {p.mediaType && <small>{p.mediaType}</small>}
    </div>
  );
}

function image(m: Message) {
  const p = m.presentation;
  return p?.kind === 'attachment' && p.imageKey
    ? { imageKey: p.imageKey, name: p.name }
    : undefined;
}

function Attachments({ items }: { items: readonly Message[] }) {
  const scope = useScope(),
    { client, sessionId, imagePreviews } = scope;
  const media = new Map<string, TurnImage>();
  const files: Message[] = [];
  for (const m of items) {
    if (m.presentation?.kind !== 'attachment') continue;
    const img = image(m);
    if (img && client) {
      const preview = imagePreviews?.get(img.imageKey);
      media.set(img.imageKey, {
        ...img,
        preview:
          preview?.sourceMessageId && preview.sourceMessageId !== m.sourceMessageId
            ? undefined
            : preview,
      });
    } else files.push(m);
  }
  const preset = (
    <>
      {client && media.size > 0 && (
        <TurnImages client={client} sessionId={sessionId} images={[...media.values()]} />
      )}
      {files.map((m) => (
        <Attachment key={m.id} message={m} />
      ))}
    </>
  );
  return slot(
    scope.renderers?.attachment,
    scope,
    { messages: items.filter((m) => m.presentation?.kind === 'attachment') },
    preset,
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

function Exchange() {
  const scope = useScope(),
    { renderers, exchange, hideClock } = scope;
  const { id, prompt, answer, live, turn, startedAtMs, durationMs, images } = exchange;
  const inputAttachments = prompt.filter((m) => m.presentation?.kind === 'attachment');
  const workCount = exchange.content.filter((entry) => entry.kind === 'work').length;
  const lastWork = exchange.content.findLastIndex((entry) => entry.kind === 'work');
  return (
    <section className="flow-exchange" data-turn={exchange.nativeTurnId ?? id} data-exchange={id}>
      {!!prompt.length &&
        slot(
          renderers?.user,
          scope,
          { messages: prompt },
          <UserBubble
            messages={prompt}
            pinnedTime={exchange.lastInput}
            onPreviewSession={scope.onPreviewSession}
            onOpenMention={scope.onOpenMention}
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
                      renderStep={(message, active) => <Step message={message} live={active} />}
                    />
                  ) : undefined}
                </WorkDisclosure>,
              )}
            </div>
          );
        }
        const m = entry.message;
        return (
          <article
            className="entry entry-assistant"
            data-testid="message"
            data-role={m.role}
            data-message-id={m.id}
            key={m.id}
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
              <span className="flow-submission-status">
                {m.streamInterrupted || turn?.status === 'failed' || turn?.status === 'interrupted'
                  ? '输出已中断，仅显示已收到的片段'
                  : m.provisionalFrom === 'mid-message'
                    ? '显示接入后收到的片段'
                    : '输出尚待原生记录确认'}
              </span>
            )}
          </article>
        );
      })}
    </section>
  );
}

function UnlinkedOutputs({ outputs }: { outputs: readonly LiveMessage[] }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="flow-unlinked" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <span role="status">已收到 {outputs.length} 条输出，待原生记录确认顺序</span>
      </summary>
      {open &&
        outputs.map((output) => (
          <div key={output.id}>
            {output.streamInterrupted && <small>流已中断</small>}
            <p>{output.text}</p>
          </div>
        ))}
    </details>
  );
}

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
}: MessageFlowProps) {
  const groups = useMemo(
    () => selectExchanges(messages, { start, turns, active }),
    [messages, start, turns, active],
  );
  const inheritedAssets = useContext(HtmlRuntimeAssets);
  return (
    <HtmlRuntimeAssets.Provider value={htmlRuntimeAssets ?? inheritedAssets}>
      <FileLinkHandler.Provider value={onOpenFile}>
        <CardHistory messages={messages}>
          <div data-pier-ui="" data-pier-transcript="" className={className}>
            {groups.map((exchange) => (
              <Scope.Provider
                key={sessionId + ':' + exchange.id}
                value={{
                  sessionId,
                  agent,
                  client,
                  toolBodyLoader,
                  exchange,
                  renderers,
                  hideClock,
                  imagePreviews,
                  onPreviewSession,
                  onOpenMention,
                  onOpenFile,
                }}
              >
                <Exchange />
              </Scope.Provider>
            ))}
            {!!pendingOutputs?.length && (
              <UnlinkedOutputs key={sessionId} outputs={pendingOutputs} />
            )}
          </div>
        </CardHistory>
      </FileLinkHandler.Provider>
    </HtmlRuntimeAssets.Provider>
  );
}

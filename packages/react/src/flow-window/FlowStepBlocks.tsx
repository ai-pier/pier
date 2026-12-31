import { createContext, memo, useContext, type ReactNode } from 'react';
import type { Agent, Message, Presentation } from '@ai-pier/core';
import type { Exchange as ExchangeData } from '@ai-pier/core/timeline';
import { Visualization } from '../flow/Visualization.tsx';
import { RichText } from '../flow/RichText.tsx';
import { FlowAttachments } from '../flow/FlowAttachments.tsx';
import { QuestionAnswerCard } from '../flow/QuestionAnswerCard.tsx';
import { Disclosure, PlanStep, Reasoning, ToolStep } from '../flow/Steps.tsx';
import { Notice } from '../flow/NoticeCard.tsx';
import { UserBubble } from '../flow/UserBubble.tsx';
import type { FlowHostScope } from '../flow/useStableFlowHost.ts';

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

export type FlowScope = FlowHostScope & { exchange: ExchangeData };

export const FlowScopeContext = createContext<FlowScope | null>(null);

export function useFlowScope(): FlowScope {
  const context = useContext(FlowScopeContext);
  if (!context) throw new Error('Missing MessageFlow context');
  return context;
}

export function renderFlowSlot<T>(
  renderer: Renderer<T> | undefined,
  context: FlowContext,
  data: T,
  preset: ReactNode,
): ReactNode {
  if (!renderer) return preset;
  const { sessionId, agent, exchange } = context;
  const result = renderer({ ...data, sessionId, agent, exchange, preset });
  return result === undefined ? preset : result;
}

export function AttachmentsBlock({ items }: { items: readonly Message[] }) {
  const scope = useFlowScope();
  const preset = (
    <FlowAttachments
      items={items}
      client={scope.client}
      sessionId={scope.sessionId}
      locale={scope.isEn ? 'en' : 'zh'}
      imagePreviews={scope.imagePreviews}
      onOpenFile={scope.onOpenFile}
    />
  );
  return renderFlowSlot(
    scope.renderers?.attachment,
    scope,
    { messages: items.filter((m) => m.presentation?.kind === 'attachment') },
    preset,
  );
}

export function QuestionsBlock({
  message,
  presentation,
}: {
  message: Message;
  presentation: Extract<Presentation, { kind: 'questions' }>;
}) {
  const scope = useFlowScope();
  return renderFlowSlot(
    scope.renderers?.questions,
    scope,
    { message, presentation },
    <QuestionAnswerCard presentation={presentation} isEn={scope.isEn} />,
  );
}

export function VisualizationBlock({
  message,
  presentation,
}: {
  message: Message;
  presentation: Extract<Presentation, { kind: 'visualization' }>;
}) {
  const scope = useFlowScope();
  return renderFlowSlot(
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

export const FlowStepItem = memo(function FlowStepItem({
  message,
  live = false,
}: {
  message: Message;
  live?: boolean;
}) {
  const { presentation: p, text } = message;
  const scope = useFlowScope();
  const { renderers } = scope;
  let body: ReactNode;
  switch (p?.kind) {
    case 'tool':
      body = renderFlowSlot(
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
      body = renderFlowSlot(
        renderers?.reasoning,
        scope,
        { message, presentation: p },
        <Reasoning text={text} />,
      );
      break;
    case 'plan':
      body = renderFlowSlot(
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
      body = renderFlowSlot(
        renderers?.notice,
        scope,
        { message, presentation: p },
        <Notice notice={p} text={text} isEn={scope.isEn} />,
      );
      break;
    case 'visualization':
      body = <VisualizationBlock message={message} presentation={p} />;
      break;
    case 'attachment':
      body = <AttachmentsBlock items={[message]} />;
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

export const renderFlowStep = (message: Message, active: boolean) => (
  <FlowStepItem message={message} live={active} />
);

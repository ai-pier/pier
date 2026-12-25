import { createElement } from 'react';
import { defineComponent, h, toRaw, type PropType, type VNodeChild, type SlotsType } from 'vue';
import type { Message } from '@ai-pier/core';
import {
  RichText,
  ToolStep,
  Reasoning,
  Notice,
  PlanStep,
  QuestionAnswerCard,
  HtmlRuntimeAssets,
  type FileLinkRef,
  type PierToolBodyLoader,
} from '@ai-pier/react';
import { PierCard, type PierCards } from './PierCard.ts';
import { wrapReactComponent } from './bridge.ts';

const TextView = wrapReactComponent(
  ({
    htmlRuntimeAssets,
    ...props
  }: {
    htmlRuntimeAssets?: string;
    messageId: string;
    text: string;
    active: boolean;
    onOpenFile?: (ref: FileLinkRef) => void;
  }) =>
    createElement(
      HtmlRuntimeAssets.Provider,
      { value: htmlRuntimeAssets },
      createElement(RichText, props),
    ),
);
const ToolView = wrapReactComponent(ToolStep);
const ReasoningView = wrapReactComponent(Reasoning);
const NoticeView = wrapReactComponent(Notice);
const PlanView = wrapReactComponent(PlanStep);
const QuestionAnswerView = wrapReactComponent(QuestionAnswerCard);

/** Render a normalized message inside an existing transcript or its own surface. */
export const MessageBlock = defineComponent({
  name: 'PierMessageBlock',
  props: {
    message: { type: Object as PropType<Message>, required: true },
    sessionId: String,
    active: Boolean,
    compact: Boolean,
    isEn: Boolean,
    htmlRuntimeAssets: String,
    extensions: Object as PropType<PierCards>,
    toolBodyLoader: Object as PropType<PierToolBodyLoader>,
    onOpenFile: Function as PropType<(ref: FileLinkRef) => void>,
  },
  slots: Object as SlotsType<{
    text?: (context: { message: Message }) => VNodeChild;
    attachment?: (context: { message: Message }) => VNodeChild;
  }>,
  setup(props, { slots }) {
    function renderBody() {
      const { message, active, sessionId, extensions } = props;
      const { presentation, text } = message;
      switch (presentation?.kind) {
        case 'card':
          return h(PierCard, {
            card: presentation.card,
            extensions,
            sessionId,
            messageId: message.id,
          });
        case 'tool':
          return h(ToolView, {
            tool: { ...presentation },
            live: active,
            sessionId,
            client: props.toolBodyLoader && toRaw(props.toolBodyLoader),
          });
        case 'reasoning':
          return presentation.redacted || !text.trim() ? null : h(ReasoningView, { text });
        case 'plan':
          return h(PlanView, { plan: presentation, text, active, compact: props.compact });
        case 'questions':
          return h(QuestionAnswerView, { presentation, isEn: props.isEn });
        case 'notice':
          return h(NoticeView, { notice: presentation, text });
        case 'attachment':
          return slots.attachment?.({ message }) ?? h('span', presentation.name || text || '附件');
        default:
          return (
            slots.text?.({ message }) ??
            h(TextView, {
              messageId: message.id,
              text,
              active,
              htmlRuntimeAssets: props.htmlRuntimeAssets,
              onOpenFile: props.onOpenFile,
            })
          );
      }
    }
    return () => h('div', { 'data-pier-ui': '' }, [renderBody()]);
  },
});

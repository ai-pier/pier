import {
  SubmissionPreview as ReactPreview,
  type SubmissionPreviewProps as ReactProps,
} from '@ai-pier/react';
import { defineComponent, h, type PropType, type SlotsType, type VNodeChild } from 'vue';
import { slotNode, wrapReactComponent } from './bridge.ts';

export type SubmissionPreviewProps = Omit<ReactProps, 'attachments'>;
const Preview = wrapReactComponent(ReactPreview);
export const SubmissionPreview = defineComponent({
  name: 'PierSubmissionPreview',
  props: {
    requestId: { type: String, required: true },
    text: { type: String, required: true },
    at: String,
    mentions: Array as PropType<SubmissionPreviewProps['mentions']>,
    onPreviewSession: Function as PropType<SubmissionPreviewProps['onPreviewSession']>,
    onOpenMention: Function as PropType<SubmissionPreviewProps['onOpenMention']>,
    accepted: Boolean,
  },
  slots: Object as SlotsType<{ attachments?: () => VNodeChild }>,
  setup(props, { slots }) {
    return () =>
      h(Preview, {
        requestId: props.requestId,
        text: props.text,
        at: props.at,
        mentions: props.mentions,
        onPreviewSession: props.onPreviewSession,
        onOpenMention: props.onOpenMention,
        accepted: props.accepted,
        attachments: slots.attachments ? slotNode(() => slots.attachments!()) : undefined,
      } satisfies ReactProps);
  },
});

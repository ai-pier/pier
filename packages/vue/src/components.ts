import {
  CardHost as ReactCardHost,
  HtmlPreview as ReactHtmlPreview,
  TurnImages as ReactTurnImages,
  type CardHostProps as ReactCardHostProps,
  type TurnImagesProps,
} from '@ai-pier/react';
import type { ComponentProps } from 'react';
import {
  computed,
  defineComponent,
  h,
  toRaw,
  type PropType,
  type SlotsType,
  type VNodeChild,
} from 'vue';
import { wrapReactComponent } from './bridge.ts';

export type CardHostProps = Omit<ReactCardHostProps, 'children'>;
export type HtmlPreviewProps = ComponentProps<typeof ReactHtmlPreview>;
export type { TurnImagesProps };

const CardHostView = wrapReactComponent(ReactCardHost);
const HtmlView = wrapReactComponent(ReactHtmlPreview);
const ImagesView = wrapReactComponent(ReactTurnImages);

/** Keep the default slot inside the React context provider so nested Vue components and slots inherit its actions. */
export const CardHost = defineComponent({
  name: 'PierCardHost',
  inheritAttrs: false,
  props: {
    onReply: Function as PropType<NonNullable<CardHostProps['onReply']>>,
    onOpen: Function as PropType<NonNullable<CardHostProps['onOpen']>>,
    canOpen: Function as PropType<NonNullable<CardHostProps['canOpen']>>,
  },
  slots: Object as SlotsType<{ default: () => VNodeChild }>,
  setup(props, { slots }) {
    return () =>
      h(
        CardHostView,
        { onReply: props.onReply, onOpen: props.onOpen, canOpen: props.canOpen },
        slots,
      );
  },
});

export const HtmlPreview = defineComponent({
  name: 'PierHtmlPreview',
  props: {
    html: { type: String, required: true },
    title: String,
    height: Number,
    componentKey: String,
    viewId: String,
    page: String,
    htmlRuntimeAssets: String,
  },
  setup(props) {
    return () => h(HtmlView, { ...props } satisfies HtmlPreviewProps);
  },
});

export const TurnImages = defineComponent({
  name: 'PierTurnImages',
  props: {
    client: { type: Object as PropType<TurnImagesProps['client']>, required: true },
    sessionId: { type: String, required: true },
    images: { type: Array as PropType<TurnImagesProps['images']>, required: true },
  },
  setup(props) {
    // Vue users may mutate the gallery in place. Materialize the typed data while Vue tracks each read.
    const images = computed(() => props.images.map((picture) => ({ ...picture })));
    return () =>
      h(ImagesView, {
        sessionId: props.sessionId,
        client: toRaw(props.client),
        images: images.value,
      } satisfies TurnImagesProps);
  },
});

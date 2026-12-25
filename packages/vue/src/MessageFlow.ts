import {
  computed,
  defineComponent,
  h,
  toRaw,
  type VNode,
  type ComputedRef,
  type PropType,
  type SlotsType,
  type VNodeChild,
} from 'vue';
import {
  MessageFlow as ReactMessageFlow,
  type MessageFlowProps as ReactMessageFlowProps,
  type MessageRenderers,
} from '@ai-pier/react';
import { slotNode, vuePreset, wrapReactComponent } from './bridge.ts';

import { PierCard, usePierCards, type PierCards } from './PierCard.ts';
export type MessageFlowProps = Omit<ReactMessageFlowProps, 'renderers'> & {
  extensions?: PierCards;
};
type SlotName = keyof MessageRenderers;
type ReactContext<K extends SlotName> = Parameters<NonNullable<MessageRenderers[K]>>[0];

/** The preset can be mounted using Vue's dynamic component syntax. */
export type MessageFlowSlotProps<K extends SlotName> = Omit<ReactContext<K>, 'preset'> & {
  preset: VNode;
};
export type MessageFlowSlots = {
  [K in SlotName]?: (context: MessageFlowSlotProps<K>) => VNodeChild;
};

const Flow = wrapReactComponent(ReactMessageFlow);

function renderer<K extends SlotName>(slot?: (context: MessageFlowSlotProps<K>) => VNodeChild) {
  if (!slot) return undefined;
  // Resolve the Vue scope inside its own render effect so injected values and host refs stay live.
  return (ctx: ReactContext<K>) => slotNode(() => slot({ ...ctx, preset: vuePreset(ctx.preset) }));
}

// The SDK exposes JSON records. Read their reactive properties while producing an immutable
// snapshot: mutating a Vue proxy in place cannot by itself invalidate a React memo.
function snapshot(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(snapshot);
  if (!value || typeof value !== 'object') return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, snapshot(child)]));
}

function snapshotList<T extends object>() {
  const records = new WeakMap<T, ComputedRef<T>>();
  return (items: readonly T[]) =>
    items.map((item) => {
      let record = records.get(item);
      if (!record) {
        // One subscription per record. A streaming update to the last item keeps the rest
        // of the transcript's snapshots and React props referentially stable.
        record = computed(() => snapshot(item) as T);
        records.set(item, record);
      }
      return record.value;
    });
}

export const MessageFlow = defineComponent({
  name: 'PierMessageFlow',
  props: {
    messages: { type: Array as PropType<MessageFlowProps['messages']>, required: true },
    sessionId: { type: String, required: true },
    className: String,
    agent: String as PropType<MessageFlowProps['agent']>,
    extensions: Object as PropType<PierCards>,
    start: Number,
    active: Boolean,
    hideClock: Boolean,
    isEn: Boolean,
    htmlRuntimeAssets: String,
    turns: Array as PropType<MessageFlowProps['turns']>,
    pendingOutputs: Array as PropType<MessageFlowProps['pendingOutputs']>,
    client: Object as PropType<MessageFlowProps['client']>,
    toolBodyLoader: Object as PropType<MessageFlowProps['toolBodyLoader']>,
    onPreviewSession: Function as PropType<MessageFlowProps['onPreviewSession']>,
    onOpenMention: Function as PropType<MessageFlowProps['onOpenMention']>,
    onOpenFile: Function as PropType<MessageFlowProps['onOpenFile']>,
  },
  slots: Object as SlotsType<MessageFlowSlots>,
  setup(props, { slots }) {
    const defaults = usePierCards();
    const readMessages = snapshotList<MessageFlowProps['messages'][number]>();
    const readTurns = snapshotList<NonNullable<MessageFlowProps['turns']>[number]>();
    const messages = computed(() => readMessages(props.messages));
    const turns = computed(() => props.turns && readTurns(props.turns));
    return () => {
      const renderers: MessageRenderers = {
        card: (ctx) =>
          slotNode(() => {
            const preset = h(PierCard, {
              card: ctx.presentation.card,
              extensions: props.extensions ?? defaults,
              sessionId: ctx.sessionId,
              messageId: ctx.message.id,
            });
            return slots.card ? slots.card({ ...ctx, preset }) : preset;
          }),
        user: renderer<'user'>(slots.user),
        answer: renderer<'answer'>(slots.answer),
        work: renderer<'work'>(slots.work),
        tool: renderer<'tool'>(slots.tool),
        reasoning: renderer<'reasoning'>(slots.reasoning),
        plan: renderer<'plan'>(slots.plan),
        questions: renderer<'questions'>(slots.questions),
        notice: renderer<'notice'>(slots.notice),
        attachment: renderer<'attachment'>(slots.attachment),
        visualization: renderer<'visualization'>(slots.visualization),
      };
      return h(Flow, {
        className: props.className,
        sessionId: props.sessionId,
        agent: props.agent,
        start: props.start,
        active: props.active,
        hideClock: props.hideClock,
        isEn: props.isEn,
        htmlRuntimeAssets: props.htmlRuntimeAssets,
        // A class-based SDK client can use JavaScript private fields, which a proxy cannot access.
        client: props.client && toRaw(props.client),
        toolBodyLoader: props.toolBodyLoader && toRaw(props.toolBodyLoader),
        onPreviewSession: props.onPreviewSession,
        onOpenMention: props.onOpenMention,
        onOpenFile: props.onOpenFile,
        messages: messages.value,
        turns: turns.value,
        pendingOutputs: props.pendingOutputs,
        renderers,
      } satisfies ReactMessageFlowProps);
    };
  },
});

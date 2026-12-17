import { computed, defineComponent, h, type PropType } from 'vue';
import type { Message } from '@ai-pier/core';
import { groupWorkSteps, isStepsPlan } from '@ai-pier/core/timeline';
import { WorkSteps as ReactWorkSteps, type PierToolBodyLoader } from '@ai-pier/react';
import { slotNode, wrapReactComponent } from './bridge.ts';
import { MessageBlock } from './MessageBlock.ts';

const StepsView = wrapReactComponent(ReactWorkSteps);

export const WorkSteps = defineComponent({
  name: 'PierWorkSteps',
  props: {
    messages: { type: Array as PropType<readonly Message[]>, required: true },
    live: Boolean,
    sessionId: String,
    toolBodyLoader: Object as PropType<PierToolBodyLoader>,
  },
  setup(props) {
    const visibleMessages = computed(() => props.messages.filter((m) => !isStepsPlan(m)));
    const entries = computed(() => groupWorkSteps(visibleMessages.value));
    const renderStep = (message: Message, active: boolean) =>
      slotNode(() =>
        h(MessageBlock, {
          message,
          active,
          sessionId: props.sessionId,
          toolBodyLoader: props.toolBodyLoader,
        }),
      );
    return () =>
      h('div', { 'data-pier-ui': '' }, [
        h(StepsView, {
          entries: entries.value,
          lastId: visibleMessages.value.at(-1)?.id,
          live: props.live,
          renderStep,
        }),
      ]);
  },
});

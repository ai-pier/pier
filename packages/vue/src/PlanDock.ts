import { computed, defineComponent, h, type PropType } from 'vue';
import {
  PlanDock as ReactPlanDock,
  type PlanDockProps as ReactPlanDockProps,
} from '@ai-pier/react';
import { wrapReactComponent } from './bridge.ts';

export type PlanDockProps = ReactPlanDockProps;

const DockView = wrapReactComponent(ReactPlanDock);

function snapshot(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(snapshot);
  if (!value || typeof value !== 'object') return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, snapshot(child)]));
}

export const PlanDock = defineComponent({
  name: 'PierPlanDock',
  props: {
    sessionId: String,
    messages: { type: Array as PropType<PlanDockProps['messages']>, required: true },
    latestPlan: Object as PropType<PlanDockProps['latestPlan']>,
    turns: Array as PropType<PlanDockProps['turns']>,
    active: { type: Boolean, default: false },
    locale: String as PropType<PlanDockProps['locale']>,
    onOpenFile: Function as PropType<PlanDockProps['onOpenFile']>,
    className: String,
  },
  setup(props) {
    const messages = computed(() => snapshot(props.messages) as PlanDockProps['messages']);
    const latestPlan = computed(() => snapshot(props.latestPlan) as PlanDockProps['latestPlan']);
    const turns = computed(() =>
      props.turns ? (snapshot(props.turns) as PlanDockProps['turns']) : undefined,
    );
    return () =>
      h(DockView, {
        sessionId: props.sessionId,
        messages: messages.value,
        latestPlan: latestPlan.value,
        turns: turns.value,
        active: props.active,
        locale: props.locale,
        onOpenFile: props.onOpenFile,
        className: props.className,
      } satisfies ReactPlanDockProps);
  },
});
